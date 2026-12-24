# 评审报告：pi-session-rehome 设计稿 + 外部 agent 第一/二/三轮审计

> 评审者：独立 reviewer（只读）。未修改任何仓库文件、`~/.pi/agent`、`~/agent-utility`；临时脚本只写 `/tmp/scan-*.mjs`。
> 核对基线：`~/agent-utility/pi-related/pi-upstream` @ `3c8a2cc`（本地源码逐行核对）+ 本机 `~/.pi/agent` 只读扫描（2026-12-23 20:0x 快照）+ `pi-plugins/self/*`、`pi-plugins/external/pi-subagents`、`pi-packages/pi-hub` 源码。
> 被评审文件：
> - 设计稿 + 第一轮外部审计：`…/outputs/abee6215-…/research.md`（541 行）
> - 上游调研 + 第二轮/用户追加/第三轮外部审计：`…/outputs/ad8003a5-…/research.md`（355 行）
> 文中 `[D]` = 直接证据（源码行号/实盘文件），`[I]` = 我的推断。

---

## 0. 结论摘要

**Merge verdict（对设计稿）：OK with notes —— 方向、边界、非插件论证与实盘数字都站得住；但有 4 处「写进代码就会造成静默语义错误」的措辞/规则空洞必须在写代码前定死（见 §2.1、§4-C-P0）。**

对外部审计的裁定（一句话版）：

| 外部审计条目 | 我的裁定 | 关键理由 |
|---|---|---|
| A1 parentSession 集合判定「最脆弱」 | **成立，且我找到更硬的漏洞**：设计稿 §5.2 的「其路径属于本次搬迁集合（**映射后目标路径**）」按字面**永远匹配不上**（parentSession 里是**旧**路径）。必须改成「按源路径查表」。并且审计漏了**反向边**（父搬/子不搬 → 树静默重挂根） | `session-manager.ts:42-50,1703,1876`；`session-selector.ts:196-219` |
| A2 `--backup header` 回滚时间窗 | **成立（体验/文档层），但「假设未验证」不准确**——设计 §6.6 **已经**写了「non-header hash 变了就拒绝并列清单」。真正缺的是：**逐文件**（含嵌套）header 备份的连线、journal 要记录**写入侧** hash/size 才能区分「未动 / 仅追加 / 被重写」、README 显眼位。我给了可执行的「append-preserving rollback」判据 | 4 个文件无尾换行（pi 会 `appendFileSync("\n")`，`:673`）；`sdk.ts:442-446`；`:1104-1106` |
| A3 活跃检测覆盖率前移到 `plan` | **成立且我加强了**：设计 §6.7 第 5 条 `/proc/*/fd` 扫描**实际很弱**（pi 用 `appendFileSync` 逐条追加，`:1199`，**不持有长 fd**）；漏掉的活跃面：pi-hub `boot-sessions.json`（**按 cwd 定时拉起**，含 `every: */30 * * * *`）、`~/.pi-web/sessiond` 常驻守护进程、`/proc/<pid>/cwd|cmdline` 进程扫描 | 见 §2.3 |
| B1 命令面收敛 | **采纳（P2）**：`scan/plan/apply/verify/rollback` 五件套；`doctor` 降级为 `scan --doctor`/`plan` 的内建 preflight；`selftest` 不进首屏 help | 纯认知负荷 |
| B2 `--from-root` 前缀边界 golden | **采纳并升级为 P0 测试**：本机实盘就有 `/home/<user>` vs `/home/<user>1001` 的兄弟前缀（嵌套 header 里 418 个悬空 parent 大量指向 `/home/<user>1001`） | 实盘 |
| B3 planChecksum canonical 定义 | **采纳**：必须列出字段清单；建议把 `items[].{sourcePath,targetPath,hashes}` 纳入，且**不能**替代 apply 时的逐项漂移校验 | §4-C-P0-6 |
| B4 163 mismatch 分组汇总 | **强烈采纳，给数字**：163 个 mismatch 只分布在 **6 个 bucket**、**15 个**声称 cwd 上；Top2 是 `/home/<user>/pi-hub`(65) 与 `/home/<user>`(58) → 用户 2 条映射就能收敛绝大部分 | 实盘 |
| B5 README 外部资料诚实性 | **采纳** | 与 §0 标注约定一致 |
| 第二轮 3 条「必须改」（`verify` 目标位置硬约束 / §1 与 `sessionDir` 正交 / 上游语义偏离声明 / parentSession 独立小节） | **3 条都采纳**；但**第 4 条自身的论据要修正**：`#7497`「软链 bucket 被丢弃」在本快照**已不成立**（`session-manager.ts:1982` 明确 `isDirectory() \|\| isSymbolicLink()`），所以「无软链中间层」只能作为 advisory，不能写死成失败判据 | §2.4 |
| 第三轮（钩子能不能挂） | **结论方向对，但「只能退化成外部 TUI」不准确**：没有 selector 注入点（`interactive-mode.ts:5990-6004` 硬编码 loader）**但**扩展可以用 `SessionManager.listAll()`（`index.ts:307` 导出）+ `ctx.ui.select()` + `ctx.switchSession(path)`（`interactive-mode.ts:2216-2218` → `handleResumeSession` → 缺 cwd 时弹 Continue/Fork/Cancel，`session-cwd.ts:14-54`）实现「in-pi 的一次性选择器」；而且**「看见旧会话」pi 原生已经有了**（`/resume` 按 Tab 切 All scope，`session-selector.ts:160,1055-1068`） | §5 |

---

## 1. 我独立复核的实盘数字（可作为设计稿/外部审计的校准）

扫描脚本只读 header 首行，不改盘（`/tmp/scan-*.mjs`）。

| 观测项 | 我的实测 | 设计稿数字 |
|---|---|---|
| `sessions/` 下 bucket 目录数 | **190** | 177（快照漂移，data 在增长） |
| 顶层 `.jsonl` | **1974** | 1973 |
| 顶层 bucket 名 ≠ `encode(header.cwd)` | **163** | 163 ✅ |
| 无合法 session header 的顶层文件 | **5**（3 个首行是 `message`/`custom_message`；**2 个 0 字节**） | 5（"无法解析/非 session header"） |
| header `version < 3`（顶层 / 嵌套） | **0 / 0** | design 留了 `old-version-header` 类（本机 0 例） |
| 末尾无换行的顶层文件 | **4** | 未给数字（§5.2 有规则） |
| 嵌套 `session.jsonl` | **3307** | 3303 |
| 嵌套**非** session 的 `.jsonl`（`*_transcript.jsonl` 等） | **2352** | **未提及** ← 见 C-P0-4 |
| 顶层 header 带 `parentSession` | **94**（91 同桶、0 跨桶、3 悬空） | 未给数字 |
| 嵌套 header 带 `parentSession` | **3307 / 3307（100%）**；parent→顶层文件存在 2842；parent→另一嵌套 `session.jsonl` 47；**parent 悬空 418**（其中 3 个在 sessions 根之外，大量指向 `/home/<user>1001/...`） | 未给数字 |
| 伴随目录（`<bucket>/<stem>/`） | **661** 个，其中 **459** 有配对顶层 `.jsonl`，**202 是孤儿**（父文件已不在） | 未提及孤儿 |
| 嵌套 header.cwd ≠ 顶层父 header.cwd | **360**（如父 `/home/<user>` vs 子 `/home/<user>/.pi/agent`） | §5.3.2 写「cwd→newCwd」← 见 C-P0-3 |
| bucket 内符号链接 | **0** | 无 |
| 最长 bucket 名 | **81** 字符（距 255 有空间，但 `--from-root` 会变长） | 提到 ENAMETOOLONG |
| 最大单文件 | **29.6 MB**（`--home-<user>-limbus-auto--/2026-11-13T01-12…`） | 只说 4.8 GB 总量 |
| 多 cwd 混装 bucket | **4** ✅ | 4 ✅ |
| mismatch 集中度 | **6 个 bucket / 15 个声称 cwd**；Top: `/home/<user>/pi-hub`(65)、`/home/<user>`(58)、`…/P40pro`(12)、`…/hw-stability`(7)、`…/pi-hub-suite`(7) | 未给分组 |
| `session-integrity/owners` 文件 | **227**（claims 7，conflicts 5） | 233 / 9 活 |
| `mailbox/presence` | **5**（`sessionFile` 可为 `null`；`mode:"rpc"`） | 提到字段 |
| `state/auto/session-*.json` | **8** | 提到 |
| `state/session-spawn/spawns` | **377** | 提到 |
| 其它写盘消费者（设计稿未列） | `~/.pi-web/{sessiond-owner.json,sessiond.sock,session-pins.json,session-unread.json}`（**sessiond 常驻，pid 6553**）；`~/.config/pi-hub/{boot-sessions.json,boot-list.txt,boot-aliases.tsv}`（**按 cwd 配置、含 cron 式 `every`**）；`~/.local/state/pan-sync/{state.json,upload.list,pan-sync.lock}`（**镜像 sessions 树：11,383 个 session 条目**） | 未列（§5.5 只列了 pi 自己与自研 state） |

补充复核：
- `state/session-index/session-index.md` 中 `sessions/--` 出现 **0** 次 → 设计稿「只存文件名，不失效」成立 `[D]`。
- 顶层 5 个坏文件里 2 个是 **0 字节**（`--home-<user>-lobcorp-remake-rs--/2026-12-20T15-29-36…`、`…15-29-37…`）→ 冲突类应区分 `empty-file` 与 `unparsable-header`。

---

## 2. A 三条「必须改/必须拍」的核实

### 2.1 A1 parentSession 的搬迁集合判定 —— **成立，且设计稿措辞本身是 bug 级歧义**

**核对源码语义**：
- `SessionHeader`：`{type, version?, id, timestamp, cwd, parentSession?}`（`core/session-manager.ts:42-50`）。`parentSession` 是**可选字符串**，写入点全部是「**源会话文件的绝对路径**」：`newSession(options.parentSession)` `:1081`、`createBranchedSession/leaf 分支` `:1703`（`previousSessionFile`）、`forkFrom` `:1876`（`resolvedSourcePath`）；上层调用方 `agent-session-runtime.ts:317,355`（`currentSessionFile`/`previousSessionFile`）。`[D]`
- **唯一消费者是 `/resume` 树视图**：`buildSessionInfo()` 把它搬进 `SessionInfo.parentSessionPath`（`:869,883`）；`session-selector.ts:196-219` 用它建树。**核心代码里没有其它读取方**（`grep parentSession` 全仓只有写入点、`rpc-mode.ts:457` 透传、`session-selector` 读取）。`[D]`
- **关键行为**：`buildSessionTree` 只做「如果父路径（**realpath 规范化后**的 key，`session-selector.ts:42-44` → `utils/paths.ts:28-50`）在当前已列出的集合里，就挂父子；否则 `roots.push(node)`」。**没有报错、没有悬空标记**——父不存在时子会话**静默变成根节点**。`[D session-selector.ts:212-218]`

**因此外部审计的两点判断要精修**：
1. 审计说「跨桶链接……悬空父指针」——不准确。`Current Folder` scope 下本来就只列当前 bucket（`session-manager.ts:1927-1941`，默认目录 **不做** header cwd 过滤），父不在集合 → 显示为根，这与迁移无关；`All` scope 是 `listAll()` 跨全部 bucket（`:1948-1990`），只要 parentSession 字符串仍指向真实存在的文件，**跨桶父子照样连线**。所以「跨桶」本身不是错误，**指向不存在的路径**才会丢父子关系，而且表现是「静默变根」而不是「树报错」。
2. 审计提的三态（in-set / out-of-set / unmapped-but-cwd-mapped）方向对，但**判定的键必须是「源路径」**。设计稿 §5.2 写的是「若 `parentSession` 是 string 且其路径属于本次搬迁集合（**映射后目标路径**）……」——按字面理解是拿 parentSession 字符串去和目标路径集合比较，那**永远命中不了**（parentSession 里是旧路径）。这是一处必须改写为「`parentSession` 的规范化源路径 ∈ {status=move 条目的源路径集合} → 改写成**该条目**的 targetPath」的措辞。`[D §5.2 表格第 2 行]`

**我建议的精确定义（可直接贴进 §5.2/§6.8）**：

```
canon(p)       = realpathSync(p) 失败则 path.resolve(p)      // 镜像 utils/paths.ts:28-34
moveMap        = Map<canon(sourcePath), targetPath>          // 由 plan 的 items 构建，status ∈ {move, already-migrated(旧→新)}
                                                                // already-migrated 分支保证「崩溃后重跑 / 部分迁移重跑」仍能改写
对每个将被改写的 header（顶层 + 嵌套）：
  parentKey = canon(parentSession)
  if moveMap.has(parentKey)  → 改写为 moveMap.get(parentKey)，class=parent-moved
  else                        → 原样保留，并分类：
      parent-stays        : 该文件存在且不在 move 清单（含 grew-unmapped / 混桶 / skip-因冲突）
      parent-already-old  : 文件不存在，且其规范路径可由 moveMap 反查（说明上次已搬走）→ 这条其实应该被 moveMap 命中
      parent-dangling     : 文件不存在且不可解析（实盘 418 个嵌套 + 3 个顶层，多为 /home/<user>1001/...）
      parent-outside-root : 不在 sessionsDir 下（自定义 sessionDir / 别的 agentDir）
```

**审计漏掉的反向边（真实存在，且设计稿完全没有冲突类）**：
- 父会话被搬、子会话**没被搬**（子 cwd 不在映射内，或子被 skip）：子的 `parentSession` 仍指旧路径，而旧文件已删 → 迁移后子会话在 `/resume` 树里**静默变成根**，且**不可逆地看不出原来的父子关系**（信息还在 header 字符串里，但 pi 认不出来）。
- 设计稿 §6.8 只有 `parent-in-set-not-planned`（父跳跃、子连带 skip），**没有**「父搬子留」这一类。
- 实测规模：顶层 0 例跨桶 parent（所以现实中对该用户几乎不触发），嵌套 47 例 parent→嵌套 + 2842 例 parent→顶层；**一旦映射命中父 bucket 而未命中子会话 cwd，就会触发**。建议新增冲突类 `child-not-moved-parent-moved`，默认动作：**保持原样 + 警告 + 在 plan 里显式列出「将失去父子显示的会话清单」**（默认不自动改写子 header —— 那是写计划外文件；也默认不阻断，因为数量为 0 时可一键忽略）。可给 `--rewrite-orphan-children-parent` 显式开关。

**另外两条必须写进规范的一致性规则**（审计未提）：
- 归一化**两套规则不能混**：`cwd` 匹配 / bucket 编码走**词法** `resolvePath`（`utils/paths.ts:147-151`，含 `~` 展开、`file://`、win32 归一化，`normalizePath` `:120-145`），而 `parentSession` 建树走 **realpath**（`canonicalizePath`）。设计稿两种都在用但没写清，容易实现成「都用 realpath」或「都用字符串比较」。
- 嵌套复核：**嵌套 header 的 `cwd` 必须按它自己那行做映射查表**，不能照抄父会话的 newCwd。实盘 **360/3307（10.9%）** 嵌套 header 的 cwd 与顶层父不同（例：父 `/home/<user>` vs 子 `/home/<user>/.pi/agent`）。§5.3.2 现在写的是「同样做 header 改写：`cwd`→newCwd」，照做会写错元数据。`[D 实盘样本]`

### 2.2 A2 `--backup header` 回滚语义与时间窗 —— **成立（但要下修一句判断，并补齐判据）**

核实结论：
1. **「未验证假设」这个说法过重**：设计稿 §6.6 回滚节**已经**写了「前置校验每个目标文件：当前 non-header hash == 事务记录（说明迁移后没有 pi 再追写新 entry）且 header 仍为新 cwd；任一不满足 → 拒绝并列出被改文件」。所以语义不是缺失，而是**判据粒度不够 + 缺实现钩子**。
2. 真实会打破「non-header 不变」的 pi 行为，我逐条核到代码：
   - **尾换行修补**：`if (pending) appendFileSync(resolvedFilePath, "\n")`（`session-manager.ts:673`）——**只要打开读一次就写盘**。实盘 **4 个**顶层文件当前无尾换行 → 它们迁移后一旦被 `pi` 读到，non-header hash 立即变，**回滚必被拒**。`[D]`
   - **补 `thinking_level_change`**：`sdk.ts:442-446`（`hasExistingSession && !hasThinkingEntry`）。
   - **v<3 整文件重写**：`migrateToCurrentVersion` + `_rewriteFile`（`:1104-1106`）；本机 0 例，但设计稿的 `old-version-header` 警告应当写明「此条一开 pi 就彻底关掉回滚窗口」。
   - 新建/分叉会多出文件（fork 到新 bucket）→ 回滚只搬回计划内文件，fork 产物留在新 bucket（设计应写明这是**预期行为**并列出）。
3. **逐文件 header 备份**：§6.6 写「`headers/<n>.orig`（**被改写文件**的原始 header 行字节）」，文字上覆盖「被改写文件」，但 §5.3（嵌套改写）与 §6.6 之间没有显式连线，且 `<n>` 无路径映射。审计的这条成立：**必须规定 `journal.jsonl` 里每个被改写的文件一条 `header-backup {relPath, origHeaderBytes(或 state 文件路径), sourceSize, writtenSize, writtenSha256, nonHeaderSha256}`**，rollback 逐文件核对。实盘要改的 header 数量级：顶层 ≤1974 + 嵌套 3307（+ 47）。
4. **更强/更弱默认选择——我建议「保留默认 conservative，但把判据从相等升级为三态」**（成本几乎为零、收益明显）：
   - 事务期多记两个数：`writtenSize`、`writtenSha256`（我们写进目标文件的那段内容哈希），来自 apply 阶段本来就要算的东西。
   - rollback 时对每个目标文件：
     - `sha256(whole) == writtenSha256` → **clean**：可直接字节级回滚（搬回 + 写回原 header）。
     - `sha256(目标文件前 writtenSize 字节) == writtenSha256` 且更大 → **append-only**（pi 只追写）：默认仍拒绝，但提供 `--rollback-policy=append` 做**无损回滚**：把文件搬回旧 bucket、只把第一行换回原 header、**保留追写字节**，并写 `partial-rollback` 记录（不丢任何新对话）。
     - 否则（被 `_rewriteFile` 重写/被外部改动）→ **refuse + 列表**（不变）。
   - 这条让默认 `--backup header` 的「一旦开过 pi 就不能一键回滚」从「死胡同」变成「有明确出路」，也顺便回答审计的「更强/更弱默认」。
5. README 显眼位：审计的这条对。另外建议在 `plan`/`apply` 输出里直接写一行：`rollback-window: 目标文件被 pi 打开（尾换行修补 / 补 thinking entry / v<3 重写）后只能 append 或拒绝；需要长期回滚请用 --keep-source 或 --backup copy`。

### 2.3 A3 活跃检测覆盖范围前移到 `plan` —— **成立，且设计稿的盲区比审计说的更大**

设计稿 §6.7 的 8 条预检我逐条核了实盘信号，结论：
- 1/2/3/4 条（owners / claims / presence / state/auto）：**可用，但字段有坑**。`mailbox/presence/<pid>.json` 里 `sessionFile` **可以是 `null`**（5 个里 3 个是 null），此时只能靠 `cwd`/`sessionId` 命中 → 设计稿「存活 pid 且 `sessionFile`/`sessionId`/`cwd` 命中」这一条够用，但要写清 `null` 语义。`[D 实盘 presence 样本]`
- **第 5 条 `/proc/*/fd` 扫描价值被高估**：pi 追写是 `appendFileSync(this.sessionFile, …)`（`session-manager.ts:1199`，逐条 open/close），**不持有长 fd**；本地 `pi-session-integrity` 的 `openWriters` 自己还只算 write fd（`src/proc.mjs:58-88`）。所以这条只能算 best-effort bonus，**不能当作「挡住活会话」的主判据**；`doctor`/README 不应给人虚假安全感。
- **确实漏掉的活跃/写盘面**（都在本机实跑）：
  1. **`~/.config/pi-hub/boot-sessions.json`：按 `cwd` 配置的自动拉起清单**，且带 cron 式 `every: "*/30 * * * *"` + `windowMinutes` + `maxAgeHours`。pi-hub 会用 `pi --mode rpc --session-id …`（`pi-hub-server/src/pi-args.mjs:86-88`）在**该 cwd 的默认 bucket** 里产/找会话。→ 若映射源 cwd 在这里，**迁移后 30 分钟后可能自动把旧 bucket 复活并新建会话**。这是设计稿完全没覆盖的「活跃源」。建议：`plan`/`preflight` 扫这个文件，命中映射源 cwd → `warn`（甚至默认阻断，需 `--ignore-hub-boot`）。`[D]`
  2. **`~/.pi-web/sessiond`**：常驻守护进程（`sessiond-owner.json` 指 pid 6553，`sessiond.sock` 存在，`session-pins.json`/`session-unread.json` 按会话记状态）。它是「能在任意时刻恢复/派生 pi 会话」的第二个源。建议：`plan` 输出里列出 `pi-web sessiond alive(pid)` 作为 blindSpot，并建议迁移时停掉。`[D]`
  3. **`/proc/<pid>/cwd` + `/proc/<pid>/cmdline` 进程扫描（Linux）**：比 fd 扫描强得多——能直接抓「cwd 是映射源目录的 pi 进程」和「cmdline 里带 `--session <计划内 id>` 的进程」。成本低（几十 ms），建议作为 **第 0 号信号**（先做进程扫，再用指针收尾）。`[D 本机 /proc 可用；pi-session-integrity/src/proc.mjs 已有 pidAlive/procStartTime/procCmdline 现成口径]`
  4. **`--no-extensions` 派生**：pi-hub 在非 `all` 模式会加 `--no-extensions`（`pi-args.mjs:84-85`）→ 那种会话**不写 presence/owner/claim**，指针信号全部消失。这正是「为什么需要新鲜度窗口 + 进程扫描」的硬证据（而不只是「用户没装插件」）。
  5. 次级：`~/.local/state/pan-sync/pan-sync.lock` + 镜像在进行时（实盘 11,383 条 session 路径）→ 迁移会触发大量重传/删除语义（见 C-P2）；`~/.config/pi-hub/hub.log` 仅日志。
- **对审计建议的裁定**：`plan` 输出带 `liveness: {checked[], coverage, blindSpots[], live[]}` 完全正确、成本低。我加两条：`plan` **不要**因活跃信号返回 exit 5（plan 只报告，`--fail-on-live` 可选）；把 `coverage` 写成「已检查信号列表 + 每个信号的语义（指针类 / 进程类 / 新鲜度类）」，`blindSpots` 至少包含：`--no-extensions 会话`、`非本机/网络挂载客户端`、`检查与 apply 之间的新启动`。

### 2.4 第二轮补的「目标位置硬约束」 —— **采纳，但要按当前源码重写判据**

- 我核到 `usesDefaultSessionDir()` 就是**路径相等**：`pathsEqual(this.sessionDir, getDefaultSessionDirPath(this.cwd))`（`session-manager.ts:1160-1162`），而 `SessionManager.open()` 在未传 `sessionDir` 时把 `sessionDir` 设为**文件父目录**（`:1803-1805`）。
- 它的两个实际后果：退出时的 resume 提示会加 `--session-dir <dir>`（`interactive-mode.ts:360-368`）、`/resume` 的 All scope 只用该目录（`interactive-mode.ts:5991-6000`）。
- 所以 `verify` 应当写死这几条（都是当下可验证的）：
  1. `resolve(dirname(target)) === resolve(getDefaultSessionDirPath(newCwd))`（**落在 `sessions/` 直下一层且目录名 == 新 cwd 的编码**）——注意 `:592-596` 的编码公式与 `agentDir` 都参与。
  2. `header.cwd === resolvePath(newCwd)`（`path.resolve` 词法归一）。
  3. basename 不变（`<timestamp>_<id>.jsonl`）；`id` 不变。
  4. 源 bucket 不留同名 `.jsonl`（否则 `/resume` All 里同 id 出现两份）。
  5. `Buffer.byteLength(basename(target)) <= 255`（ENAMETOOLONG，`#9836`；当前最长 81）。
- **但「无软链中间层」这条不能当失败判据**：本快照 `listAll()` 明确 `entry.isDirectory() || entry.isSymbolicLink()`（`session-manager.ts:1982`），且我实扫 bucket 内 **0 个**软链。第二轮引用的 `#7497` 结论在本基线上**已过期**。保留为 `warn/advisory` 即可（真实理由是建树 key 用 `realpath`，见 2.1）。

---

## 3. B 五条「不阻塞」的取舍结论

| # | 结论 | 给实现的具体落法 |
|---|---|---|
| B1 命令面收敛 | **采纳** | MVP 首屏只列 `scan / plan / apply / verify / rollback`；`doctor` 实现为 `scan --doctor`（同一只读盘点 + 磁盘/锁/活跃面板），在 help 里写「别名」；`selftest` 只在 `--help --all` 或 CI 文档出现。理由：`verify`（对已发生的 tx 做后置校验）与 `doctor`（环境体检）语义确实不同，但**把 doctor 藏起来比删掉风险小**。 |
| B2 前缀边界 golden | **采纳（升为必补 P0 测试）** | 用例集直接取自实盘：`old=/home/<user>`，输入 `/home/<user>`、`/home/<user>/pi-hub`、`/home/<user>1001`（**本机真实存在的兄弟前缀，418 个嵌套 parent 指向它**）、`/home/<user>/pi-hub/../pi-hub`、`/home/<user>/`、`/home/<user>-agent-extras`（注意 `-` 也是 **bucket 编码的碰撞来源**，`#4877`）。再加 `--from-root /a/b-c`（编码碰撞用例）与 300+ 字节 CJK 路径（`#9836`）。断言：**命中与否**由 `resolvePath` 归一后按路径分隔符边界判定，且不引入 realpath。 |
| B3 planChecksum canonical | **采纳** | 在 §6.4 写死输入：`{schema, agentDir, sessionsDir, mappings[], items[].{sessionId,sourcePath,targetPath,hashes.{sourceSha256,nonHeaderSha256},status}}`，键按字典序、无空白、**排除** `generatedAt / txid / warnings / advisory / 统计数字`。加 `selftest` 断言：同输入两次 plan 得同 checksum；改一个 hash 必变。**并明确：checksum 只保证 plan 文件未被篡改，不能替代 apply 时逐项重算源 hash/size/mtime**（design §6.7-7 已经是逐项校验，保持）。 |
| B4 163 mismatch 分组汇总 | **强烈采纳**，且给上「可操作」输出 | `scan --by-claimed-cwd`：163 个只落在 **6 个 bucket**、**15 个声称 cwd**，Top2 `/home/<user>/pi-hub`(65)、`/home/<user>`(58) → 直接打印「用 `--from-root /home/<user>/pi-hub --to-root <新路径>` 可一次覆盖 65 条；它们当前位于 `--home-<user>-agent-extras-agent-generic-pi-hub--` 等 6 个桶」。附带提醒：这些是**历史事实**，不代表用户现在就想改归属 → 默认只报告（design §8.3-4 的克制正确）。 |
| B5 README 外部资料诚实性 | **采纳** | README「References」保留 `[直接证据]/[解读]/[推断]` 三级标注 + 一句「外部声明（pi.dev/GitHub 页面抽取）未做二次原子校验」。同时建议 README 只引三条硬证据（`docs/sessions.md:16`、`#11975`「session file is never rewritten」、`#4877` mitsuhiko 的「I do not need to consult any file…」），不要写成「官方拒绝项目本地存储」（`sessionDir` 就是官方口子）。 |

补充一条 B 类建议（审计没提但同量级）：**把 §9 的「没有现成批量方案」替换成 `#11583` 的用户原话**（「I normally have 50-60 sessions per server, and going through those steps for several sessions doesn't sound really practical」），这比「没找到」强得多，且是**对官方手工路径的当面否决**。

---

## 4. C 独立发现、外部审计未提、但值得实现前解决的缺口

### P0（写代码前必须拍板，否则会造成静默语义错误/数据归属错）

**C-P0-1（措辞 bug 级）§5.2 的 parentSession 判定键写反了。** 见 §2.1。改法：按「源路径 → 该条目的 targetPath」查表（含 already-migrated 的 旧→新 映射，保证崩溃重跑仍能改写）。证据：`session-manager.ts:42-50,1081,1703,1876`；`session-selector.ts:196-219`。

**C-P0-2 缺 `child-not-moved-parent-moved` 冲突类。** 父搬/子不搬 ⇒ 子的 `parentSession` 指向已删文件 ⇒ 树里**静默变根**（`session-selector.ts:212-218` else 分支），无报错无痕迹。实盘顶层跨桶 parent 为 0（风险低），但嵌套 47 例 parent→嵌套。默认建议：保留原样 + 在 plan/verify 列「将失去父子显示的会话清单」+ 不阻断；提供 `--rewrite-orphan-children-parent` opt-in。

**C-P0-3 嵌套 header 的 `cwd` 必须按自身查表，不能照抄父的 newCwd。** 实盘 360/3307 不同（如父 `/home/<user>`、子 `/home/<user>/.pi/agent`）；照抄会把子会话的归属写错（在 `--from-root` 场景尤其明显：子其实会被自己的映射命中）。§5.3.2 现在写的是「`cwd`→newCwd」，**必须改**。

**C-P0-4 伴随目录里的 `.jsonl` 不是全都「会话文件」。** 实盘 bucket 下非顶层 `.jsonl` 共 **5659**：`session.jsonl` **3307** + **2352** 个 `*_transcript.jsonl` 等（首行是 `{"version":1,"recordType":"message",…}`，位于 `<…>/run-0/subagent-artifacts/`）。§5.3.2 的「目录内每个 `*.jsonl` 会话文件（`session.jsonl`、forks 文件）同样做 header 改写」必须改成**「仅当首行解析出 `type==='session'` 且 `id` 为 string 才改写；其余 `.jsonl` 原样拷贝、不产生告警」**。另：§5.4 的 `subagent-artifacts` 路径公式只在 bucket 级成立（30 个），run 级 `run-0/subagent-artifacts/` 也有（随伴随目录整体搬，写清即可）。

**C-P0-5 header 发现口径比 pi 严 → 会误 skip 合法文件。** pi 的 header 扫描**跳过空行/坏行再取第一条可解析 entry**（`parseSessionHeaderCandidate`，`session-manager.ts:~677-690`，注释「Blank and malformed lines are skipped to match loadEntriesFromFile()」），发现路径与 `loadEntriesFromFile` 都按此语义。设计稿 §5.2 写「第 1 行是 header，否则 `conflict-unparsable-header`」——比 pi 严格。建议：实现成「取第一条可解析 entry 作为 header」，并**保留其前面的原始字节**（改写时就地替换那一条 entry 行，不动前导行/空行）。同时把 0 字节文件单列 `empty-file`（实盘 2 个）与 3 个「首行是 message/custom_message」分开统计（后者 pi 自己也读不出 header：`entries[0].type!=='session'` → `loadEntriesFromFile` 返回 `[]`，`:666-670`）。

**C-P0-6 journal/WAL 顺序与「写入侧」记录必须写死。** 设计稿 §6.6 列了 journal 事件名，但没写**顺序契约**：每条记录必须 `append + fsync` **先于**它所描述的文件系统变更；`.tmp` 必须与目标同目录（跨 FS rename 会 `EXDEV`）；`state` 目录可能在另一个 FS（`~/.local/state`）→ 需两处各自 fsync；`recover` 的**判决表**要固定（「journal 有 stage 无 commit → 删 tmp；有 commit 无 remove-source → 源还在则删源；…」）。另外缺 `writtenSize/writtenSha256`（见 §2.2），没有它就无法区分「clean / append-only / 被重写」。这与 C-P0-1/2 同属「不写死就会出现静默错误」。

### P1

**C-P1-1 活跃面补充**（详见 §2.3）：`~/.config/pi-hub/boot-sessions.json`（按 cwd + cron 自动拉起 → 会**复活旧 bucket**）、`~/.pi-web/sessiond`（常驻守护）；`/proc/*/fd` 降级为 bonus（pi 不持长 fd，`:1199`）；加 `/proc/<pid>/{cwd,cmdline}` 进程扫描与 `--no-extensions` 会话盲区声明。

**C-P1-2 目标项目自带 `sessionDir` 会打架。** `.pi/settings.json` 的 `sessionDir` 是**唯一在 trust 之前读取**的项目级设置（`docs/configuration.md:3`），相对路径按 cwd 解析（`docs/settings.md:69`）。若迁移后的新 cwd 目录里存在 `sessionDir`，我们把会话搬进**默认 bucket** 是错的（pi 会去项目内目录找）。建议 `plan` 读取 `<newCwd>/.pi/settings.json`（不存在则跳过），命中 → 新冲突类 `target-has-project-sessiondir`（默认阻断 + 提示改成 `--rewrite-custom-session-dir-headers` 或指定 `--sessions-dir`）。

**C-P1-3 两套路径归一化要显式写清**：`cwd`/bucket 编码用**词法** `resolvePath`（`utils/paths.ts:147-151`；`~` 展开与 `file://` 在 `:120-145`），`parentSession` 建树用 **realpath**（`:28-34`）。实现里各用各的，并在 plan 里对「realpath ≠ 词法路径」（cwd 是软链）打 `warn`。

**C-P1-4 `verify` 硬规则清单**（见 §2.4 的 5 条）。其中「无软链中间层」降为 advisory——`listAll()` 已含软链（`:1982`），第二轮引 `#7497` 在本基线**不成立**，「必须落 `sessions/` 直下 + 目录名 == 编码」才是真正的硬约束（`usesDefaultSessionDir` `:1160-1162`）。

**C-P1-5 header 重写保真度**：parse→stringify 会（a）重排整数键、（b）丢 >2^53 数值精度、（c）丢原始空白/转义。设计稿说「JS 对象保持键顺序」——对 `{"type","version","id","timestamp","cwd","parentSession"}` 成立（无整数键），但**扩展字段**不可控。建议：只做**行内字段级替换**（或严格按原键序重建 + 原始数值文本保留），并在 §7.2 加一条 golden：header 里放一个 20 位整数与一个含 `\u` 转义的字符串，断言改写后这两个字段**字节不变**。另：编码后的 header 行若超 `MAX_SESSION_HEADER_SCAN_BYTES`（1 MiB，`:603-605`），pi 会退到全量读（`:1790-1800`）——我们的读写也要有同样的安全上限并在 plan 报告。

**C-P1-6 `--keep-source` 的语义要细分。** 若把源文件**留在原地**：同 id 会在 `/resume` All 里出现两份，且旧 bucket 仍被 `pi -c` 命中（`list()` 不做 cwd 过滤 `:1934`）；若把源改名成非 `.jsonl`：`listSessionsFromDir` 只收 `endsWith(".jsonl")`（`:964,:1990`）→ 立刻隐身，但**伴随目录的 stem 会变**（`fork-context.ts:218-228` 用 `basename(file,'.jsonl')` 派生）→ 子代理恢复会找不到。建议：`--keep-source` 落到 `state/tx/<txid>/sources/…`（保持相对目录结构），不要留在 bucket 里；这样 rollback 与「双份可见」问题一起消失。

**C-P1-7 孤儿伴随目录（202/661）没有策略。** 这些 `<bucket>/<stem>/` 没有配对顶层 `.jsonl`（里面 102 个嵌套 session 的父不存在，且 cwd 常是 `/home/<user>1001` 这类别处路径）。设计稿只写了「顶层会话搬家时伴随目录随父搬」→ 这 202 个会**永远留在旧桶**。建议：默认**不动**并在 plan 报告 `orphan-companion-dir`（附计数与「可 `--move-orphan-companions`」），因为无法从父 header 判归属。

**C-P1-8 外部消费者清单缺 3 项**（都会在迁移后被「部分失效」，属于需要文档/报告而非改写的面）：
- `~/.config/pi-hub/boot-sessions.json` + `boot-list.txt` + `boot-aliases.tsv`：**按 cwd**（不是 sessionId/路径）→ 迁移后旧 cwd 项会失效，且 cron 项会复活旧桶。
- `~/.pi-web/*`（`session-pins.json` / `session-unread.json` 按 session 记）。
- `~/.local/state/pan-sync/*`：镜像 `~/.pi/agent/sessions`（**11,383** 条 session 路径、25,862 总条目），迁移会出现「删旧路径 + 传新路径」的大量重传；同时它也是一份**异地备份**（可作为回滚兜底写进 README）。
建议：`scan`/`verify` 增加只读 `advisory-consumers`：扫这几个已知文件里是否出现映射源 cwd / 计划内 session 路径，仅报告。

### P2

- **C-P2-1 `--from-root` 的磁盘峰值表述**：copy-then-remove 的峰值 = 已有源 + 新建目标 ≈ **2× 迁移集**（4.8 GB 全迁 → 约需 4.8 GB 空闲）。设计稿说「∑(源文件大小)」是对的，但应显式写「峰值 2×」；单个最大文件 29.6 MB，流式 O(1) 内存要求正确。
- **C-P2-2 `old-version-header` / 尾换行在 plan 里给数字**：本机 v<3 为 0，尾换行缺失 4 → 但仍应逐条打 `warn`（「此条一开 pi 就关闭 header 级回滚窗口」）。
- **C-P2-3 `session-integrity` 的 `repairs/`、`conflicts/`（实盘 5 个）未列入盘面清单**；`sessionKey = sha256(realpath).slice(0,32)`（`pi-session-integrity/src/paths.mjs:78-88`）意味着迁移后 owners/claims 的 key 全部失配（旧 key 文件成为永久孤儿，不会自动清理）→ `doctor` 应报告「orphan integrity pointers: N（迁移后可达 227+7）」。
- **C-P2-4 迁移与 `pi` 的 `plan-drift` 竞态**：设计稿已承认无法消除；建议 `apply` 在 commit 前对**所有**目标 bucket 做一次「目录项快照对比」（新增/变化的 `.jsonl` 列表）作为最后一击，成本低。
- **C-P2-5 Windows/大小写**：`getPathComparisonKey` 在 win32 会 `toLowerCase()`（`utils/paths.ts:46-50`）；bucket 名大小写碰撞未覆盖，MVP 声明 Linux/macOS 即可。
- **C-P2-6 `--allow-bucket-collision` 的副作用**：合并桶后 `/resume` Current scope 会把别 cwd 的会话一起列出（`list()` 无 cwd 过滤 `:1934`）——正是 163 mismatch 的成因。建议在冲突文案里直接写这句，让人知道这不是「无害」。

---

## 5. 单列一节：用户追加的替代方案（「展示时加钩子，不改写存储」）评估

**用户的提法**：只做一个一次性工具，让新目录打开时「展示会话」那一步加钩子、主动检索并呈列旧会话路径的内容；**根本不改写会话文件的存储**。

### 5.1 钩子挂在哪 —— 三层事实（都已核到源码）

1. **原生 `/resume` 选择器没有候选注入点。** `showSessionSelector()` 把两个 loader 硬编码为 `SessionManager.list(...)` / `SessionManager.listAll(...)`（`modes/interactive/interactive-mode.ts:5990-6004`），`SessionSelectorComponent` 的 loader 是构造参数（`components/session-selector.ts:782,797`），扩展面没有任何「注册 session 候选源」的 API（`core/extensions/types.ts` 里只有 `registerTool/registerCommand/registerShortcut/registerProvider` 等，事件只有 `session_start / session_before_switch / session_before_fork / …`，`:1656-1678`）。→ **想挂进原生选择器只能 patch core**（不推荐）。第三轮这条判断**正确**。
2. **但「in-pi 的一次性选择器」完全可行，且不需要 patch**：包 index 导出 `SessionManager`（`src/index.ts:307`），扩展可在自己的命令里 `SessionManager.listAll()` 拿到全部会话（含 header `cwd`），用 `ctx.ui.select(...)`（`extensions/types.ts:170-171`）选一个，再 `ctx.switchSession(path)`（`types.ts:2316-2318` → `interactive-mode.ts:2216-2218` → `handleResumeSession`）。切换时若旧 cwd 已不存在，`assertSessionCwdExists` 抛 `MissingSessionCwdError`，交互模式会弹 **Continue / Fork / Cancel**，Continue 走 `switchSession(path, {cwdOverride: fallbackCwd})`（`session-cwd.ts:14-54`；`interactive-mode.ts:6049-6053`）→ 在**新目录跑旧的 header cwd 会话，且「不记忆」**（`docs/sessions.md:26`）。→ **所以第三轮说「没有钩子就只能退化成外部 TUI」是不准确的**：还有「扩展命令 + 原生事件/UI」这条 in-pi 路。但注意这条路要求**先开了 pi 会话**（插件形态），代价是：用户点开旧会话的那一刻，pi 会按自己的规则写它（可能 `appendThinkingLevelChange`，`sdk.ts:442-446`）——和设计稿 §2 要避开的污染是同一类，只是发生在「用户主动打开时」而不是「迁移时」，性质可接受。
3. **「让旧会话可见」这件事，pi 原生已经做了**：选择器按 Tab 切 scope（`session-selector.ts:160` 的 `keyHint("tui.input.tab","scope")`、`:1055-1058 toggleScope`），All scope 就是 `listAll()` 全桶列举 + 显示 `cwd`（`:878 showCwd = scope === "all"`）。所以钩子方案能**新增**的价值只剩「按 mapping 过滤/标注、免去 Tab 和翻页」，**可见性本身不是缺口**。

### 5.2 三个硬限制（第三轮说的成立，我补证据）

- **「可见 ≠ 可继续」**：`Continue` 明确不落盘（`docs/sessions.md:26`：「Pi does not store that choice, so it asks again the next time you open the session」），即**每次打开都会再问一遍**，`pi -c` 也永远不会在旧桶里挑到它（`list(cwd)` 只读当前 bucket，`session-manager.ts:1927-1941`）。**只有 rehome 能一次性把归属固定下来。**
- **第三方消费者不认**：`pi-hub` 用 `--session-id` + 当前 `cwd` 的默认 bucket（`pi-hub-server/src/pi-args.mjs:86-88`）；`~/.pi-web`、`pisesh`、`pi-agent-dashboard`、`pi-desktop` 全部直接扫 `~/.pi/agent/sessions/<slug>/`（第二轮调研 §C4）。钩子只影响 pi 自身一个入口 → 不一致从「磁盘」搬到「UI 之间」。
- **`pi-web`/`pi-hub` 的自动拉起不经过你的钩子**：`boot-sessions.json` 按 cwd 拉起（`every: */30 * * * *`）→ 钩子对它们零影响。

### 5.3 我的取舍结论

- **不是替代关系，是「可见层」与「归属层」的分工**：rehome 解决「归属/持久/跨消费者」，钩子只解决「这一次能不能选中」。
- **如果要做钩子，形态优先选「扩展命令 `/find-old-sessions`（或叫 `/resume-from`）」**，而不是外部 TUI、更不是 patch：
  - 成本：一个 ~200 行的扩展（`SessionManager.listAll()` + `ui.select` + `ctx.switchSession`），**零写盘、零事务、卸载即还原**，完全守 `docs/sessions.md:16`。
  - 前提：扩展要保持可卸载、且**不要在 `session_start` 里做任何写**（否则回到设计稿 §2 的问题）。
  - 边界要在 UI 里写死：「选中后 pi 会在旧 cwd 不存在时问 Continue/Fork；Continue 每次都会再问，归属不变」。
- **如果要「不改写 header、又要持久」的正统路线，真正的第三条路是「离线批量 Fork」**（我和审计都没被要求提，但值得记一笔）：按 `#11975` 的官方语义，为每个旧会话在目标 bucket **新建**一个会话（新 id、`cwd=新 cwd`、`parentSession=旧文件绝对路径`，正文逐字复制）。**源文件一字节不动** → 完全符合上游「session file is never rewritten」，且不丢历史、可回滚（删新文件即可）。代价：新 id（脚本/任务台账按 id 引用的会断）、磁盘翻倍（4.8 GB → 8 GB+）、`/resume` All 里旧新并存。**如果用户对「守上游语义」的权重高于「id 不变 + 省盘」，这条比 hook 更值得作为候选方案**；建议至少写进设计稿 §9 的「被评估并否决的替代方案」（带否决理由）。
- **建议排期**：hook/扩展命令作为可选 Phase 0.5（与 rehome 正交、可先落地、零风险、马上缓解「找不到旧会话」的体感）；rehome 仍是解决归属的正式路径。

---

## 6. D 设计稿修订清单 + MVP 范围 + 验收测试必补项

### 6.1 必须改（写代码前定死；标 ★ 的需用户拍板）

| # | 位置 | 改什么 | 依据 |
|---|---|---|---|
| R1 | §5.2 第 2 行 | 「parentSession 路径属于搬迁集合（**映射后目标路径**）」→ 「`canon(parentSession) ∈ moveMap`（键 = 源路径），值 = 该条目 targetPath；moveMap 含 already-migrated 的 旧→新」 | C-P0-1；`session-manager.ts:42-50,1081,1703,1876` |
| R2 | §6.8 冲突表 | 新增 `child-not-moved-parent-moved`（默认：保留原样 + plan 列清单，不阻断；opt-in `--rewrite-orphan-children-parent`） | C-P0-2；`session-selector.ts:212-218` |
| R3 | §5.3.2 | 嵌套 header `cwd` → **按该文件自身 cwd 查表**，禁止照抄父 newCwd；同时 `parentSession` 按 R1 规则 | C-P0-3；实盘 360/3307 |
| R4 | §5.3.2/§5.4 | 「`*.jsonl` 会话文件」→「**首行（或首个可解析 entry）是合法 session header 才改写**；transcript 等 `.jsonl` 原样拷贝不告警」；补 run 级 `subagent-artifacts/` | C-P0-4；实盘 2352 transcript |
| R5 | §5.2 header 判定 | 「第 1 行」→「**第一条可解析 entry**（与 `parseSessionHeaderCandidate` 同语义），保留前导字节」；0 字节单列 `empty-file` | C-P0-5；`session-manager.ts:~677-690`；实盘 5（2 空文件） |
| R6 | §6.6 | journal 顺序契约（append+fsync 先于变更、同目录 `.tmp`、state 与 sessions 各自 fsync、`recover` 判决表）；**逐文件** header 备份 + 记录 `writtenSize/writtenSha256`；rollback 三态（clean / append-only / refuse） | §2.2、C-P0-6；实盘 4 个无尾换行 + `:673` + `sdk.ts:442-446` |
| R7 | §6.7 / §6.4 | `plan` 输出加 `liveness{checked,coverage,blindSpots,live}`；**新增**信号：pi-hub `boot-sessions.json`（cwd + cron）、`~/.pi-web/sessiond`、`/proc/<pid>/{cwd,cmdline}` 进程扫描；`/proc/*/fd` 降级为 bonus 并写明原因（pi 不持长 fd） | §2.3；`session-manager.ts:1199`；`pi-args.mjs:84-88`；`~/.config/pi-hub/boot-sessions.json` |
| R8 | §6.6/§7.3 `verify` | 加 5 条硬规则（target 必须在 `sessions/` 直下且目录名==编码 / header.cwd==newCwd / basename+id 不变 / 源不留同名 `.jsonl` / 字节长 ≤255）；「无软链中间层」降为 advisory | §2.4；`session-manager.ts:1160-1162,1982,592-596`；`interactive-mode.ts:360-368,5991-6000` |
| R9 | §1 边界 + §9 | 加：① 与项目级 `sessionDir` **正交**（`docs/configuration.md:3`、`docs/settings.md:69`）；② 「偏离上游明文语义」声明（`docs/sessions.md:16` + `#11975` + `#11583` 用户原话）；③ 被评估并否决的替代方案（hook/扩展命令、离线批量 Fork、symlink 兼容层、patch core） | 第二轮/第三轮 |
| R10 | §5.5 面清单 | 补 `~/.config/pi-hub/{boot-sessions.json,boot-list.txt,boot-aliases.tsv}`、`~/.pi-web/*`（含 `sessiond*`）、`~/.local/state/pan-sync/*`（11,383 session 条目，兼作异地备份）；`advisory-consumers` 只报告不改写 | §1 表；实盘 |
| R11 | §6.3 | `--keep-source` 落 `state/tx/<txid>/sources/`（不留在 bucket，也不改名免破 stem）；`--from-root` 磁盘峰值写「2× 迁移集」 | C-P1-6；`session-manager.ts:964,1990`；`fork-context.ts:218-228` |
| R12 | §6.4 | planChecksum 输入字段写死（键排序/排除项/schema 版本）；checksum 不替代逐项漂移校验 | B3 |
| ★R13 | §8.3-3 | 默认组合：`move + --backup header`（设计稿）vs `--keep-source`（更稳但 2× 盘）——**需用户拍板**；我建议 MVP 维持 `move+header` 但**强制** rollback 三态 + README 显眼提示 | §2.2 |
| ★R14 | §8.3-4 / B4 | 163 mismatch 的默认处置（只报告 vs `--claim-mismatched`）：建议**只报告 + `--by-claimed-cwd` 分组**（6 桶/15 cwd 足够人工写 2 条映射） | 实盘 |
| ★R15 | B1 | 命令面收敛到 5 个（doctor 变别名，selftest 藏）——需用户确认 | B1 |
| ★R16 | §5.3 | MVP 是否搬**孤儿伴随目录**（202/661）与嵌套（3307）；我建议：搬「与已搬迁顶层会话配对的伴随目录 + 其内 session.jsonl」，孤儿默认不动 + 报告 | C-P1-7 |

### 6.2 MVP 范围建议（我建议的切法，比设计稿的分期更保守一点）

- **MVP-0（可先落地、零风险、收益最大）**：`scan`（含 `--by-claimed-cwd` / `--doctor`）+ `plan`（含 liveness 面板、mismatch 分组、parentRefs 分类、`planChecksum`）+ `selftest`。**只读**。这一步就能把 163 mismatch / 418 悬空 parent / 202 孤儿目录摆到用户面前。
- **MVP-1（一次真实迁移的最小完整闭环）**：`apply`（单条 + `--from-root` + 映射文件；`move` + `--backup header`；锁 + 三层预检 + journal）+ `verify` + `rollback`（三态）。**必须含 rollback**——没有它 `--backup header` 就是空转。
- **Phase 2**：`--backup copy`/`--keep-source`、`recover`、`--concurrency`、`subagent-artifacts` 精确切分、`--dangling`、`--include-stray`、`/proc` 进程扫描完备化、`target-has-project-sessiondir`。
- **Phase 3（正交、可选）**：扩展命令 `/find-old-sessions`（钩子方案）、离线批量 Fork、Windows。
- 明确不做（保持）：pi 插件形态的「迁移」工具、正文路径重写、taskboard/trust 迁移、自动调用 pi 验证。

### 6.3 验收测试必补项（在 §7.2 矩阵上追加）

1. **parentSession 判定**：`in-move / stays / dangling / outside-root` 四态各 1 例；**跨桶父**（父在另一 bucket 且被同一映射命中）1 例；**already-migrated 重跑**（源已删、目标在）1 例（断言子 header 仍被改写成新路径）；**父搬子不搬** 1 例（断言不静默改写 + 报告）。
2. **前缀边界 golden**（B2）：`/home/<user>` vs `/home/<user>1001` vs `/home/<user>-agent-extras` vs 尾斜杠 vs `..` 归一 vs `/a/b-c` 编码碰撞 vs 300 字节 CJK（ENAMETOOLONG 报错而不是崩溃）。
3. **header 保真度**：header 内含 20 位整数、含 `\u` 转义字符串、含未知字段 → 断言除 `cwd`/`parentSession` 外**逐字节**不变；含前导空行/坏行的文件（模拟 pi 的 skip 语义）→ 断言能改写而不是 skip。
4. **transcript 不被误改**：伴随目录放 `*_transcript.jsonl`（首行 `{"version":1,"recordType":"message"…}`）→ 断言字节不变、无 `unparsable` 告警。
5. **嵌套 cwd 不等于父 cwd**：父 `cwd=/home/u`、子 `cwd=/home/u/.pi/agent`，映射 `--from-root /home/u --to-root /home/v` → 断言子 `cwd` 变 `/home/v/.pi/agent`（不是 `/home/v`）。
6. **回滚三态**：① clean（未开 pi）→ 逐字节还原；② 在目标尾部追加一行后 → 默认拒绝 + 列出文件，`--rollback-policy=append` → 搬回 + 只换 header + 保留追加行；③ 对目标做整文件重写（模拟 v<3 迁移）→ 拒绝。
7. **尾换行/无换行文件**：目标文件场景模拟 pi 的 `appendFileSync("\n")` → 断言 rollback 走 append 分支。
8. **liveness**：用当前存活 pid 造 owner/claim/presence/auto 各一份（含 `sessionFile: null` 的 presence）→ 断言 `plan` 只报告、`apply` exit 5 且零写；造 pi-hub `boot-sessions.json` 命中映射源 cwd → 断言 `plan` 告警；造 `.pi/settings.json`（新 cwd 带 `sessionDir`）→ 断言 `target-has-project-sessiondir`。
9. **verify 硬规则**：把目标放到错目录（如 `sessions/<新编码>/sub/`）、把 header 的 cwd 留成旧值、把源文件留一份同名 `.jsonl` → 断言各自被 verify 抓出；软链中间层 → 只 warn 不 fail。
10. **外部面不变性**：`trust.json`、`session-index.md`、handoff brief、taskboard db、`~/.config/pi-hub/*`、`~/.pi-web/*` → 迁移前后字节不变，仅在 `advisory-consumers` 里出现。
11. **幂等**：apply 两次；中途 kill 后 recover 再 apply；混合已迁移/未迁移。
12. **构造的真实夹具**：从实盘**复制**（只读 cp 到 /tmp）一组已知有问题的会话（4 个无尾换行之一、2 个 0 字节、3 个无 header、共 6 个 bucket 中的 mismatch 样本、`--home-<user>--` 的嵌套样本）→ 断言 scan 计数与只读基线一致、迁移后 `verify` 通过、`rollback` 后树逐字节恢复。

---

## 7. 附：复核方式（可复现；脚本都在 /tmp，只读盘）

```bash
# 我在本次评审实际跑过的只读扫描（均在 /tmp）
node /tmp/scan-hdr.mjs        # 桶/顶层/坏 header/mismatch 计数 + 顶层 parentSession 解析
node /tmp/scan-parent2.mjs    # 嵌套 session.jsonl 的 parentSession 指向分布
node /tmp/scan-nestedcwd.mjs  # 嵌套 cwd 与顶层父 cwd 的一致性（360 差异）
node /tmp/scan-orphan.mjs     # 伴随目录孤儿率（202/661）
node /tmp/scan-tail.mjs       # 尾换行/版本/缺 cwd
node /tmp/scan-mismatch.mjs   # mismatch 按声称 cwd 分组（6 桶/15 cwd）
node /tmp/scan-edge.mjs       # 桶名长度/软链/坏首行
```
（脚本只对 `~/.pi/agent/sessions` 做 `openSync(..., 'r')` + `readSync`，不写任何盘。）

核对过的关键源码锚点（供实现期对照）：
`core/session-manager.ts:41,42-50,337-347,592-604,666-670,673,677-690,759,869-883,964,1081,1104-1106,1160-1162,1199,1703,1788-1806,1876,1908,1927-1941,1948-1990`；
`core/sdk.ts:442-446`；`core/session-cwd.ts:14-54`；
`utils/paths.ts:28-50,63-70,120-151`；
`modes/interactive/components/session-selector.ts:42-44,160,196-219,236-240,782-797,1055-1068`；
`modes/interactive/interactive-mode.ts:360-368,2216-2218,5990-6012,6049-6053`；
`core/extensions/types.ts:170-171,1656-1678,2316-2318`；`src/index.ts:307`；
`pi-plugins/self/pi-session-integrity/src/{paths.mjs:78-88,proc.mjs:58-88,owner.mjs:50-72}`；
`pi-plugins/external/pi-subagents/src/shared/fork-context.ts:195-255`；
`pi-packages/pi-hub/pi-hub-server/src/pi-args.mjs:84-88`、`src/attached-session.mjs:4`；
`packages/coding-agent/docs/{sessions.md:16-30,66,configuration.md:3,settings.md:69}`。
