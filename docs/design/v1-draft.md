# 设计稿：pi-session-rehome —— 目录重命名/搬迁后的「批量会话归属迁移」独立离线 CLI

> 状态：**只读设计稿**（未实现、未提交、未修改任何仓库文件、未触碰 `~/.pi/agent` 下任何会话/状态；本文件写在任务指定 output 路径）。
> 核对基线：本地 pi 源码 `~/agent-utility/pi-related/pi-upstream`（commit `3c8a2cc`）、本机会话树实测（2026-12-23 只读快照）、本地插件 `pi-plugins/self/*`、pi-relay 套件 `pi-packages/pi-relay/*`、公开外部资料（pi.dev/npm/GitHub）。
> 标注约定：`[直接证据]` 来自源码/实盘文件原文；`[解读]` 是据证据的分析；`[推断]` 是未直接验证的设计判断。

---

## 0. 一句话定位与关键结论

**pi-session-rehome 是一个不加载 pi、不加载任何扩展、不启动会话实例的离线 CLI**：读取「目录搬迁映射」（`old cwd → new cwd`，支持单条、映射文件、旧根前缀批量），**只重写会话 JSONL 的 header 元数据字段（`cwd`、`parentSession`）并搬迁 bucket 及其伴随目录**，批量迁移某旧目录/旧根下的全部历史会话；默认 `plan` 不改盘，`apply` 走锁 + 预检 + 写前日志 + 可回滚事务，`verify/rollback/doctor/selftest` 配套。

关键结论（均见下文证据）：
1. **不能做成 pi 插件/扩展**：插件必须由 pi 启动一个会话实例才运行；而 pi 启动即跑全局 migrations，打开会话可能补写 `thinking_level_change`、修补文件尾换行、把旧版本 v1/v2 整文件重写，扩展 `session_start` 还会写 presence/owner/claim 等元数据。离线 CLI 不 import `@earendil-works/pi-coding-agent`、不初始化扩展运行器，从机制上避免这种「为了迁移而先污染」的问题。[直接证据]
2. **bucket 目录名不是归属真相，session header 的 `cwd` 才是**：本机 177 个 bucket 中有 **163 个顶层 `.jsonl`** 的 header `cwd` 编码后不等于所在 bucket，4 个 bucket 混放多个不同 `cwd`；同一编码规则本身有碰撞（`/a/b-c` 与 `/a-b/c` 同桶）。因此迁移必须按 header 扫描/匹配，不能按目录名搬迁。[直接证据 + 外部 issue #4877]
3. **只改元数据、不改内容**：只重写 header 行的 `cwd` / `parentSession`（以及嵌套子代理/分叉会话 header 的同名字段）；第 2 行起的所有 entry（含 message 正文、工具参数、`sections.cwd`、`details.*`、`custom`）**逐字节保留**。实盘里这些正文/详情中大量出现旧绝对路径（`mission.cwd`、`artifactPaths`、`arguments.cwd`、`sections.cwd` 等），重写它们等于篡改历史与工具输出。[直接证据]
4. **上传/索引/运行态面默认不重写**：`session-integrity` 指针、mailbox presence、`state/auto/*`、handoff brief、taskboard DB 等要么是易变运行态（用于**预检阻断**），要么是派生/历史记录；迁移只保证不破坏它们，不替它们改路径。`trust.json` 明确不迁移（安全决策）。[直接证据 + 外部资料]
5. **已有方案不满足本需求**：现成单会话扩展（`@clementprevot/pi-session-relocate`、`pi-session-move`）都依赖启动会话；`@moguw/pi-session-migrate` 支持按旧项目整组迁移但仍是 pi 扩展、且是复制模式。没有看到「离线、批量、移动式、带事务」的现成 CLI。[外部资料 + 解读]

---

## 1. 需求与边界

用户明确要求：
1. **批量**：一次处理某旧目录/旧根下全部历史会话，而不是逐会话手点。
2. **不做 pi 插件**：运行插件需要开启/加载一个会话实例，开启会话实例本身就会修改会话相关元数据（会话文件/索引被触碰）。目标形态是独立包、离线 CLI，类似 pi-relay。
3. 已有调研：单会话有 `@clementprevot/pi-session-relocate`（`/migrate`、`/move`、`session_move`，重写 cwd + 搬 bucket + relink 子代理/分叉）；原生 issue #6394 被标 not planned；无现成「一键批量」。

设计边界（非目标）：
- 不做实时切换/不 `switchSession`、不拉起 pi、不加载扩展、不联网。
- 不重写会话正文里历史绝对路径（只在文档里明示「历史引用会旧」）。
- 不做 `taskboard` 的任务 `cwd` 迁移、不做 trust 迁移、不做凭据/配置同步。
- 不改变 `session id`、不改文件名（`<timestamp>_<id>.jsonl`）、不做 session version schema 迁移（v1/v2→v3 交给 pi 自己）。
- 不删除源文件除非目标写入并校验成功且进入 commit 阶段；默认保留可回滚证据。

---

## 2. 为什么必须是「独立离线 CLI」而不是插件（源码/实盘证据）

pi 的「打开会话」不是只读操作。以下每条都是源码直接可见的写盘副作用：

| 时机 | 实际副作用 | 证据 |
|---|---|---|
| **任何 `pi` 启动** | `main.ts` 在创建 session manager 前就调用 `runMigrations(cwd)`：依次 `migrateAuthToAuthJson()`、`migrateSessionsFromAgentRoot()`、`migrateToolsToBin()`、`migrateKeybindingsConfigFile()`、`migrateExtensionSystem(cwd)`；会读/写/重命名 `~/.pi/agent` 与 cwd 下文件 | `packages/coding-agent/src/main.ts:724`、`migrations.ts:305-315` [直接证据] |
| **按旧版本打开会话** | `loadEntriesFromFile` 若文件末尾缺换行会 `appendFileSync(path, "\n")`；`_loadEntries` 若 `migrateToCurrentVersion()` 为真（header `version < 3`）会 `_rewriteFile()` 整文件重写 | `session-manager.ts:673`、`:1104-1106`、`:41`（`CURRENT_SESSION_VERSION=3`） [直接证据] |
| **SDK 恢复现有会话** | `hasExistingSession` 且分支上无 `thinking_level_change` 时 `sessionManager.appendThinkingLevelChange(thinkingLevel)`（追加写会话文件）；新会话则追加 `model_change` + `thinking_level_change` | `packages/coding-agent/src/core/sdk.ts:442-453` [直接证据] |
| **打开默认 bucket** | `getDefaultSessionDir(cwd)` 不存在就 `mkdirSync`；`SessionManager` 构造里 `persist && !existsSync(sessionDir)` 也 `mkdirSync` | `session-manager.ts:599-604`、`:1023-1024` [直接证据] |
| **扩展 `session_start` / 心跳** | 本地 `pi-session-registry` 在 `session_start` 写 `mailbox/presence/<pid>.json` 并每 15s 刷新；`pi-session-integrity` 在 `session_start` 创建/刷新 `owners/<sha256(sessionPath)>.owner.json`（viewer/owner）、写 claim 心跳；本地 README 明确「pi 光 attach 就会追加 `thinking_level_change` / `model_change`」 | `pi-session-registry/README.md`、`pi-session-integrity/README.md` 与 `extensions/` 源码 [直接证据] |
| **关闭会话** | `session_shutdown` 触发所有扩展清理（删除自己 presence、释放 owner、写 logs），且关闭前还可能有尾部追加 | `pi-session-integrity/README.md`（`session_shutdown` 让位语义） [直接证据] |

**结论 [解读]**：插件方案（无论多小心）要求「先开一个会话实例」，而开实例就触发了上表整条链路；即使被迁移的会话未打开，扩展名册/指针/日志心跳也会被本次迁移会话本身改写，且 `runMigrations` 会触碰无关文件。**离线 CLI 不加载 pi 运行时、不注册扩展、不写 presence/owner/claim、不读取候选文件之外的内容**，才能做到「迁移前后除目标元数据外零污染」。这与用户给定理由完全吻合，也与 pi-relay（独立包/离线 CLI）的形态一致。

---

## 3. 包定位、命名与仓库布局

### 3.1 命名

- 推荐包名/CLI 名：**`pi-session-rehome`**（bin：`pi-session-rehome`）。
  - 「rehome」= 给会话重新安家，语义准确且不夸大为「移动仓库」。
- 候选与冲突核对 [外部资料]：
  - `@clementprevot/pi-session-relocate`（扩展，`/migrate` `/move` `session_move`）——名字占用；
  - `@moguw/pi-session-migrate`（扩展）与 npm 上 `pi-session-move`（扩展）——`migrate` / `move` 类名字占用且是插件；
  - `pi-session-rebucket` 太窄（还涉及 parentSession/伴随目录），`pi-session-batch-migrate` 太长。
- 建议描述词：`pi session ownership migration CLI`，不写 `pi-package`/`pi.extensions`（**不放进 pi 的扩展发现目录、不带 `pi` manifest**）。

### 3.2 仓库与目录建议

- 建议放在本机 `~/agent-utility/pi-related/pi-packages/pi-session-rehome/`，**独立 git 仓**（与 `pi-relay` 四个子仓并列，或套件内新增一个兄弟仓；不放进 `pi-plugins/self`、不放进 `pi-upstream`）。
- 单包即可（**不拆四包**）：pi-relay 拆四包是因为有跨机协议/适配层/CLI；本工具单机离线、单入口，拆包只会增加维护成本。建议目录：

```
pi-session-rehome/
  package.json            # type: module, bin: {"pi-session-rehome":"./bin/pi-session-rehome.mjs"}, engines node>=22.19, 零 runtime 依赖
  bin/pi-session-rehome.mjs
  lib/
    cli.mjs               # 参数解析/帮助/exit code
    paths.mjs             # agentDir/sessionsDir/bucket 编码/resolvePath 语义
    lock.mjs              # 专用锁 + journal 原子写
    scan.mjs              # 只读 inventory（流式读 header、伴随目录、artifact、坏行统计）
    mapping.mjs           # 映射文件解析/校验/冲突检测
    plan.mjs              # 生成 plan（纯函数，不改盘）
    preflight.mjs         # 活跃会话/owner/claim/presence/新鲜度检查
    apply.mjs             # 事务式 apply/recover
    verify.mjs / rollback.mjs / doctor.mjs / selftest.mjs
    adapters/…            # 可选：只读扫描外部面（session-index/handoff/taskboard）
  test/                   # node:test + 自建夹具生成器（临时目录）
  docs/design.md
  README.md
  scripts/check-hardcode.mjs   # 对齐 pi-relay 的零硬编码门禁（禁止本机用户名/绝对 home/IP）
```

- 与本机数据/配置/状态分离（沿用 pi-relay 的 XDG 四分离，且**不把状态塞进 `~/.pi/agent`**）：
  - 配置（可选）：`~/.config/pi-session-rehome/config.toml`；
  - 状态/锁/日志/事务：`~/.local/state/pi-session-rehome/`（`tx/<txid>/meta.json`、`journal.jsonl`、`headers/*.orig`；`lock/`）；
  - 无缓存目录要求；`apply` 的临时 staging 放在 `sessions/` 同文件系统下的隐藏临时名（保证 rename 原子），完成后清理。
- 环境变量对齐 pi：支持 `--agent-dir`、`PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`），以及 `PI_CODING_AGENT_SESSION_DIR` / `--session-dir` 用来识别「自定义会话目录」（`config.ts:611 ENV_SESSION_DIR`）。

### 3.3 与 pi-relay 的关系与边界

- **不是 pi-relay 的子命令、不依赖 pi-relay**：pi-relay 是 PC⇄elden 接力/对象同步；本工具是本机单次所有权迁移，职责、数据面、生命周期都不同。耦合会让它们互相拖版本。
- **可复用的只是工程约定** [解读]：零 runtime 依赖、Node 内置 `fs`、`O_EXCL` 锁 + `tmp+rename` 原子写、append-only journal、`selftest` 无网络夹具、`check-hardcode.mjs`、npm 单 bin 入口、文档/验收证据同仓。
- **与 `pi-relay-adapters` 的边界**：pi-relay 的 adapter 是只读扫描/脱敏投影（`pi-relay-adapters/README.md`: `canWriteLocal=false`），本工具是写盘工具；可以在文档里共享「pi 存储面清单」认知，但不把写逻辑塞进只读适配层。pi-relay 的快照里如果缓存了旧会话摘要/路径，下次 `pi-relay sync` 重新扫描会自然更新，不需要本工具去改 pi-relay 数据仓。

---

## 4. 本机只读审计（迁移必须面对的真实数据形状）

对 `~/.pi/agent/sessions` 的只读扫描（只读每个顶层文件的第一行，不读正文；统计脚本未写任何文件）：

| 观测项 | 数值 | 含义 / 设计后果 |
|---|---|---|
| sessions 体量 | **4.8 GB**，191 个条目（177 个 `--…--` bucket） | 不能整树读入内存；scan/apply 需流式、按需 |
| 顶层 `.jsonl` | 1973 个 | 批量规模真实存在；plan 需支持上千条 |
| header cwd 编码 ≠ 所在 bucket | **163 个**（分布于若干 bucket，如 `--home-<user>-agent-extras-agent-generic-pi-hub--` 里 header cwd 是 `/home/<user>/pi-hub`；`--home-<user>-src-kirin-tool-linux--` 混有 `/home/<user>/P40pro`） | **按 header 匹配/迁移**；bucket 仅作为文件位置；需报告 mismatch 供选择 |
| 含多个不同 cwd 的 bucket | 4 个 | 部分 bucket 天然「混装」，迁移可能只搬其中一部分，不能整桶盲搬 |
| 无法解析/非 session header 的顶层文件 | 5 个 | 必须保留原样并报告，绝不「顺手修复」 |
| sessions 根目录直接放的 `.jsonl` | 6 个（v0.30.0 旧 bug 遗留，另含 `.pi-subagents-fork-cleanup`） | 提供 `--include-stray` 可选处理，默认只报告 |
| 嵌套子代理 `session.jsonl` | **3303 个** | 位于 `<bucket>/<stem>/<runId>/run-0/session.jsonl`，伴随父会话搬迁；也是批量规模的一部分 |
| `subagent-artifacts` 目录 | 30 个（bucket 级 `<bucket>/subagent-artifacts`） | 与 bucket 同生命周期，需单独策略（见 §5.4） |
| `session-integrity/owners/*.owner.json` | 233 个（9 个 pid 仍存活；mode: owner 226 / viewer 7） | 可作为活跃写者/打开者的预检信号，但**不重写** |
| 会话正文/详情中的路径引用 | 抽样 150 个文件即见：`message.sections.cwd` 149、`details.mission.cwd` 172、`details.runs[].sessionValue` 156、`arguments.cwd` 89、`details.job.cwd` 86 等 | 证明「只改 header」的必要性：这些是历史内容/工具参数，重写即篡改 |

[直接证据] 以上均来自本机只读扫描与 `head -1`/JSON 解析；`subagent-artifacts`/run 目录结构另见 pi-subagents 源码（§5.3）。

---

## 5. 数据面清单与精确改写规则

### 5.1 编码规则与会话发现规则（必须与 pi 完全一致）

- bucket 编码（源码 `session-manager.ts:592-596`）：
  ```text
  resolvedCwd = resolvePath(cwd)                 // 展开~ + path.resolve，绝对化
  safePath = "--" + resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--"
  sessionDir = join(agentDir, "sessions", safePath)
  ```
  - `[直接证据]` 窗口/转义细节：只去掉开头一个分隔符，然后把 `/`、`\`、`:` 都替换成 `-`；不做 URL 编码/哈希，因此存在碰撞（issue #4877 [外部资料]）。实现必须复制这一公式（不要发明新编码）。
  - 目标 `cwd` 写入 header 前用与 pi 相同的 `resolvePath` 语义绝对化；不写 `~`。
- 会话文件命名：`<ISO时间戳把 : 和 . 换成 ->_<sessionId>.jsonl`（`session-manager.ts:1083-1085`）；迁移不改名。
- 发现语义（影响为什么两处都要改）：
  - `SessionManager.list(cwd)` 无 `sessionDir` 时直接列 `sessions/<encoded-cwd>/` 下所有 `*.jsonl`（不按 header cwd 过滤）；`SessionManager.open(path)` 的 `cwd` 取 header `cwd`（`session-manager.ts:1804`）；`findMostRecentSession` 也会读 header cwd；`/resume` 的 All/树视图用 header `cwd` 与 `parentSessionPath`（`session-selector.ts:196-212`）；`listAll` 遍历 sessions 下所有目录（`session-manager.ts:1974-1990`）。[直接证据]
  - `[解读]` 因此：**只改 header 不搬 bucket** → 新目录 `pi -c` 找不到；**只搬 bucket 不改 header** → 打开后仍把旧 cwd 当工作目录、All 视图/树仍显示旧路径。必须两件事同时完成。
- 自定义 session 目录（`--session-dir` / `PI_CODING_AGENT_SESSION_DIR` / settings `sessionDir`，`main.ts:742-747`）：文件不在 `sessions/<bucket>` 下，路径与 cwd 无关。**默认跳过不搬**（仅报告；可选 `--rewrite-custom-session-dir-headers` 单独开启，且只改 header 不搬文件）。

### 5.2 会话 JSONL 字段级改写规则

| 行/字段 | 做什么 | 证据/理由 |
|---|---|---|
| **第 1 行 header** `type:"session"` | 解析校验：`type==="session"` 且 `id` 为 string（与 pi `loadEntriesFromFile` 校验一致）；重写 `cwd` → newCwd；若 `parentSession` 是 string 且其路径属于本次搬迁集合（映射后目标路径），改写为新路径；其余字段（`version`、`id`、`timestamp`、未知扩展字段）原样保留 | `session-manager.ts:42-50`、`:1804`、`:1812-1818`、`:869-883`；`SessionHeader` 仅这些字段 [直接证据] |
| `parentSession` 不在搬迁集合 | 保持原值（绝对路径仍有效；不要做前缀误替换，例如 `/old/app2` 不能被 `/old/app` 命中） | 树/线程视图用它找父（`session-selector.ts:196-212`） [直接证据 + 解读] |
| 第 2 行起所有 entry：`message`（含 system/user/assistant/toolResult 的 `content`、`sections.cwd`、`toolsAdded`、`details.*`、`arguments.*`）、`custom`、`custom_message`、`compaction`、`branch_summary`、`label`、`session_info`、`model_change`、`thinking_level_change`、`usage`、`context_edit` | **逐字节原样保留**（不 parse→stringify 回写，避免 key 顺序/空白/转义/emoji 变化；只对第 1 行重写） | 「只改元数据不丢内容」；实盘这些字段大量含旧路径（§4 扫描） [直接证据 + 解读] |
| 坏行/半行（非 header） | 原样保留；plan 报告 `malformed-line` 警告（计数/行号），不丢弃、不补写 | pi 读取时本来会跳过坏行（`parseSessionEntryLine`），我们不应借机改内容 [直接证据] |
| 文件末尾无换行 / 半截尾行 | 原样保留字节，不擅自追加换行（是否补由 pi 下次打开决定） | pi 的 `appendFileSync(path,"\n")` 是它自己的副作用；离线迁移保持最小 diff [直接证据 + 解读] |
| header `version < 3` | **不做 schema 迁移**；照常迁移并报告 `old-version-header`；`version` 字段保持原值 | 避免和 pi 的 `migrateToCurrentVersion` 抢职责 [解读] |
| 未知 entry `type` / 扩展 `customType` | 原样保留 | 扩展自定义状态不在本工具语义内 [解读] |

重写实现要求（可测试的精确算法）：
1. 流式读源文件，按 `\n` 切行，记录每行原始字节；第 1 行单独 parse。
2. 若第 1 行不是合法 session header → 该会话标记 `conflict-unparsable-header`，不进入 apply（除非 `--skip-bad` 显式跳过；默认跳过并报告）。
3. 生成新 header：对 parse 后的对象按原序列化（JS 对象保持键顺序）只改 `cwd`/`parentSession`；保留原字段值类型。计算 `nonHeaderHash = sha256(第2行起原始字节)`、`sourceHash = sha256(整个源文件)`。
4. 写目标：`tmp` 文件写入新 header + `\n` + 原样非 header 字节（逐块拷贝，内存 O(1)）；`fsync`；校验新文件的 `nonHeaderHash` 与源一致后原子 rename 到目标路径。
5. 不覆盖已存在目标（除非目标就是同 id 的已迁移结果且内容符合幂等判据）；冲突见 §7。

> 内容级联说明 [解读]：`message.details.mission.ownerSessionId`、`details.runs[].sessionValue`、`outputArtifactPath`、`arguments.cwd`、`sections.cwd` 等会继续指向旧路径/旧位置——这是**有意不改**，因为它们是历史记录或模型请求原文；需要「历史查询仍可用」时属于另一层（搜索索引重建/符号链接兼容），不在本工具承诺内。设计稿把它列为已知行为，写入 `verify` 报告的 `advisory-stale-references` 计数（只统计不改写）。

### 5.3 伴随目录：子代理 run 目录与 forks

- 结构（pi-subagents 源码 + 实盘）：
  - 子代理会话根：`getSubagentSessionRoot(parentSessionFile)` = `dirname(parentFile)/basename(parentFile, ".jsonl")`，再拼 `/<runId>/run-0/session.jsonl`（`dist-pkg/src/extension/index.js:104-110`；实盘 3303 个 `session.jsonl`）。[直接证据]
  - 分叉子代理会话：`dirname(parentFile)/basename(parentFile,".jsonl")/forks/<runDirName>/…`（`fork-context.ts:218-228`），同样按**父文件路径**派生。[直接证据]
  - 因此顶层会话 `<bucket>/<stem>.jsonl` 的伴随目录是 `<bucket>/<stem>/`（内含 `run-*`、`forks` 等）。[直接证据]
- 迁移规则：
  1. 顶层会话搬家时，若 `<bucket>/<stem>/` 存在，整棵目录随父搬到 `<targetBucket>/<stem>/`（相对路径不变，保持派生规则成立）。
  2. 目录内每个 `*.jsonl` 会话文件（`session.jsonl`、forks 文件）同样做 header 改写：`cwd`→newCwd；`parentSession` 若指向搬迁集合内文件→改新路径（可能指向顶层父或嵌套父）；其余字节保留。实盘样例嵌套 header：`{"type":"session","version":3,"id":"…","timestamp":"…","cwd":"/home/<user>/Bettbox","parentSession":"/home/<user>/.pi/agent/sessions/--home-<user>-Bettbox--/<stem>.jsonl"}`。[直接证据]
  3. 非 jsonl 伴随文件（meta/input/output/transcript 等）原样搬迁，不改内容。
  4. 如果同一顶层会话既没有伴随目录，无需创建空目录。

### 5.4 `subagent-artifacts`

- 路径：pi-subagents 的 `getArtifactsDir(sessionFile, cwd, "session")` = `dirname(sessionFile)/subagent-artifacts`（`src/shared/artifacts.ts:162-178`）→ 顶层会话目录（bucket）级 `<bucket>/subagent-artifacts/`；实盘 30 个。[直接证据]
- 内容：`<runId>_<agent>_meta.json`（含 `parentSessionId`，**ID 不是路径**）、`_input.md/_output.md/_transcript.jsonl` 等；会话正文里也可能出现其绝对路径（如 `childOutputs[].outputArtifactPath`），但不重写正文。[直接证据]
- 策略（设计选择）：
  - **整桶完全迁移**（该 bucket 内所有顶层会话都映射到同一目标 bucket）：`subagent-artifacts` 整目录随桶搬到目标 bucket（保持 `dirname(sessionFile)/subagent-artifacts` 可发现）。
  - **部分迁移**（同桶有会话留在旧位置或去不同目标）：默认**不动** artifact 目录，在 plan/verify 里标 `artifact-ownership-partial` 警告，并把相关 session 的 artifact 引用列为 stale；后续阶段可按 `meta.parentSessionId` + runId 精确切分（Phase 3），MVP 不做，避免误搬别人文件。
  - 不修改 artifact 文件内容。

### 5.5 其他数据面的处置清单

| 数据面 | 字段/引用形态 | 迁移动作 | 证据与理由 |
|---|---|---|---|
| `~/.pi/agent/session-integrity/{owners,claims,conflicts,runtime}` | `owners/<sha256(realpath)>.owner.json`：`pid,startTime,instance,sessionFile,cwd,mode(owner/viewer),claimedAt,updatedAt`；claims 类似（`pi-session-integrity/src/{paths,owner}.mjs`） | **不重写/不删除**；仅作预检：计划内文件/伴随文件存在**存活** pid 的 owner/viewer/claim → 阻断（`--force` 也不默认允许，需显式 `--ignore-live-owner` 并提示风险）；死 pid/过期项忽略（报告 stale 计数） | [直接证据] 这些是本机运行态指针，按旧路径 hash 建 key；改它们容易与活进程打架 |
| `~/.pi/agent/mailbox/presence/<pid>.json` | `pid,sessionId,sessionFile,cwd,heartbeatAt,token,procStart,mode` 等 | **不重写**；预检：存活 pid 且 `sessionFile`/`sessionId` 命中计划，或 `cwd` 命中映射旧路径 → 阻断或警告 | [直接证据] `pi-session-registry/README.md`、实盘 presence 样例；15s 心跳，关闭会删 |
| `~/.pi/agent/mailbox/{inbox,pending,state,logs}` | 按 pid/sessionId 路由；投递状态 | **不重写**；session id 不变所以按 sessionId 的收件箱仍可达 | [解读] 易变运行态 |
| `~/.pi/agent/state/auto/{session-<pid>.json,bg/*,waiting,next,takeover,timers}` | `session-<pid>.json` 有 `pid,cwd,sessionId`；bg entry 带 `cwd,sessionId` | **不重写**；预检：存活 pid 且 sessionId 命中计划或 cwd 命中映射 → 阻断（自动任务可能在写）；已 settled/死 pid 视为历史快照 | [直接证据] 实盘样例 |
| `~/.pi/agent/state/session-spawn/spawns/<id>.json` | `sessionId,cwd,at,source,goal,parentSession(sessionId)` | **不重写**（按 sessionId 记 spawn 台账，无文件路径）；报告 advisory：旧 cwd 记录残留 | [直接证据] 实盘样例；`pi-taskboard/pump.mjs` 用 sessionId 判重 |
| `~/.pi/agent/state/session-index/session-index.md` | 标题+`会话: <文件名>.jsonl`+标题/收尾摘要；无 bucket 绝对路径（只有「范围: /home/…」） | **不手改**（文件头写「自动生成，勿手改」）；因只存文件名与 id，搬 bucket 不使其失效；如需刷新由原生成流程重建 | [直接证据] 实盘文件头与样例；未在本机插件里定位到生成器（可能外部脚本） |
| `~/.pi/agent/state/agent-handoff/{last-handoff.json,briefs/*.md}`、`state/handoffs/*.md` | brief 含 `from-file: <abs session path>`、`cwd: <cwd>`；last-handoff `{at,fromPid,fromSessionId,cwd}` | **不重写**（历史交接记录/一次性消费指针）；报告属于搬迁集合的 brief 路径引用为 stale（advisory） | [直接证据] `pi-agent-handoff/src/brief.ts:111-122`、`last-handoff.ts:69-86`；改 `cwd` 会改变交棒消费判据，风险大于收益 |
| `~/.pi/agent/state/taskboard/{board.db,briefs/*.md,POINTER.md}` | tasks/task_members 有 `cwd`；leases/reservations/events 有 `session_id`；briefs 文本含路径 | **不重写**（session id 不变；taskboard 的 cwd 是任务目标项目维度，不是会话归属）；如需任务 cwd 迁移是单独命令（本设计不做，仅报告） | [直接证据] `pi-taskboard/src/db.mjs` schema、README |
| `~/.pi/agent/trust.json` | `{ "<cwd>": true }` | **不迁移**（明确说明：信任是对新路径的安全决策，应由用户在新目录重新确认） | [外部资料] `@moguw/pi-session-migrate` 文档同结论；实盘 `trust.json` 为 cwd 布尔映射 |
| `~/.pi-web/{session-pins,session-unread}.json` | 按 sessionId / 文件名？ | **不重写**（不在本工具写权限范围；session id 保留通常仍可用） | [推断，未逐字段核对] 属 UI 状态 |
| `~/.local/share/pi-relay/*`（对象/快照） | 由 pi-relay 自己扫描投影 | **不重写**；下次 pi-relay sync 重扫自然更新 | [解读] 见 `pi-relay/README.md` 与 `pi-sync-design.md` |
| `~/.pi/agent/sessions-archive/` | 归档目录（本机当前无） | 不处理；`doctor` 如发现存在则报告未覆盖 | [直接证据] 本机 `ls` 无此目录；外部 `pi-session-archive` 存在 |
| sessions 根目录散落 `.jsonl` | 6 个 | 默认只报告；`--include-stray` 时按 header cwd 映射移入目标 bucket | [直接证据] 实盘 |
| 自定义 session dir 内文件 | 不在 `--<encoded>--` 下 | 默认跳过不搬；显式 opt-in 才只改 header | [直接证据] `--session-dir` 语义 |

---

## 6. CLI 接口设计

### 6.1 入口与全局参数

```text
pi-session-rehome <command> [options]
Commands:
  scan        只读盘点 sessions 树（bucket/header/伴随/坏文件/活跃指针/建议分组）
  plan        根据映射计算迁移计划（绝不写盘）；可输出 JSON 供审阅
  apply       执行计划（默认 dry-run；真正写盘必须 --yes 或 --plan <file> --yes）
  verify      校验某个计划/事务的迁移后状态（只读）
  rollback    按事务 ID 回滚（先校验目标未被追加/改动）
  doctor      环境体检：路径、磁盘空间、锁、活跃会话、目录权限
  selftest    在临时夹具上自检（无网络、不触碰真实 sessions）
  --version / --help

通用：
  --agent-dir <dir>            默认 $PI_CODING_AGENT_DIR 或 ~/.pi/agent
  --sessions-dir <dir>         默认 <agent-dir>/sessions
  --state-dir <dir>            默认 $XDG_STATE_HOME/pi-session-rehome 或 ~/.local/state/pi-session-rehome
  --json                       机器可读输出（stdout JSON，进度/日志走 stderr）
  --quiet / --verbose
  --dry-run / -n               只打印计划/差异，不写任何文件
```

### 6.2 映射来源（`plan` / `apply`）

1. **单条/多条 CLI 映射**：`--from <old-cwd> --to <new-cwd>`（可重复成对，或用 `--map`）。
2. **旧根前缀批量**：`--from-root <old-root> --to-root <new-root>`，路径边界感知：命中 `cwd == old-root` 或 `old-root + sep` 开头；子目录保留相对片段（`/oldroot/app` → `/newroot/app`）。支持一次多个 `--map`。
3. **映射文件** `--map <file>`（JSON 或 TSV）：
   ```json
   {
     "version": 1,
     "mappings": [
       { "from": "/home/me/old-app", "to": "/home/me/new-app", "mode": "subtree" },
       { "from": "/home/me/proto",    "to": "/srv/projects/proto", "mode": "exact" }
     ]
   }
   ```
   TSV 兼容：`old_path<TAB>new_path[<TAB>subtree|exact]`，`#` 注释。
   - 校验：绝对路径、无 `..` 逃逸、`from != to`（相同则 no-op 跳过）、**重叠映射冲突**（同一 `from` 重复不同 `to`；前缀互相覆盖产生歧义 → exit 3）；目标为空/根目录拒绝。
4. **`--dangling`**（可选辅助，不自动迁移）：扫描 header `cwd` 在磁盘上已不存在的会话，按旧 cwd 分组列候选；仍需显式给出 `--to` 或 `--map` 才进入 plan。`[解读]` 仅做人工发现辅助，不做自动猜测。

### 6.3 核心选项（`plan` / `apply`）

```text
--include-stray                允许处理 sessions 根目录散落的 .jsonl
--include-bad                  （默认跳过）坏 header 文件也纳入？默认仍 skip，报告
--rewrite-custom-session-dir-headers   对自定义 session dir 仅改 header（不搬文件），默认关
--allow-bucket-collision       允许目标 bucket 已含其他 cwd 的会话（编码碰撞）/允许合桶
--allow-cross-cwd-bucket       允许源 bucket 中 header cwd 不在映射范围内的会话留在原桶（部分迁移）
--mode move|copy               默认 move（目标校验成功后移除源）；copy 保留源（需配合 --keep-source）
--keep-source                  搬移后保留源文件/目录（作为备份；会双份占盘）
--backup header|copy|none      默认 header：状态目录只存被改写文件的原始 header 行 + 哈希（不复制 GB 级正文）；copy 额外整文件备份
--prune-empty-buckets          迁移后源 bucket 变空时删除空目录（默认保留空目录或仅当桶全空）
--min-free-bytes <n>           apply 前要求目标文件系统剩余空间阈值（默认按计划临时占用估算+安全余量）
--fresh-window <seconds>       最近修改的文件视为可能被活进程写入（默认 120s，参考同类工具）
--yes / -y                     非 --dry-run 的 apply 必须带 --yes（防误触）
--plan <file>                  执行已审阅的 plan 文件（校验 planChecksum；避免 plan→apply 之间文件变化）
--tx <id> / --json
```

### 6.4 Plan 输出（JSON 摘要）

```json
{
  "schema": "pi-session-rehome.plan/v1",
  "generatedAt": "…",
  "agentDir": "/…/.pi/agent",
  "sessionsDir": "/…/.pi/agent/sessions",
  "mappings": [{ "from": "/old/app", "to": "/new/app", "mode": "subtree" }],
  "summary": { "sessions": 120, "companions": 33, "artifactsDirs": 1, "alreadyMigrated": 4, "skipped": 2, "conflicts": 0, "bytes": 12345678 },
  "items": [
    {
      "sessionId": "…",
      "status": "move | already-migrated | skip-custom-session-dir | conflict-* | skip-unparsed",
      "sourcePath": "…/sessions/--old-app--/2026-…_<id>.jsonl",
      "targetPath": "…/sessions/--new-app--/2026-…_<id>.jsonl",
      "header": { "cwd": { "from": "/old/app", "to": "/new/app" }, "parentSession": { "from": null, "to": null } },
      "companionDir": { "from": "…/--old-app--/<stem>", "to": "…/--new-app--/<stem>" },
      "nestedSessions": [{ "path": "…/run-0/session.jsonl", "cwd": {…}, "parentSession": {…} }],
      "hashes": { "sourceSha256": "…", "nonHeaderSha256": "…", "plannedTargetSha256": "…" },
      "warnings": ["malformed-line:3", "stale-content-refs:12", "old-version-header"]
    }
  ],
  "conflicts": [
    { "class": "active-owner", "sessionId": "…", "detail": "pid 123 alive owner pointer…" }
  ],
  "planChecksum": "sha256(canonical(plan 关键字段))"
}
```

退出码约定：`0` 成功/无待办；`2` 用法或映射错误；`3` 存在必须人工处理的冲突（未写任何文件）；`4` 锁被占用；`5` 预检发现活跃会话/近期写入；`6` 写入事务失败（已自动回滚或可 `recover`，报告 tx id）；`7` verify/rollback 前置校验失败。

### 6.5 幂等性

- `plan` 对每个候选会话先判定：header `cwd == 期望新 cwd` 且文件已在目标 bucket → `already-migrated`，重跑无操作（exit 0）。
- 若源路径不存在但目标 bucket 中已存在同 `sessionId` 且 header 已是新 cwd → 同样视为已迁移（支持崩溃后重跑与映射重复应用）。
- 若目标已存在同路径文件：比较 `sessionId`；
  - 同 id、header 已新 cwd、non-header hash 与源一致 → 幂等（可清理源，若源还在）；
  - 同 id、内容不同（分叉/重复 id）→ `conflict-target-exists`，不覆盖；
  - 不同 id 但文件名碰巧相同（UUID/时间戳碰撞极低）→ 冲突，不覆盖。
- `apply` 启动先检查未完成的 journal（`tx/*` 存在 `committed` 缺失），提示/自动 `recover` 后再执行（不叠加脏状态）。

### 6.6 事务、备份与回滚

- **写前日志（WAL）**：`state/tx/<txid>/meta.json`（计划摘要、mappings、planChecksum、pid/starttime）+ `journal.jsonl`（逐条 `begin`/`stage`/`commit-file`/`commit-companion`/`remove-source`/`done`）+ `headers/<n>.orig`（被改写文件的**原始 header 行字节**，几百字节级，足以回滚；非 header 内容从未改写，无需复制）。
- **备份级别**：
  - 默认 `header`：只存原 header 行 + 源/目标哈希 + 移动清单；回滚反向搬文件并写回原 header（体量小、速度快）。[解读] 因为唯一内容变更是 header 行，存整文件 4.8G 级备份性价比低；`--backup copy` 供极度保守场景。
  - `--keep-source`：copy 模式下源保持不动，回滚只需删目标/清 journal。
- **事务步骤（每个会话组）**：
  1. 获取全局锁（§7）。
  2. 重新校验：源哈希/大小/mtime 与 plan 一致；活跃写者预检重跑；文件仍新鲜则阻断。
  3. 在目标 bucket 写新文件到同目录临时名（`.rehome-<txid>.tmp`）：流式写新 header + 原非 header 字节；fsync；校验 non-header hash。
  4. 搬伴随目录：优先同文件系统 `rename`（保留原 inode，原子）；跨设备则逐文件复制+校验+删除；每个 move 写 journal。
  5. 临时文件原子 `rename` 到最终目标路径（若目标已存在，按幂等/冲突规则处理，绝不覆盖）。
  6. 校验目标可读、字节数/hash 符合；写 `commit`。
  7. 移除源文件（move 模式，`--keep-source` 时跳过）；移除源伴随目录（已搬走的空壳）；`--prune-empty-buckets` 时若源 bucket 空则删空目录；写 `remove-source`/`done`。
  8. 任何一步失败：按 journal 逆序回退（删已建目标文件、把已 rename 的伴随目录搬回、清理 tmp），源文件在未确认 commit 前始终存在；事务失败报告 tx id 与原因。进程被 kill：下次 `apply`/`doctor` 检测未完成 tx，提供 `recover`（完成或回滚，依据 journal 与当前磁盘判定）。
- **回滚** `rollback --tx <id>`：
  - 前置校验每个目标文件：当前 non-header hash == 事务记录（说明迁移后没有 pi 再追写新 entry）且 header 仍为新 cwd；任一不满足 → 拒绝并列出被改文件（提示用户手工处理/使用 `--force-detach` 另存新内容），**默认绝不丢弃新对话**。
  - 反向：目标文件 header 写回原 header + 搬回源 bucket；伴随目录搬回；清理目标侧空目录（可选）；写回滚 journal。
- **磁盘空间**：`doctor`/`apply` 预估 `∑(待改 header 的源文件大小)` 的上限（保守：copy 到目标再删源），要求剩余空间 ≥ 预估 + 余量；否则拒绝或建议分批映射。`[解读]` 这是 copy-then-remove 方案的安全代价；后续可优化为同 FS 原地 rename 后小范围改写 header（需更复杂的崩溃一致性，不建议 MVP 做）。

### 6.7 锁与并发安全

- **自有互斥锁**：`state/lock/` 目录 `mkdir` 原子创建（同 pi-session-integrity `owners/<key>.lock` 与 pi-relay `withLock` 的模式）；内含 `holder.json`（pid、pid starttime、bootId、hostname、txid、startedAt）。获取失败：若持有者 pid 死/starttime 不匹配/锁超龄（如 >30min）→ 按原子 rename 到墓地后强夺并记审计日志；否则 exit 4 并打印持有者信息。释放时仅当 holder 是自己的才 rmdir。
- **为什么还需要「外部活跃写者」检查**：pi 本身对会话文件**没有锁**（外部 `pi-session-relocate` 文档明确说明：“Pi has no lock on session files and keeps appending to whatever path it has open”）；本地 `pi-session-integrity` 指针只在装了该插件的进程里出现。因此 `apply` 前做多层预检：
  1. `session-integrity/owners`（含 `mode: viewer|owner`）：pid 存活（并用 `/proc/<pid>/stat` starttime 校验复用）且指向计划内 session/伴随文件 → 阻断。
  2. `session-integrity/claims`：存活 pid 且命中 → 阻断。
  3. `mailbox/presence/*.json`：存活 pid 且 `sessionFile`/`sessionId`/`cwd` 命中映射 → 阻断或要求 `--yes` 明确确认（默认阻断）。
  4. `state/auto/session-<pid>.json`：存活 pid 且 sessionId/cwd 命中 → 阻断（自动化可能在写）。
  5. `/proc/*/fd` 只读扫描（Linux，best-effort）：计划内文件被任何进程打开 → 阻断（参考 pi-session-integrity `openWriters`；其他平台跳过并披露）。
  6. **新鲜度**：文件 mtime 在 `--fresh-window`（默认 120s）内 → 该条冲突（防止未装插件的 pi 正开着；用户可等待或 `--ignore-fresh`）。
  7. **plan→apply 漂移**：`apply --plan <file>` 时重算源 hash；与 plan 不一致的条目整条冲突（不写），提示重新 `plan`。
  8. **全局锁**只保护 rehome 自己；外部 pi 可能在我们执行窗口启动 → 提交前再次检查目标/源路径是否出现新文件/变化；无法完全消除竞态，列为已知风险（§10），建议用户在确认没有活会话的时间窗执行，并在 `doctor` 输出所有活会话清单。
- 并发安全另一个点：`apply` 内多会话可顺序处理（默认串行，便于 journal 与失败定位）；`--concurrency N` 可并行 I/O 但同 bucket 组内串行、保持 journal 顺序；MVP 建议串行。

### 6.8 冲突分类表（默认动作）

| class | 触发 | 默认动作 |
|---|---|---|
| `unparsable-header` | 第 1 行非 JSON/非 session/无 id | skip + warn（不删不改） |
| `header-cwd-unmapped` | header cwd 不匹配任何 mapping（即使所在 bucket 名匹配） | 保留原处，report（提示可能为混桶） |
| `bucket-mismatch` | 编码(header.cwd) != 当前所在 bucket | 作为 `note`；按 header 迁移（如映射命中）或 skip；可 `--strict-bucket` 改为冲突 |
| `overlapping-mappings` | 两条 mapping 前缀重叠/同 from 不同 to | plan 阶段 exit 3，不生成计划 |
| `target-exists-session-id` | 目标已有同路径文件 | 幂等判定或冲突，绝不覆盖 |
| `target-bucket-other-cwd` | 目标 bucket 已含其他 cwd 的会话（编码碰撞） | 默认冲突（需 `--allow-bucket-collision` 或分桶策略） |
| `source-bucket-partial` | 桶内部分会话不走（混桶） | 允许按会话搬；`subagent-artifacts` 留原处并告警；空桶不删 |
| `active-owner-or-claim` / `live-presence` / `live-auto` / `open-fd` | 活跃写者/打开者 | 阻断（exit 5），列 pid/证据 |
| `recently-modified` | mtime 新鲜 | 阻断该条（exit 5），可等待 |
| `plan-drift` | apply 时源 hash/大小/mtime 变了 | 阻断该条（exit 5），建议重 plan |
| `custom-session-dir` | 文件不在 sessions 桶树 | 默认 skip；opt-in 仅改 header |
| `old-version-header` | version<3 | 允许迁移 + 警告（不升 version） |
| `malformed-nonheader-line` / `torn-tail` | 坏行/残尾 | 保留字节 + 警告 |
| `artifact-partial` | 桶部分迁移无法归属 artifacts | 不搬 artifacts + 告警 |
| `parent-outside-set` | parentSession 指向未搬迁会话 | 保留原 parent 路径（有效） |
| `parent-in-set-not-planned` | parent 属于旧映射但被 skip（如冲突） | 该子会话一并 skip 或告警（避免悬空 parent）；默认连带 skip |

---

## 7. 验收与测试方案

### 7.1 夹具（自建，位于 `test/fixtures` 生成器 → 运行时写临时目录，绝不用真实 `~/.pi/agent`）

用工厂函数在 `mkdtemp` 下生成：
- 3 个 bucket（old-app / old-root/sub / new-app 已存在部分会话），每个若干顶层会话（含不同 `version`：1/2/3；含 header 有/无 `parentSession`）；
- 顶层会话伴随目录：`<stem>/<runId>/run-0/session.jsonl`（带 `parentSession` 指回父）、`<stem>/forks/<runId>/session.jsonl`、以及一个非 jsonl 的 `*_output.md`；
- `subagent-artifacts/<runId>_worker_meta.json`（含 `parentSessionId`）与 `*_output.md`；
- 内容陷阱：`message.sections.cwd` 含旧路径、`toolResult` 文本含旧路径、`custom` 数据含旧路径、超长行（>1MB）、非 ASCII/emoji/中文路径、CRLF 行、文件末尾无换行、残尾半行、中间坏行；
- 冲突夹具：目标已存在同 id 文件；编码碰撞映射（`/a/b-c` → 与 `/a-b/c` 同桶）；同桶混放两个 cwd；sessions 根散落 jsonl；自定义 sessionDir 树；
- 运行态夹具（在临时 `agentDir` 下造 `session-integrity/owners`、`mailbox/presence`、`state/auto`，用**当前存活 pid** 与**明显死亡 pid** 两种；mtime 新鲜/陈旧两种）。

### 7.2 用例矩阵

| 组 | 用例 | 断言 |
|---|---|---|
| 单元：路径编码 | 复制 `session-manager.ts:595` 公式做 golden：`/home/u/proj`、`/home/u/a-b` vs `/home/u/a/b-c` 等碰撞、中文/空格、相对路径、带 `~`、Windows 盘符（若支持平台模拟） | plan 的 target bucket 与 golden 一致；碰撞能被检测 |
| 单元：header 改写 | 合法 v1/v2/v3、缺失 cwd、cwd 非字符串、parent 在/不在集合、未知字段保留 | 只改约定字段；其余行字节 sha256 不变；未知字段值类型保持 |
| 阴性/坏值 | 第 1 行非 JSON、`type != session`、空文件、只有 header 无消息、坏中间行、缺尾换行、超长行 | 不崩溃；坏文件 skip 且原样；非 header 内容逐字节相同 |
| 映射校验 | 重叠 from、同 from 不同 to、空/根目标、from==to、不存在旧路径、映射文件坏 JSON/TSV | 明确 exit code 2/3；不改盘 |
| plan dry-run | 对夹具跑 `plan`/`apply --dry-run`，比较全树文件清单+mtime+sha | 零写入（仅状态/日志在 state 目录，且 dry-run 不写 state） |
| 批量规模 | 生成 1000 个会话 / 100 bucket / 含伴随与嵌套（例如 ~2000 文件、~200MB 稀疏内容）；测时间/峰值内存 | 流式实现；内存不随文件大小线性膨胀；输出进度；不 OOM |
| 幂等 | apply 成功后再 apply 同一映射；中途失败后重跑；已迁移文件与未迁移混合 | 二次 exit 0 且零改动（哈希树不变）；无重复文件 |
| 锁/并发 | 两个 apply 同时跑；持有者死锁强夺；活跃 owner（活 pid）/viewer/claim/presence/auto 阻断；mtime 新鲜阻断；plan 后改源文件再 apply | 只有一个成功；活跃信号返回 exit 5 且零写；漂移条目阻断 |
| 事务/回滚 | 注入失败（例如将某个目标目录设只读/或测试钩子 fail-at-step）；验证源仍在且可重跑；成功后 rollback 校验 header/路径逐字节恢复；迁移后人工追加一行再 rollback | 失败自动回滚或 recover 完成；回滚后原树哈希一致；有追加时回滚拒绝并列出文件 |
| verify | 正常迁移后 verify 通过；手工破坏一个 parentSession/嵌套 header 后 verify 报错 | 检测出悬空 parent/错 cwd/残留源 |
| 面清单行为 | handoff brief、taskboard db、trust.json、session-index、owner/claim 夹具 | 迁移前后这些面**字节不变**；verify 列出 advisory stale 引用计数而不改 |
| artifacts 策略 | 整桶迁移 vs 部分迁移 | 整桶搬 artifacts；部分迁移不搬且告警 |
| 安全/硬编码门禁 | `scripts/check-hardcode.mjs` 扫代码与 README 不含本机 home/用户名/IP；selftest 无网络 | 门禁通过；selftest 在隔离临时目录完成 |

### 7.3 验收门槛（实现完成后）

1. `node --test test/*.test.mjs` 全绿，含上述所有组；`pi-session-rehome selftest` 通过且无网络调用。
2. 在**复制出来的真实会话子集夹具**（只读复制若干真实文件到 /tmp，绝不动原树）上：`scan` 统计与只读基线一致；`plan` 列出的不匹配/坏文件数与实测一致；`apply --dry-run` 零写入；实际 `apply` 后 `verify` 通过、非 header 内容哈希全部一致；`rollback` 后树逐字节恢复。
3. 真机灰度（Phase 3 才做，且用户显式授权）：先选一个测试 cwd 的少量会话或 `--keep-source --backup copy` 执行，核对 `pi -r` All 视图/树、`pi -c` 新目录可继续、子代理目录可发现；全程记录 tx 并保留回滚路径。

---

## 8. 分期计划与未决风险

### 8.1 分期

- **Phase 0（只读工具，先交付）**：`scan` + `doctor`（含活跃指针盘点、bucket/header mismatch、坏文件、散落文件、碰撞候选、体量统计）。零写风险，先让用户看清本机 163 个 mismatch 等现状。
- **Phase 1（核心迁移）**：映射解析/校验 → `plan`（JSON/表格、checksum）→ `apply`（锁、预检、header 重写、bucket 搬迁、嵌套伴随目录与 parentSession 重写、journal）→ `verify`。覆盖单条/`--from-root`/映射文件批量。
- **Phase 2（安全与运维化）**：`rollback`、崩溃 `recover`、`--backup copy/keep-source`、并发/活跃检测完备化（`/proc` fd）、冲突分类细化、性能（并行/大文件流式）。
- **Phase 3（外围与集成，按需）**：`--dangling` 旧路径分组建议、`subagent-artifacts` 按 `parentSessionId` 精确切分、可选 `--rewrite-custom-session-dir-headers`、与 pi-relay 文档互链/可选只读适配简报；Windows 路径/长路径处理。
- **明确不做**：pi 插件形态、会话正文路径重写、taskboard/trust 迁移、自动调用 pi 验证（会触发副作用；验证只做离线 verify + 用户自行手动开 pi）。

### 8.2 风险与缓解

| 风险 | 说明 | 缓解 |
|---|---|---|
| 无全局文件锁导致的竞态 | pi 对 session 文件无锁；未装 `pi-session-integrity` 的进程不会被指针发现 | 多层预检 + mtime 新鲜度窗口 + 建议关停所有 pi；apply 前二次校验源哈希；无法 100% 消除（诚实边界） |
| bucket 编码碰撞 / 长路径 | `/a/b-c` 与 `/a-b/c` 同桶；超长 cwd 触发 `ENAMETOOLONG`（issue #4877 评论区） | plan 检测 `target-bucket-other-cwd` 默认冲突；写目标前检查路径长度上限并报告 |
| 部分迁移的 artifacts 归属 | bucket 级 `subagent-artifacts` 是共享的 | 整桶才搬；部分迁移留原处 + 告警；Phase 3 精确切分 |
| 历史正文绝对路径变旧 | 不改正文导致 `details.*`/`arguments.cwd`/artifact 绝对路径仍指旧位置 | 设计明示 + verify 统计 advisory；不做易误伤的文本替换 |
| 规模/IO | 4.8GB、3303 嵌套文件；copy-then-remove 临时双份 | 流式 O(1) 内存；`doctor` 预估空间；分批映射；同 FS 优先 rename 未改内容文件；Phase 2 优化 |
| 回滚失效 | 迁移后 pi 继续在各会话追加新内容，回滚不应丢弃 | 回滚前校验 non-header hash 未变；变了就拒绝并列清单 |
| 活跃检测依赖本地插件 | 仅覆盖装了 `pi-session-integrity`/`pi-session-registry` 的进程 | doctor 明示检测覆盖范围；新鲜度窗口兜底；文档建议操作时关闭 pi |
| 自定义 sessionDir / 多 agentDir | 文件不在默认桶树或 `PI_CODING_AGENT_DIR` 指针不一致 | 默认 skip + 明确报告；显式 `--agent-dir`/`--sessions-dir` 覆盖 |
| Windows/编码 | 分隔符/盘符编码、大小写、长路径 | 复用同一编码公式 + 平台测试（Phase 3）；MVP 以 Linux/macOS 为先，文档声明 |
| 外部消费者未穷尽 | pi-web、pi-hub、其他自研脚本可能按绝对路径索引会话 | 仓库审计范围外；设计按「session id 不变、可发现性靠桶+header」保证主链路；其余列为待查 |

### 8.3 未决问题（需用户/实现阶段拍板）

1. 默认命令名与是否提供短别名（`pi-session-rehome` vs 更短）。
2. `apply` 默认是否强制 `--yes`（本稿建议强制，防误触）。
3. 默认 `--mode move` + `--backup header` 是否满足用户安全预期，还是默认 `--keep-source`（双份占盘换更稳）。
4. 是否把 `scan` 发现的 163 个「bucket 与 header 不一致」历史遗留默认按 header 修正（本稿：映射命中才迁，未命中只报告，不做自动纠正）。
5. `subagent-artifacts` 是否需要在 Phase 1 就做按 `parentSessionId` 切分。
6. 是否/何时支持用符号链接把旧 bucket 指向新 bucket 作为过渡（本稿不做；可能引发 pi 列表/编码混乱）。

---

## 9. 与上一轮调研/外部资料的对照（Contradictions）

1. **「没有现成的批量迁移方案」——基本成立，但需限定**：
   - `[外部资料]` `@moguw/pi-session-migrate`（pi.dev/packages）确实提供「按旧项目整组迁移」（扫描 header cwd 不存在的 dangling sessions、按旧路径分组、重写 `cwd`+`parentSession`、按 session id 跳过、保留源目录作备份、正文逐字复制），但它是 **pi 扩展**（需在会话里运行）、默认**复制**而非移动、且只在当前项目为目标的交互选择下工作，不满足「离线 CLI/批量移动/映射文件/事务」需求。
   - `[外部资料]` `@clementprevot/pi-session-relocate` 是单会话扩展（`/migrate` `/move` `session_move`），重写 header cwd、搬 bucket、relink 子代理/分叉/artifacts、回收晚写、有未完成开关的会话检查——但仍依赖运行会话、每次只处理当前/选中的单个会话，没有「旧根批量」。
   - `[外部资料]` npm `pi-session-move`（ProbabilityEngineer）也是扩展 + `pil` CLI，面向当前会话移动/lineage；非批量归属迁移。
   - `[外部资料]` earendil-works/pi#6394 确为 closed as **not planned**（2026-07-07）；另有相关 #4877（session folder collision）讨论编码碰撞/迁移，但结论是问题可在 pi 外解决，未给出官方批量 CLI。
   - `[解读]` 所以「没有离线批量 rehome CLI」成立；准确说法应是「没有满足本需求的现成方案」，而非「完全没有批量功能」。
2. **「bucket 名 = cwd」的隐含假设与实盘矛盾**：177 个桶中 163 个顶层文件 header cwd 与桶名不一致（多为复制/历史改造遗留），且 #4877 证明编码有损。设计必须以 header 为准并显式处理 mismatch/碰撞，不能直接 `mv <old-bucket> <new-bucket>` 了事。
3. **「打开会话就会追加元数据」的精确边界**：上游 0.50.8 changelog 修过 `switchSession()` 恢复时追加 spurious `thinking_level_change`，当前 `sdk.ts:442-446` 是「分支缺少 thinking entry 才追加」；本地 `pi-session-integrity` README 仍写「pi 光 attach 就会追加 thinking_level_change / model_change」。两者可同时为真：新会话/缺 entry 的旧会话必追加，已有 entry 的会话不一定。**不影响结论**——即便是「不一定」且只追加一条，也足以破坏「离线迁移前后只改 header」的确定性；再加上启动 `runMigrations`、尾换行修补、v<3 整文件重写、扩展 `session_start` 写 presence/owner/claim，插件形态仍然不可取。

## 10. Missing evidence / 未验证项

- 本运行环境**没有加载 `source_check` 工具**（工具清单只有 web_search/web_fetch 等），因此外部资料的「决定级」声明（如 `@moguw/pi-session-migrate` 的行为、#6394 状态）来自 pi.dev/GitHub 页面抽取内容，未做独立的二次原子校验；本地结论来自直接读源码/实盘文件。
- 未实测 pi-subagents 在会话路径搬家后「恢复旧后台 run / mission」是否失败（pi-session-relocate 文档提示可能不行；本次未在代码里逐条验证恢复路径的路径依赖）。
- 未穷尽审计本机所有第三方/自研消费者是否按绝对 session 路径建索引（已看：`session-integrity`、`mailbox/presence`、`state/auto`、`session-spawn`、`session-index.md`、`agent-handoff`、`taskboard`、`trust.json`、`pi-relay`；未逐字段查 `pi-hub`/`pi-web` 全部存储）。
- `state/session-index/session-index.md` 的生成器未在本地 `pi-plugins/self` 定位到（可能由外部脚本/已迁移包生成）；其刷新机制待查。
- 未验证 Windows 下编码/大小写/`ENAMETOOLONG` 的真实行为（仅据源码与 #4877 讨论推断）。

---

## 11. Sources

**本地源码/实盘（直接证据）**
- `~/agent-utility/pi-related/pi-upstream/packages/coding-agent/src/core/session-manager.ts`：`SessionHeader`（:42-50）、`CURRENT_SESSION_VERSION=3`（:41）、bucket 编码 `getDefaultSessionDirPath`（:592-596）、`getDefaultSessionDir` mkdir（:599-604）、`loadEntriesFromFile` 尾换行（:673）、`_loadEntries` 迁移重写（:1104-1106）、`newSession` 文件名（:1080-1085）、`open/list/listAll/findMostRecentSession`（:1804、:754、:1915-1940、:1974-1990）、`SessionInfo.parentSessionPath`（:869-883）。
- `~/agent-utility/pi-related/pi-upstream/packages/coding-agent/src/core/sdk.ts:442-453`（打开现有会话补 `thinking_level_change`；新会话写 `model_change`+`thinking_level_change`）。
- `~/agent-utility/pi-related/pi-upstream/packages/coding-agent/src/migrations.ts:84-127,305-315`、`src/main.ts:724-747`（每次启动跑 migrations；sessionDir 解析）。
- `~/agent-utility/pi-related/pi-upstream/packages/coding-agent/src/modes/interactive/components/session-selector.ts:196-212`（用 `parentSessionPath` 建树）。
- `~/agent-utility/pi-related/pi-plugins/self/pi-session-integrity/{README.md,src/paths.mjs,src/owner.mjs,src/claim.mjs}`：owner/claim 路径与 key = `sha256(realpath).slice(0,32)`、viewer/owner、心跳 TTL、锁语义、打开即写指针。
- `~/agent-utility/pi-related/pi-plugins/self/pi-session-registry/{README.md,src/registry.mjs,extensions/pi-session-registry.ts}`：presence 字段、`session_start` 写、15s 心跳、`sessionFile`/`cwd`。
- `~/agent-utility/pi-related/pi-plugins/self/pi-agent-handoff/src/{brief.ts:111-122,last-handoff.ts:69-86}`：brief `from-file`/`cwd`、last-handoff `{at,fromPid,fromSessionId,cwd}`。
- `~/agent-utility/pi-related/pi-plugins/self/pi-taskboard/{README.md,src/db.mjs}`：tasks/members `cwd`、leases/reservations `session_id`。
- `~/agent-utility/pi-related/pi-plugins/external/pi-subagents/{src/shared/artifacts.ts:162-178,src/shared/fork-context.ts:218-228,src/extension/index.ts:150,dist-pkg/src/extension/index.js:104-110}`：`subagent-artifacts` 与 `getSubagentSessionRoot` 按父文件路径派生。
- `~/agent-utility/pi-related/pi-packages/pi-relay/{README.md,AGENTS.md,docs/pi-sync-design.md,pi-relay-adapters/README.md,pi-relay-cli/package.json,pi-relay-core/locks.mjs}`：独立 npm/CLI 形态、XDG 四分离、锁/journal/selftest/零硬编码/只读 adapter。
- 本机只读快照（2026-12-23）：`~/.pi/agent/sessions`（177 桶 / 1973 顶层 jsonl / 4.8G / 163 mismatch / 4 混桶 / 5 坏 header / 6 根散落 / 3303 嵌套 `session.jsonl` / 30 `subagent-artifacts`）、`~/.pi/agent/session-integrity`（233 owners，9 活）、`~/.pi/agent/mailbox/presence`、`~/.pi/agent/state/{auto,session-spawn,session-index,agent-handoff,taskboard}`、`~/.pi/agent/trust.json`。

**外部资料（发现级，未做 source_check 二次校验）**
- pi.dev/packages/@clementprevot/pi-session-relocate — 单会话扩展、`/migrate` `/move` `session_move`、重写 header cwd、搬 bucket+子代理+forks+artifacts、检查活会话、正文不改、`session-relocate:v1:moved` 事件。
- pi.dev/packages/@moguw/pi-session-migrate — 扩展；扫描 dangling sessions 按旧项目分组批量迁移；重写 header cwd+parentSession；按 id 跳过；保留源目录备份；正文 verbatim；trust 不迁移。
- pi.dev/packages/pi-session-move（ProbabilityEngineer）— 扩展 + `pil` CLI，当前会话移动/lineage/prune 辅助。
- earendil-works/pi Issue #6394「Move the sessions directory when the repo changes its location」— closed as not planned（2026-07-07）。
- earendil-works/pi Issue #4877「Session folder collision」— 编码碰撞（`/a/b/c/d` 与 `/a-b/c-d` 同桶）、迁移/锁讨论、长路径 `ENAMETOOLONG` 讨论。
- docs.earendil.com/pi/latest/session-format — SessionHeader/条目类型/文件位置编码公式（与本地源码一致）。
- can1357/oh-my-pi Issue #5385 — 其他 fork 的同类需求/实现讨论（`omp session migrate --from/--to` 最终 not planned），仅作旁证。

**Rejected/deprioritized**
- npm/yarn 上旧 `@mariozechner/pi-coding-agent` 页面（仅用于确认 session 行为摘要与迁移历史；以本地源码为准）。
- 各类搜索结果摘要中未署名博客/二手文章：未采用为证据。
- `pi-session-integrity` 的 `session-history/` 旧影子库（本机不存在、0.3.0 已停写）：不纳入迁移面，仅 `doctor` 可报告遗留。




外部agent第一轮审计以后的问题：
一、我认为必须改/必须拍的几件事
1. parentSession 的“搬迁集合判定”是当前设计里最脆弱的一环

你在 §5.2 写得很清楚：parentSession 若属于本次搬迁集合则改写，否则保留。但在 §6.8 又补了一条 parent-in-set-not-planned 默认连带 skip。这里有一个语义空洞：什么叫“属于搬迁集合”？你用的是“映射后目标路径”——但映射是 old cwd → new cwd，而 parentSession 是文件路径，不是 cwd。一个会话的 parentSession 指向的文件，可能：

    在同一个旧 bucket 里、且该 bucket 被映射命中 → 显然在集合内；

    在另一个旧 bucket 里、那个 bucket 没有被本次映射命中 → 不在集合内，但它的 cwd 可能也被映射了（只是用户没给那条映射）；

    在自定义 sessionDir 里 → 永远不在集合内。

你的设计默认“映射命中 cwd 即集合成员”，但父文件的 cwd 映射和父文件本身的搬迁是两件事。如果用户只映射了子会话所在目录、没映射父会话所在目录，parentSession 会被判定为“不在集合内”而保留旧路径——这在 pi 的树视图里会表现为悬空父指针（父文件还在旧 bucket，树能解析，但跨桶链接）。这不一定错，但你需要在 plan 输出里明确区分 parent-in-set / parent-outside-set / parent-unmapped-but-cwd-mapped 三种，并让用户看到“这次迁移会让哪些会话的 parent 指针暂时跨桶”。否则这是个静默行为，用户第一次遇到会以为迁移坏了。

建议：把 parentSession 的改写判定从“目标路径在集合内”升级为“源文件在本次实际搬迁清单内”（即 plan 里 status 为 move 的那些），并在 plan 里单列 parentRefs: { resolved: in-set | out-of-set | cross-bucket-deferred }。这个改动不复杂，但它把最容易被误解的行为变成了显式可审计的。
2. --backup header 的回滚语义依赖一个未验证假设

你设计默认备份只存“被改写文件的原始 header 行 + 哈希”，回滚时“反向搬文件并写回原 header”。这里隐含假设：迁移期间除 header 外没有任何字节变化。你确实把非 header 逐字节保留做成了硬约束，所以源→目标时成立。但回滚路径有两个时间窗：

    迁移完成后、回滚前，pi 可能已经打开过目标会话并追加了 thinking_level_change（你自己在 §2 就论证了“打开会话会追加”）。这时 non-header hash 变了，你的回滚前置校验会拒绝——这是对的，但意味着默认 backup 级别下，一旦用户迁移后开过 pi，回滚就不是“一键”而是“拒绝并列清单”。这个体验需要写进 README 的显眼位置，而不是藏在 §6.6 的细则里。

    更微妙的是：嵌套 session.jsonl 的 header 也被改写，但你的 headers/<n>.orig 是“被改写文件的原始 header 行”——需要明确这是每个被改写文件各存一份（顶层 + 每个嵌套），否则回滚嵌套 header 时会缺原文。§6.6 的文字读起来像是按文件存，但 §5.3 的嵌套改写规则和 §6.6 的备份描述之间没有显式连线。建议在 journal 里给每个被改写文件一个独立 header-backup 条目，并在 rollback 校验里逐文件核对。

3. 活跃检测的“覆盖范围诚实声明”应该前移到 plan，而不是 doctor

你在 §6.7 把多层预检做得很细，但 §8.2 也诚实承认“未装 pi-session-integrity 的进程不会被指针发现”。问题是：plan 默认不写盘、但用户看 plan 时最需要知道的就是“这次迁移有没有竞态风险”。如果活跃检测只在 apply 阶段做，用户会先看到一个干净的 plan，然后 apply 时被 exit 5 打断——这是二次往返。

建议：plan 输出里就带 liveness: { checked: [...signals], coverage: "integrity+presence+auto+freshness", blindSpots: ["uninstrumented pi process", "non-local NFS client"] }，并在人类可读输出里用一行警告标明“检测覆盖范围”。这不改变安全性，但改变用户对 plan 的信任校准。

二、值得在写代码前想清楚、但不阻塞的几件事
1. 命名：rehome 很好，但 CLI 的“动词面”可以更收敛

scan / plan / apply / verify / rollback / doctor / selftest 七个命令对 MVP 略多。verify 和 doctor 的边界在用户心智里容易模糊（都是“检查”）。可以考虑：MVP 只出 scan / plan / apply / rollback，doctor 作为 scan --doctor 的别名或 Phase 2 再独立，selftest 保留但只在开发/CI 用、不进用户 help 首屏。这不是设计缺陷，是首屏认知负荷的取舍。
2. --from-root 的路径边界语义要写死成 golden test

/oldroot/app → /newroot/app 的“路径边界感知”听起来简单，但 /oldroot 和 /oldroot2 的前缀关系、/oldroot/ 带尾斜杠、大小写不敏感文件系统、.. 归一化——这些是经典踩坑点。§7.2 的映射校验用例覆盖了重叠映射，但没有专门列“前缀边界”的 golden。建议加一组：old=/a/b，输入 /a/b、/a/b/c、/a/bc、/a/b/../b/c、/a/b/，断言哪些命中、哪些不命中。
3. planChecksum 的“canonical”定义要固定

§6.4 写 planChecksum: sha256(canonical(plan 关键字段))，但“关键字段”没列。apply --plan <file> 依赖这个 checksum 做漂移检测，如果 canonical 化规则（键排序？排除 generatedAt？排除 warnings？）不固定，跨版本 plan 文件会互相不认。建议在 §6.4 里把 checksum 的输入字段清单写死，并加一个 plan --print-checksum-input 的调试开关（或至少在 selftest 里断言）。
4. “162 个 mismatch 默认只报告不自动纠正”是对的方向，但需要给用户一个“批量认领”路径

§8.3 未决问题 4 你倾向“映射命中才迁，未命中只报告”。这很克制。但实盘有 163 个 mismatch，用户第一次跑 scan 会看到一个很大的数字却不知道下一步做什么。建议 scan 输出里对 mismatch 做按 header cwd 分组的汇总（“这 40 个都声称属于 /home/x/P40pro，当前在 /home/x/kirin-tool-linux 桶里”），让用户能据此写出 --from-root 映射。这是发现辅助，不是自动纠正，符合你的边界。
5. 外部资料标注的诚实性值得保持，但可以在文档里加一句“外部声明未做二次校验”

§10 你已经写了“本运行环境没有 source_check 工具”。建议把这句话也在 README 的 References 节保留——不是自曝其短，而是让读者知道哪些结论是“直接证据”、哪些是“发现级”。这和你 §0 的 [直接证据]/[解读]/[推断] 标注约定是一致的，应该贯彻到对外文档。
