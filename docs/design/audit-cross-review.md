# Research: plugin-audit-20261224（pi-plugins 只读审计）与 pi-session-rehome 的交叉审阅

> 范围与方法：只读审阅 `pi-plugins/plugin-audit-20261224/` 全部 4 个文件，并对照：
> - `pi-plugins/self`（实际 pi-plugins 子仓；审计称 HEAD `3d1a038`，当前 `self` HEAD `3c0d48e`，`3d1a038` 在其历史中；工作区另有未提交 `registry.tsv`、`tests/contracts/contract-check.mjs`，非本任务改动）；
> - `pi-packages/pi-session-rehome`（HEAD `4f4f383`；工作区有另一 worker 的未提交 `lib/plan.mjs`、`lib/snapshot.mjs`，未触碰）；
> - `/tmp/pi-session-rehome-design-v3.md` 与 `pi-session-rehome/{README.md,docs/design.md,lib/*}`；
> - `pi-upstream` HEAD `3c8a2cc`（只核对 git HEAD 与引用存在性）。
> 全程未写仓库、未提交、未触碰 `~/.pi/agent` 会话/状态；未运行测试（避免与并行 worker 冲突）。本任务为本地文件分析，未做 web 检索。

## Summary

审计目录共 4 个文件，主题是对 `pi-plugins`（审计时自报 HEAD `3d1a038`）的只读架构/边界/门禁审核（P0=0、P1≈13、P2≈25），不涉及 `pi-session-rehome` 本身。与 rehome 的直接交叉集中在「磁盘上其他插件写者的路径与文件语义」（presence/mailbox、session-integrity owners/claims、state/auto、session-spawn），其中暴露了 rehome 当前实现的 2 个真实路径口径风险（`PI_MAILBOX_DIR` 与 `PI_AUTO_AGENT_STATE` 覆盖未处理）以及设计稿 2 处对当前 pi-plugins 基线的过时引用（已删除的 `pi-taskboard/pump.mjs`、已无人调用的 taskboard members）。其余绝大多数是 pi-plugins 内部改造，应仅记录/交回 pi-plugins 侧处理，不应在 rehome 任务里改插件或让 rehome import 插件代码。

## 1. 目录内容清单与一句话主题

| 文件 | 大小 | 一句话主题 |
|---|---|---|
| `plugin-audit-20261224/REPORT.md` | 3850 B | 审计总览：3 个只读 reviewer 对 `pi-plugins`（HEAD `3d1a038`）并行审核，汇总 P0=0/P1=13/P2≈25、架构意见评估、可拆小项、刻意分离项、历史提交账本提醒（reviewer3 BLOCK）与附件索引。 |
| `plugin-audit-20261224/01-底层库与守门层.md` | 16375 B | 10 个底层/守门包（kit、bash-guard、bash-timeout、session-inject、source-gate、session-registry、project-rules、pool-signal、file-write-guard、session-integrity）的导出面盘点、巨型入口/碎片化、跨包重复收口判断、边界违规/隐式全局/异常吞噬清单与拆小建议。 |
| `plugin-audit-20261224/02-编排与功能层.md` | 13927 B | 15 个编排/功能包（pi-auto 家族、mailbox、agent-handoff、peer-agent、taskboard、web-search 等）的意图→入口映射，P1-1～P1-4（等待箱 RMW、taskboard 手拼 next 根、handoff 直写 auto 状态、session_start 编排重复）与 P2 清单、已验证做对的边界。 |
| `plugin-audit-20261224/03-跨包边界与历史改动.md` | 10773 B | 依赖分层还原、仓库门禁不自洽（`contract-check` 邻仓硬 FAIL、`lint-registry` 无 `--strict`、软链历史）、跨家族写入与第二真源、`3d1a038` 混合发布+搬迁+235 文件/约 9713 行删除的账本问题；Merge verdict BLOCK。 |

证据：`ls -la plugin-audit-20261224`（4 个文件，mtime 2026-12-24 08:25）。

## 2. 与 pi-session-rehome 直接重叠/冲突的条目

> 记号：**一致** = 审计观察支持设计/实现；**冲突** = 设计稿或实现与当前基线不符；**需取舍** = 事实成立但 rehome 需决定是否跟随；**无关** = 仅背景。行号均按当前 `pi-plugins/self` HEAD `3c0d48e` 复核（部分文件在审计后已有提交漂移，见 §5）。

### A. **需取舍（实现口径偏差）** — mailbox 根解析：`PI_MAILBOX_DIR` 覆盖 / 默认不跟 `PI_CODING_AGENT_DIR`
- 审计原文：`01-底层库与守门层.md` §3 Finding P1「跨包状态目录写入」；`02-编排与功能层.md` P2-8/§3；`03-跨包边界与历史改动.md` §2、§5-3。
- 审计主张：`pi-session-registry` 是 presence 唯一写者，`registryRoot` 唯一定义在 `pi-session-registry/src/registry.mjs:42`；`pi-mailbox/src/paths.mjs` 只是薄包装（审计时描述为「四个分支全部 `return registryRoot(env)`」，当前 HEAD 已简化为 `return registryRoot(env)`，见 `self/pi-mailbox/src/paths.mjs:29-38`）。`pi-session-registry/extensions/pi-session-registry.ts:75-76` 还往 `<mailboxRoot>/logs/*.log` 写日志，并读 `<cwd>/.pi/mailbox-target`（`registry.mjs:324,348-355`）。
- 当前源码证据：`registry.mjs:3-7,37-46` 明确「根解析 `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`；默认**不跟** `PI_CODING_AGENT_DIR`」（`3c0d48e` 还删除了旧别名 `PI_AUTO_MAILBOX_DIR`/`PI_WECHAT_MAILBOX`）。
- 与 rehome 关系：**需取舍**。设计稿 §5.5（`/tmp/pi-session-rehome-design-v3.md:351-352`）默认写的是 `~/.pi/agent/mailbox/...`；但当前实现 `lib/preflight.mjs:200-204` 用 `join(agentDir, "mailbox", "presence")`。默认 `agentDir=~/.pi/agent` 时一致；一旦用户用 `--agent-dir` 或 `PI_CODING_AGENT_DIR` 指向别处，rehome 会错读 `<custom-agent-dir>/mailbox`，而真实 registry 仍落在 `~/.pi/agent/mailbox`（除非 `PI_MAILBOX_DIR`）。同时 rehome 也未识别 `PI_MAILBOX_DIR`。`lib/preflight.mjs:203-221` 的 presence 扫描可能静默漏掉活会话（误判安全）。日志落点本身不影响 rehome（rehome 不读 `mailbox/logs`；设计 §5.5 仅将其列为不重写目录，与审计一致）。
- 另外 `.pi/mailbox-target` 是项目目录下的标签文件，不属于 sessions bucket；rehome 不搬项目目录，**无关**（可在文档说明不迁移）。

### B. **一致（背景/风险证据）** — `FRESH_TAIL_MS` 装载期读 env 且无校验，可使修复逻辑截活尾行
- 审计原文：`01-底层库与守门层.md` §3 Finding P1「未校验 env + 模块装载期固化」（`paths.mjs:23-25`）。
- 复核：当前仍为 `export const FRESH_TAIL_MS = Number(process.env.PI_SESSION_INTEGRITY_FRESH_MS ?? ... ?? 5000)`（`self/pi-session-integrity/src/paths.mjs:4,23-25`）；`inspect.mjs:90` 用 `Date.now()-mtimeMs < FRESH_TAIL_MS`；`guard-scan.mjs:143-151` 对 `tailPartial && !tailFresh` 调 `repairTail`；`salvage.mjs:181-183` 用 `ageMs < minAgeMs`。非法值→`NaN` 时两处比较均 `false`，`repairTail` 会真正截断可能由活进程正在写的半行。审计该技术判断**成立**。
- 与 rehome 关系：**一致（非直接依赖）**。rehome 不调用 integrity salvage，但这是设计稿 §2「开着 pi/插件会改会话文件」的额外实例，也说明 apply 前应停 pi/避免并行 repair；rehome 自己的 `--fresh-window` 不应复制「模块加载期 Number(env) 无校验」模式（[I] 提示，可作为实现守则/文档注记）。

### C. **需取舍（同源路径覆盖缺陷）** — `state/auto` 根存在 `PI_AUTO_AGENT_STATE` 覆盖
- 审计原文：`02-编排与功能层.md` P1-2「`pi-taskboard/src/paths.mjs:20-24`：手拼 `state/auto/next`，不认 `PI_AUTO_AGENT_STATE`」；`REPORT.md` 优先 P1-2。
- 当前源码：`self/pi-taskboard/src/paths.mjs:20-24` 仍 `join(agentDir(env), "state", "auto", "next")`；真实源 `pi-auto-core/src/paths.mjs:41-46,57-64` 为 `PI_AUTO_AGENT_STATE || <agentDir>/state/auto`。`self/pi-auto-unified/pi-auto-core/README.md` 与 `pi-auto-timer/README.md` 等也把 `PI_AUTO_AGENT_STATE` 列为支持项。
- 与 rehome 关系：**需取舍**。rehome `lib/preflight.mjs:225-244` 同样写死 `join(agentDir, "state", "auto")`，未读 `PI_AUTO_AGENT_STATE`；环境设了覆盖时，`state/auto` 下的 `session-<pid>.json` 等活写者信号会漏扫（与 taskboard 是同一个第二真源问题）。设计稿 §5.5（`:353`）也只列默认 `~/.pi/agent/state/auto`，env 对齐只写了 `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`（`:173`）。
- 附带（[I] 从源码读出）：rehome `preflight.mjs:227-231` 只扫 `state/auto` 顶层 `.json`；按 `pi-auto-core/src/waiting.mjs:5-6,30-36`、`pi-auto-timer/src/store.ts:57-65`、`pi-auto-bg/src/store.ts:82-87`，`timer/bg/waiting` 在子目录（`timers/<pid>.json`、`bg/<pid>.json`、`waiting/<pid>.json`），设计稿 §5.5：353 还写「bg entry 带 `cwd,sessionId`」；当前实现未扫子目录，是否要扫/只在文档列为盲区需取舍。

### D. **需取舍/文档补全** — `state/auto` 实际内容比设计稿清单多（audit.log、boot-consumed、boot-done、next 键按 cwd 哈希）
- 审计原文：`03-跨包边界与历史改动.md` P1「跨家族状态写入」（`pi-bash-timeout/extensions/pi-bash-timeout.ts:29` 调 `pi-auto-core` 的 `audit()` 落 `<agentDir>/state/auto/audit.log`，对应 `pi-auto-core/src/paths.mjs:91-101`）；`02-编排与功能层.md` P2-7（`switch.ts:65-75`→`boot-done.ts` 自建 `<autoRoot>/boot-done/`）。
- 复核：`pi-auto-core/src/paths.mjs:66-70` 另有 `boot-consumed/`；`pi-auto/src/units/session/boot-done.ts` 测试证明 `state/auto/boot-done/`（`boot-done-broadcast.test.mjs:144`）。
- 与 rehome 关系：**需取舍（advisory 清单完整性）**。设计稿 §5.5：353 的 `state/auto/{session-<pid>.json,bg/*,waiting,next,takeover,timers}` 漏列 `audit.log`、`boot-consumed/`、`boot-done/`；rehome 只有读顶层 `.json` 的预检，`audit.log` 会自然忽略，但文档/`doctor` 清单口径不完整。另 `next` marker 文件名是 `sha256(cwd).slice(0,8).json`（`pi-auto-core/src/paths.mjs:52-63`），cwd 搬迁后旧 marker 永久不会被新 cwd 命中（设计稿已说「不重写」，但未提示 orphan 语义/[I] 可由审计 P1-2 的 marker 路径键推出；`contract-check.mjs:1492,1503` 还表明消费方含仓外 `handoff-watch`，未列入设计 R10 外部消费者清单）。

### E. **一致（支撑设计动机）** — `session_start` 各扩展重复做 adopt/prune/reconcile 且加载顺序无保证
- 审计原文：`02-编排与功能层.md` P1-4（`pi-auto.ts:224-269` 与 timer/bg 扩展各自 adopt/prune/reconcile；`REPORT.md` P1-4）。
- 当前状态：审计后 `d137abe` 新增 `pi-auto-core/src/session-start.mjs` 纯函数（policy/planAdopt/audit 载荷共享），但文件头 `:8-9` 明确「port 调用与顺序仍由扩展自己决定」，各扩展 `session_start` 仍各自调用（如 `pi-auto-timer.ts:39-52`、`pi-auto.ts:228-270`）。即 P1-4 仅部分收敛，顺序竞争问题仍在。
- 与 rehome 关系：**一致**。支持设计稿 §2（`:125-126`：`session_start`/心跳会写 presence/owner/claim、写 logs）与「不要在迁移窗口开 pi」的结论；不改变 rehome 代码。

### F. **需取舍（实现注意）** — session-integrity 磁盘布局细节：`<key>.lock/`、`lock-steals.log`、claim 文件名与角色
- 审计原文：`01-底层库与守门层.md` §2「锁」（`pi-session-integrity/src/owner.mjs:71-166`，mkdir 临界区 + 死锁强夺）；§1 P2「命名/职责漂移」（`paths.mjs:116 claimInstance`）。
- 当前源码：`paths.mjs:87-88` `sessionKey = sha256Hex(canonicalSessionPath(file)).slice(0,32)`（`canonicalSessionPath` 为 realpathSync 回退 resolve，`:79-85`）；`owner.mjs:43-44,70-72,113` 在 `owners/` 下还有 `<key>.lock/` 目录与 `lock-steals.log`；`paths.mjs:96` claim 文件名为 `<key>-<pid>[-instance].json`，`claim.mjs:25-43` 字段含 `pid,startTime,sessionFile,cwd,mode`，`claim.mjs:1-8` 注明写者只有 `session`/`follower-writing`，`viewer`/`follower` 不算写者；`owner.mjs` 的 `mode` 可为 `owner`/`viewer`。
- 与 rehome 关系：**需取舍**。设计稿 §5.5：350 的 `owners/<sha256(realpath).slice(0,32)>.owner.json` 与 `sessionKey` 一致；当前 `preflight.mjs:167-190` 用 `entry.isFile() && endsWith(".json")`，会跳过 `.lock/` 与 `lock-steals.log`（行为正确），selftest 夹具用简化名 `alive.owner.json` / `alive.claim.json`（`lib/selftest-fixtures.mjs:248-258`），未覆盖真实命名/锁目录/非写者角色。另 preflight 对活着的 `viewer`/`follower` 也按 `active-owner-or-claim` 阻断（`preflight.mjs:167-198`）——比源码风险角色更保守；需在设计/README 说明这是有意保守（避免只读打开者随后写入），或区分提示级别。

### G. **一致（背景）** — handoff 失败回落直接改 `session-<pid>.json`
- 审计原文：`02-编排与功能层.md` P1-3（`pi-agent-handoff/src/provider-submit.ts:42-55` 回落 `clearKeepAliveState` 写回 pi-auto 状态，违反 `pi-auto-core/src/state.mjs:3` 唯一写口）。
- 当前源码：`provider-submit.ts:9,43-55` 仍 `getAutoControl()` 失败/返回 false 后 `clearKeepAliveState(...)`。
- 与 rehome 关系：**一致（背景）**。说明 `state/auto/session-<pid>.json` 确实是多进程可写活状态，支持 rehome 预检把它当活跃信号；rehome 无需改。

### H. **一致（背景）** — presence 唯一写者、`sessionFile:null` 等
- 审计原文：`02-编排与功能层.md` §3「presence 有唯一写者：`pi-session-registry/extensions/pi-session-registry.ts:192`（审计时行号），`pi-mailbox/src/presence.mjs:11` 只重组导出读面」；`01-底层库与守门层.md` §0/§1 P2。
- 当前源码：registry 扩展 `writePresence()` 仍写 `sessionFile: ctx.sessionManager.getSessionFile() ?? null`、`sessionId`、`cwd`、`heartbeatAt`、`token`、`procStart`、`mode` 等（`extensions/pi-session-registry.ts:152-190`），15s 心跳（`DEFAULT_HEARTBEAT_MS=15000`，`registry.mjs:23`）。
- 与 rehome 关系：**一致**。设计稿 §5.5：351 的字段表（虽省略 `contractVersion/boot/busy/labels` 等）与 `sessionFile:null` 语义符合源码；rehome `preflight.mjs:203-221` 对 `sessionFile:null` 靠 `sessionId/cwd` 命中，符合设计。

### I. **冲突（设计稿引用过时）** — `session-spawn` 生产者已换、`pi-taskboard/pump.mjs` 已不存在；taskboard `members` 是死能力
- 审计原文：`03-跨包边界与历史改动.md` §3 Finding P0「`3d1a038` ... pi-taskboard boot/pump/wake-offline/systemd 整套删除（`src/boot/*`、`pump.mjs` 600 行...）」与 Finding P2「3d1a038 移除再导出后留下零引用死代码：`pi-taskboard/src/core/members.mjs:113 addTaskMember`、`:173 removeTaskMember`、`:208 listTaskMembers` 全仓无调用方」；`02-编排与功能层.md` P2-3。
- 复核：`self` 下已无 `pump.mjs`（`find self -name 'pump*'` 为空）；`registry.tsv`（uncommitted）描述 taskboard「无 systemd timer/无 pump/boot/无跨项目成员槽」；`pi-peer-agent/src/state.mjs:4,52-66` 明确 `<agentDir>/state/session-spawn/**` 唯一写者就是 pi-peer-agent，ledger 在 `spawns/<sessionId>.json`；`pi-taskboard/src/core/members.mjs:113/173/208` 函数存在但全仓无调用方（grep 无调用），`db.mjs:94-129` 仍保留 `task_members` 表结构。
- 与 rehome 关系：**冲突（仅设计稿/文档引用，不影响实现）**。`/tmp/pi-session-rehome-design-v3.md:354` 仍写「`pi-taskboard/pump.mjs` 用 sessionId 判重」——当前基线已无该文件，消费方应改写为 `pi-peer-agent/src/state.mjs`；`:357` 写「tasks/members 有 cwd」——表结构仍在但 members 功能已死/无调用，报告 taskboard cwd 时应以 `tasks` 为主并注明 `task_members` 为历史遗留（[I] 建议）。rehome 实现不依赖这两处（`grep pump/session-spawn README docs lib test` 无命中），只需修正设计/说明文档。

### J. **一致（背景）** — 模块级单例/模块加载期 env、测试直取邻包源码、配置双实现等
- 审计原文：`01-底层库与守门层.md` P2「模块级可变单例」「模块装载期读 env」；`02-编排与功能层.md` P2-1「4 扩展各建 waker 争抢 globalThis 单槽」；`03-跨包边界与历史改动.md` §2。
- 与 rehome 关系：**一致（背景）**。进一步佐证「插件方案会带来宿主/全局副作用」，支持设计稿 §1/§2 选独立离线 CLI、不加载扩展；rehome 不受影响。

### K. **无关/边界说明** — 审计的「单一 owner/收口」建议只适用于 pi-plugins 内部
- 审计多处建议委托（如 taskboard 委托 `pi-auto-core#nextMarkerRoot`、registry 日志改落 `state/session-registry/`、`pi-auto-lease` 纳入 `pi-hub-client`、`pi-auto-core` 上收顶层等）。
- 与 rehome 关系：对 rehome **无关/应拒绝照搬**。设计稿 §7.1（`:829-836`）明确 rehome 不 import 任何 pi 包/扩展内部模块、零 runtime 依赖；rehome 只能「照语义重实现」并 golden 对拍，不能通过依赖 `pi-auto-core`/`pi-session-registry/lib` 消除第二真源。

## 3. 对其他 pi-plugins 工作的发现（简列，不影响 rehome）

- P1 类（审计自报，当前多数仍未修）：等待箱 by-session 多进程 RMW 无锁（`pi-auto-core/src/waiting.mjs:250-262,356-376`；grep 无 lock/flock，仍成立）；taskboard 手拼 next 根（`pi-taskboard/src/paths.mjs:21-24` + `core/state.mjs:472-494`，仍成立）；handoff 回落直写 auto 状态（`pi-agent-handoff/src/provider-submit.ts:43-55`，仍成立）；`pi-session-integrity` `FRESH_TAIL_MS`（`paths.mjs:23-25`，仍成立）；registry 日志写 `<mailboxRoot>/logs`（`extensions/pi-session-registry.ts:74-76`，仍成立）；session_start 编排重复（`d137abe` 抽了纯函数但进程/调用顺序仍在扩展，部分收敛）；门禁不自洽（`tools/verify.sh:4` 写 6 腿实际 7 腿且 `:71` `lint-registry.mjs` 无 `--strict`；`scripts/lint-registry.mjs:8-16,33-36` 默认 WARN exit 0；`tests/contracts/contract-check.mjs:88-95,501-535` 仍按外部目录找 wechat-gateway-cli，缺失则 `bad`）。
- P2/结构类：`pi-bash-timeout` 与 `pi-file-write-guard` 两套配置缓存（`src/config.ts` 各自 `ConfigCache/configFingerprint`）；`pi-auto-lease/src/lease.ts:63-82` 第 4 份 hub 端点解析；timer/bg store 自算路径（`pi-auto-timer/src/store.ts:57-61`、`pi-auto-bg/src/store.ts:82-87`）；巨型函数（`createBgUnit` 379、`createTimerUnit` 333、`onToolCall` 175 等）；模块级单例（`write-guard.ts:54-67`、`project-rules.ts:42`、registry `state/lastLabelsSignature`）；碎片/命名漂移（`describeValue` 两份、`isRecord` 多份、`fmtBytes` 两份、`normalizeGuardInstance` 等）；死代码（taskboard members 三函数、`parseDurationMs` 零消费）；测试绕过包出口；提交账本问题（`3d1a038` 混合发布+搬迁+能力/测试删除，`REPORT.md` 历史提醒）。
- 审计后漂移：`self` 在 `3d1a038` 之后已有 `08272d0`（P0 精简：退役 reload-queue、删 pi-auto idle/nudge 调整、清部分 taskboard 死代码、registry 漂移）、`79fae4a`（C16 清理）、`d137abe`（P1/P2 漂移收敛，含 `pi-auto-core/src/session-start.mjs`）、`3c0d48e`（删除旧信箱 env 别名、`pi-mailbox/src/paths.mjs` 简化）；其中不少审计条目仍是开放项，应由 pi-plugins 侧独立批次处理。

## 4. 选择性纳入建议

### 4.1 必须纳入本次 rehome 任务
1. **修正 mailbox/presence 根解析（或显式列为盲区）**
   - 理由：审计/源码确认唯一 owner `registryRoot` 规则为 `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`，默认**不跟** `PI_CODING_AGENT_DIR`（`self/pi-session-registry/src/registry.mjs:37-46`）；当前 `lib/preflight.mjs:200-204` 用 `join(agentDir,"mailbox","presence")`，在 `--agent-dir`/`PI_CODING_AGENT_DIR` 场景会漏检活 presence。
   - 落地：`lib/paths.mjs` 新增 `resolveMailboxDir({env,homeDir})`（`PI_MAILBOX_DIR` 优先，否则 `join(home, ".pi","agent","mailbox")`）；`lib/preflight.mjs` presence 段改调用；`lib/doctor.mjs` 输出 mailbox 根与 source；`lib/selftest-fixtures.mjs`、`test/plan.test.mjs`/`test/cli.test.mjs` 增 `PI_MAILBOX_DIR` 与自定义 `--agent-dir` 对照用例；README「Read-only honesty boundary」补路径口径。
2. **识别 `PI_AUTO_AGENT_STATE`（并对齐 `state/auto` 子目录口径）**
   - 理由：审计 02-P1-2 的核心事实（`pi-auto-core/src/paths.mjs:41-46` 支持 override）同样命中 rehome `lib/preflight.mjs:225-244`；漏读会让活写者信号缺失。
   - 落地：`lib/preflight.mjs` auto 根改为 `PI_AUTO_AGENT_STATE` 优先，否则 `<agentDir>/state/auto`；`lib/doctor.mjs` paths 增 source；selftest 增加环境覆盖夹具。子目录（`timers/`、`bg/`、`waiting/`）至少明确选择「扫」或「在 blindSpots/README 声明不扫」（设计稿 §5.5：353 声称 bg entry 带 `cwd,sessionId`，[I] 建议至少扫 `timers/*.json`/`bg/*.json` 顶层项或补文档）。
3. **修正设计/文档中过时的 pi-plugins 事实引用**
   - 理由：`/tmp/pi-session-rehome-design-v3.md:354` 引用已删除的 `pi-taskboard/pump.mjs`；`:357` 的 taskboard members 已是无调用死代码；`:353` 的 `state/auto` 清单缺 `audit.log`、`boot-consumed/`、`boot-done/`。
   - 落地：`docs/design.md`（advisory 清单/基线说明）与 README 的路径/边界段落；把 session-spawn 唯一写者/消费方改为 `pi-peer-agent/src/state.mjs:4,52-66`；补 `state/auto` 完整清单与 `next` marker 按 `sha256(cwd)` 键的搬迁后 orphan 提示（不重写，仅 advisory）。若允许编辑设计稿，再同步 `/tmp/pi-session-rehome-design-v3.md`（本次只读，不代改）。
4. **按真实磁盘布局补 selftest/preflight 夹具与防御**
   - 理由：审计/源码暴露真实产物有 `owners/<key>.lock/`、`owners/lock-steals.log`（`owner.mjs:70-72,113`）、claim 名 `<key>-<pid>[-instance].json`（`paths.mjs:96`）、`mode: viewer|owner` 与 claim 非写者角色（`claim.mjs:1-8`）；当前夹具用 `alive.owner.json` 简化名，未覆盖这些边界。
   - 落地：`lib/selftest-fixtures.mjs`（增加 `.lock/` 目录、`lock-steals.log`、真实 claim 文件名、viewer/follower 角色 fixture）与 `test/plan.test.mjs`/`test/apply.test.mjs` 相应断言；在 README/设计记录「对 viewer/follower 一律保守阻断」的取舍，避免未来被误改。

### 4.2 仅记录 / 延后
- `pi-plugins` 内部 P1/P2 修复（waiting 锁、registry 日志归属、handoff 直写、session_start 单 owner、`FRESH_TAIL_MS`、门禁 `--strict`/SKIP、配置缓存/端点/路径收口、巨型函数拆分、模块单例等）：属于 `pi-plugins` 仓库，且 `self` 已有并行提交（`08272d0` 等）在进行；rehome 任务不应改插件，仅在 README/design「外部风险」里记录会改会话文件的来源（FRESH_TAIL_MS salvage、session_start 写 pointer、handoff 写 auto 状态），支撑「迁移时停 pi」。
- `3d1a038` 历史提交拆分/账本说明（审计 03 BLOCK）：记录为上游 pi-plugins 历史问题，不是 rehome 阻塞项。
- `state/auto/next` marker orphan 报告功能（如新增 `doctor` advisory）：可作为后续小改进，MVP 只记录设计注记即可。
- 「checks viewer/follower 是否只报告不阻断」的产品口径：延后到用户决定；当前保守阻断可保留。

### 4.3 应拒绝
- **拒绝让 rehome import/依赖 `pi-auto-core`、`pi-session-registry/lib`、`pi-plugin-kit` 等插件库**（审计多处「委托 core/registry 单一实现」建议只适用于 pi-plugins 内部）。理由：设计稿 §7.1（`:829-836`）要求零 pi/插件运行时依赖、离线照语义重实现；引入依赖会破坏该边界与独立发布。
- **拒绝在 rehome 任务中改造 pi-plugins 源码/提交**（包括审计 P1/P2、`pi-auto-core` 顶层上收、registry 日志改路径、taskboard next 路径修）：跨仓范围，且并行会话正在改 `self`；本任务只读。
- **拒绝把审计 03 的 `3d1a038` 历史 BLOCK 当作 rehome 的阻塞/验收条件**：理由不同（历史可追溯性 vs 离线迁移正确性）。
- **拒绝把 rehome 做成插件或依赖会话运行时**：审计的插件侧副作用清单（presence/owner/claim/session_start/单例）反而强化设计稿「独立离线 CLI」决策，不应反向妥协。

## 5. 事实性错误 / 与当前基线不符之处（只读核对）

### 5.1 审计文本自身的漂移/不准确
1. **HEAD 基线已落后**：审计称 `~/pi-plugins` HEAD `3d1a038`；当前 `pi-plugins/self` HEAD 是 `3c0d48e`，`3d1a038` 在历史中，其后有 `08272d0`、`79fae4a`、`d137abe`、`3c0d48e` 四个提交（另有两个未提交文件 `registry.tsv`、`tests/contracts/contract-check.mjs`）。所以审计部分描述已过时：
   - `01/02/03` 称 `pi-mailbox/src/paths.mjs` 有「四个 deprecated 分支全部 `return registryRoot(env)`」——当前 `self/pi-mailbox/src/paths.mjs:29-38` 已简化为单个 `return registryRoot(env)`，且 `3c0d48e` 已删除旧环境变量别名。
   - `02-P1-4` 称 `session_start` 编排只在扩展内联重复——`d137abe` 已抽出 `pi-auto-core/src/session-start.mjs` 纯函数，但审计指出的「各扩展仍各自 adopt/prune/reconcile、顺序无保证」仍成立（`session-start.mjs:8-9` 自述）。
   - `03-P2` 称 taskboard members 死代码——当前仍无调用方，事实成立；但 `08272d0` 又清理了部分 taskboard 死代码，行号/文件规模可能继续变化。
2. **行号与门禁描述的小漂移**：审计 03 称 `tools/verify.sh:62` 跑 `lint-registry.mjs`；当前在 `:71`（legs 数量/顺序调整过）。其结论「无 `--strict`，永不失败」仍成立（`scripts/lint-registry.mjs:8-16,33-36`），且「头注 6 腿实为 7 腿」仍成立（`tools/verify.sh:4` 与 run 列表）。
3. **`verify.sh` 头注还有第二处漂移（审计未提）**：`tools/verify.sh:4` 写「默认 6 腿」，实际 7 个 `run`（含 registry-lint）；同时 leg 标签写「contract（跨仓契约 C1-C32）」（`verify.sh` 约 60 行），而 `tests/contracts/contract-check.mjs:8` 已写 C1–C34（审计引用的 C 编号与当前一致；`checks` 表 `:1938-1941` 确实只有 C29、C32、C33、C34，没有 C30/C31）。
4. **审计对 pi-plugins 内部事实的技术判断（抽查）均成立**：
   - `FRESH_TAIL_MS` 的 NaN 推导链成立（`paths.mjs:23-25` → `inspect.mjs:90` → `guard-scan.mjs:143-151` → `salvage.mjs:181-183`）。
   - `waiting.mjs` 无锁成立（grep 无 lock/flock）。
   - `provider-submit.ts:43-55` 回落写状态成立（当前行 43-55）。
   - `pi-taskboard/src/paths.mjs:21-24` 不认 `PI_AUTO_AGENT_STATE` 成立。
   - `pi-plugin-kit/index.mjs` 头注 43 个显式导出、无 `export *` 与审计相符（核心文件 `index.mjs:14-43`）。
   - 审计称软链问题已在 `3d1a038` 修复：当前 `git ls-files -s | awk '$1==="120000"'` 为空，成立。

### 5.2 与 rehome 设计稿/实现对照发现的不符（本次最值得处理的）
1. `/tmp/pi-session-rehome-design-v3.md:354` 的 `pi-taskboard/pump.mjs` 引用：**事实性过时**（当前无此文件；审计 03 已指出其在 `3d1a038` 被删；现写者是 `pi-peer-agent/src/state.mjs:4,52-66`）。
2. `/tmp/pi-session-rehome-design-v3.md:357` 的「tasks/members 有 cwd」：schema `db.mjs:94-129` 仍有 `task_members(cwd, state)`，但 members 写入/读取函数全仓无调用（audit 03-P2 与当前 grep 均如此）；**需注明 members 为历史遗留，不是活跃 cwd 来源**（[I] 解释）。
3. 设计稿 §5.5：353 的 `state/auto` 清单漏 `audit.log`（`pi-auto-core/src/paths.mjs:94`）、`boot-consumed/`（`:66-70`）、`boot-done/`（`pi-auto/src/units/session/boot-done.ts`，测试 `boot-done-broadcast.test.mjs:144`）；不影响 rehome「不重写」结论，但影响文档/doctor 完整性与「只读边界」说明。
4. rehome 实现 `lib/preflight.mjs:200-204` 使用 `join(agentDir,"mailbox","presence")`，与当前 registry 的 `PI_MAILBOX_DIR > ~/.pi/agent/mailbox`（且默认不跟 `PI_CODING_AGENT_DIR`）不符；**仅在自定义 agent-dir 时暴露**，默认路径下一致。
5. rehome 实现 `lib/preflight.mjs:225-244` 未处理 `PI_AUTO_AGENT_STATE`，且只扫 `state/auto` 顶层 `.json`；与 `pi-auto-core/src/paths.mjs:41-46` 及设计稿 §5.5：353（bg entry 带 cwd/sessionId）存在口径缺口（[I] 从源码与实现对照推出）。
6. rehome 对 `owners/claims` 的 `viewer`/`follower` 角色一律阻断（`preflight.mjs:167-198`），与 `pi-session-integrity/src/claim.mjs:1-8`「viewer/follower 不算写者」的源码风险口径不同；属有意保守，但应写入文档避免被当 bug（[I] 取舍建议）。
7. pi-upstream 基线：本机 `pi-upstream` HEAD = `3c8a2ccd5e7029d61438a8c37a3ada6e6201982d`，`packages/coding-agent/src/core/session-manager.ts` 存在；设计稿的 `pi-upstream@3c8a2cc` 声明与本地一致。未发现审计与 pi-upstream 的直接引用冲突（审计只审 pi-plugins，不引用 pi-upstream 行号）。

## Contradictions（记录不静默消解）

- 审计称 `pi-plugins` HEAD `3d1a038` vs 本地 `self` 实际 HEAD `3c0d48e`（且 audit 描述的 `pi-mailbox/src/paths.mjs` 旧四分支版本已不在当前树）——按「审计是 3d1a038 快照、当前已前移」处理，不视为审计结论错误，但所有行号/状态需以当前树复核（本报告已逐条重新核对）。
- 审计 02-P2-8 称 `pi-auto-core` 建议上收顶层，与当前 `registry.tsv`/`contract-check.mjs` 的 `pi-auto-unified/` 布局声明（`MOVED_PACKAGE_PREFIX`）相反——属审计建议未采纳/未决，不是事实错误。
- rehome 设计稿 §5.5 的 `state/auto` 清单 vs 实现/源码实际目录（audit.log、boot-consumed、boot-done、子目录 timers/bg/waiting）——记录为文档/实现待对齐项。

## Missing evidence / 未验证
- 未运行任何测试/门禁（`npm test`、`npm run typecheck`、`bash tools/verify.sh`、rehome `scripts/gate.sh`）——按只读且避免干扰并行 worker 的要求；审计本身也声明未跑。
- `pi-plugins/self` 的未提交改动（`registry.tsv`、`tests/contracts/contract-check.mjs`，看起来是 `pi-hub-suite`→`pi-hub` 路径更新）未纳入审计基线；不排除工作区继续变化。
- 实盘 `~/.pi/agent` 的 counts/字段（设计稿 §4 的 163 mismatch、377 spawns、227 owners 等）未复核（任务禁止触碰状态目录）。
- `boot-done.ts` 与 `pi-web/sessiond`/`pan-sync` 的字段细节未逐一核对（非本次重home 交叉重点）。

## Sources（本报告主要证据）
- 审计文件：`plugin-audit-20261224/{REPORT.md,01-底层库与守门层.md,02-编排与功能层.md,03-跨包边界与历史改动.md}`
- 设计稿：`/tmp/pi-session-rehome-design-v3.md:4,17,34-35,45,125-126,173,215-220,350-357,564,574,829-836` 等
- rehome 实现：`pi-packages/pi-session-rehome/{README.md,docs/design.md,lib/preflight.mjs,lib/paths.mjs,lib/doctor.mjs,lib/selftest-fixtures.mjs}`
- pi-plugins/self 源码（当前 HEAD `3c0d48e`）：
  - `pi-session-registry/src/registry.mjs:3-7,23,37-46,300-317,324,348-355`
  - `pi-session-registry/extensions/pi-session-registry.ts:74-76,152-190`
  - `pi-session-integrity/src/paths.mjs:4,23-25,79-96`
  - `pi-session-integrity/src/{inspect.mjs:90,guard-scan.mjs:143-151,salvage.mjs:175-183,owner.mjs:43-44,65-72,113,claim.mjs:1-43,proc.mjs:1-60}`
  - `pi-auto-unified/pi-auto-core/src/paths.mjs:41-101`、`pi-auto-core/src/session-start.mjs:1-100`、`pi-auto-core/src/waiting.mjs:5-36,245-262`
  - `pi-auto-unified/pi-auto/extensions/pi-auto.ts:225-270`、`pi-auto-timer/extensions/pi-auto-timer.ts:25-55`、`pi-auto-timer/src/store.ts:57-65`、`pi-auto-bg/src/store.ts:82-87`
  - `pi-taskboard/src/paths.mjs:21-24`、`pi-taskboard/src/core/state.mjs:472-494`、`pi-taskboard/src/db.mjs:94-129`、`pi-taskboard/src/core/members.mjs:113,173,208`
  - `pi-agent-handoff/src/provider-submit.ts:9,43-55`
  - `pi-peer-agent/src/state.mjs:1-95`、`pi-mailbox/src/paths.mjs:29-38`
  - `tools/verify.sh:4,71`、`scripts/lint-registry.mjs:8-36`、`tests/contracts/contract-check.mjs:8,88-95,1492-1503,1938-1941`
- 基线：`pi-upstream` HEAD `3c8a2cc`；`pi-session-rehome` git HEAD `4f4f383`，工作区未提交 `lib/plan.mjs`/`lib/snapshot.mjs`（只读观察，未改）。

## Next steps
1. 由 rehome 实现方决定并落地 §4.1-1/2 的路径口径（`PI_MAILBOX_DIR` / `PI_AUTO_AGENT_STATE`），补对应 selftest 夹具与 README/design 说明。
2. 修正 `docs/design.md` / README 的 pi-plugins 事实引用（pump→pi-peer-agent、members 死能力、state/auto 完整清单、next marker orphan 注记）。
3. pi-plugins 侧继续按审计/并行提交处理内部 P1/P2（尤其等待箱锁、registry 日志归属、handoff 直写、FRESH_TAIL_MS、门禁 `--strict`）；rehome 不介入。

```acceptance-report
{
  "criteriaSatisfied": [
    {
      "id": "criterion-1",
      "status": "satisfied",
      "evidence": "逐文件清单、10 条 rehome 交叉条目（含 audit 原文/文件:行、主张、与设计稿/实现关系）、其他 pi-plugins 发现、选择性纳入建议（纳入/延后/拒绝）、以及审计与当前 self HEAD 3c0d48e / pi-upstream 3c8a2cc 的事实核对均已写入指定 research.md"
    }
  ],
  "changedFiles": [],
  "testsAddedOrUpdated": [],
  "commandsRun": [
    {
      "command": "只读查看 plugin-audit-20261224/* 与 pi-plugins/self HEAD/工作区状态（ls/git log/git status/grep/sed 等）",
      "result": "passed",
      "summary": "审计基线为 self 历史提交 3d1a038，当前 HEAD 3c0d48e；未修改任何仓库文件"
    }
  ],
  "validationOutput": [
    "审计目录 4 文件通读完成；关键 file:line 逐条在当前 self 树复核：FRESH_TAIL_MS NaN 链、waiting 无锁、handoff clearKeepAliveState、taskboard nextMarkerDir、verify.sh/lint-registry 门禁均成立；pi-mailbox paths 四分支描述为审计快照过时"
  ],
  "residualRisks": [
    "self 工作区存在并行未提交改动（registry.tsv、tests/contracts/contract-check.mjs），后续行号/路径可能继续漂移",
    "rehome 工作区存在另一 worker 未提交改动（lib/plan.mjs、lib/snapshot.mjs），本报告基于当前只读快照，未运行测试验证修复",
    "未复核实盘 ~/.pi/agent 数据与 ~/.config/pi-hub、~/.pi-web、pan-sync 内容（遵守只读/不触碰状态目录要求）"
  ],
  "noStagedFiles": true,
  "diffSummary": "仅写入指定输出目录的 research.md；未修改任何仓库文件、未提交、未触碰 ~/.pi/agent 会话/状态",
  "reviewFindings": [
    "no blockers：审计与 rehome 交叉面已逐条列出；两个实现口径风险（PI_MAILBOX_DIR、PI_AUTO_AGENT_STATE）与两处设计稿过时引用（pump.mjs、taskboard members）已给出落地位置建议"
  ],
  "manualNotes": "只读分析，未运行测试与 web 检索；审计基线为 pi-plugins/self 历史 3d1a038，当前 HEAD 3c0d48e，3d1a038 后已有 4 个提交且工作区有未提交改动；pi-session-rehome 工作区有另一 worker 的未提交 lib/plan.mjs 与 lib/snapshot.mjs，本任务未触碰。"
}
```
