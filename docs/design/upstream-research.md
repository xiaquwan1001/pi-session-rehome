# Research: pi 会话归属目录迁移（目录重命名/搬迁后批量改归属）——上游立场、索引 vs 项目本地、社区做法

> 调研者：第二个调研子代理（只读）。未修改任何仓库或 `~/.pi/agent` 文件。
> 时间基准：本机 pi-upstream 快照 commit `3c8a2cc`（注意：本地仓是 **2 个 commit 的浅克隆**，因此无法用 git 历史做长期溯源）。
> 证据方式：`gh api` 直连 GitHub REST（已登录账号 `xiaquwan1001`）+ 本地 `pi-upstream` 源码/文档 + web 检索官方文档。
> 校验限制：本子代理没有注册 `source_check` 工具，重要结论改为「直接抓 GitHub API 原文 + 阅读本地源码原文」核验；下文所有「原文引用」均来自 API/源码返回体，未经过二级转述。

---

## Summary

1. **「会话放在项目本地」在上游被明确讨论过，但方向相反**：#4877（21 条评论）里社区提过 `<project>/.pi/id` + `~/.pi/agent/sessions/<uuid>/` 的方案，维护者 mitsuhiko / badlogic 都反对（理由：多一层 indirection、需要跨进程文件锁、迁移旧目录名很难），issue 最终由报告者「自己用外部脚本 + `PI_CODING_AGENT_SESSION_DIR` 绕过」结案，**上游没有改存储模型**。上游没有单独的「project-local vs global」开关 PR，但**已经存在等价能力**：项目级 `.pi/settings.json` 里的 `sessionDir`（相对路径按 cwd 解析），这实际上是社区已经在用的「项目本地会话」路径。
2. **找不到官方对「为什么集中存到 `~/.pi/agent/sessions/`」的正面设计说明**（无 RFC/doc 段落）。但官方文档与维护者发言给了清晰的**隐含理由**：会话 cwd 写进 header 且「never changes it」；目录名是 cwd 的**确定性编码**（维护者明确说：他可以直接在文件管理器里自动补全打开那个文件夹，不需要查任何索引/映射表）；会话文件「从不被改写」，用 Fork 而不是 relocation 来跨目录。
3. **同类 CLI（Claude Code / Codex / opencode）全部是「全局存储 + cwd/项目身份」，也全都踩了「重命名目录 → 会话变孤儿」这个坑**，并各自演化出不同补救：Claude Code 有 `/cd` 官方搬迁命令 + `sessions-index.json` + `CLAUDE_CODE_PROJECT_DIR_NAME`；opencode 是 SQLite `session.directory` + 项目 ID（git root commit）+ 官方 PR #46713 修「rename-with-relocation」；Codex 是 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` + `state_5.sqlite` / `session_index.jsonl` 索引 + `tui.resume_cwd` 选项。**「全局 + 索引」而不是「项目本地」是这一代 agent CLI 的共识形态**；上游 pi 自身的 p2/Roam 产品线也走了「session catalog / session index」（#11951、#12002）。
4. **与我们的产品（离线批量迁移）最相关的一条官方红线**：`docs/sessions.md:16` 明确「Each session records the working directory it was created in and never changes it」，#11975 里维护者再次写明「The session file is never rewritten… Fork keeps that rule」。也就是说**改写 header 里的 cwd 属于偏离上游官方语义的路径**（同类工具在 Claude Code 生态里正是这么干的，且社区接受度很高）。

---

## Findings

### A. 上游 issue/PR：是否有人提过「项目本地会话」或「全局 + 索引 + 开关」

**A1. #4877「Session folder collision」（issue，closed，21 评论，2026-05-21 → 2026-06-29）——唯一一次系统性讨论存储模型的 issue。** 【事实】
- 标题/状态：`Session folder collision`，closed（auto-close 机制 + 报告者自行解决）。
- 起因：`--a-b-c-d--` 编码把 `/` 和 `-` 混为一谈，`/a/b/c/d` 与 `/a-b/c-d` 落到同一目录。
- 社区方案（原文）：报告者 @olivierverdier 提出 `~/.pi/agent/sessions/` 下用 UUID 目录 + `<project>/.pi/id` 存映射，「so you can now move folders around and the sessions follow *automatically*」；@rolfvreijdenberger 补充「the `pi move` idea is nice since I recently had to move some folders around from a/b/c to a/c while keeping the sessions mapped… that involved renaming the .pi/agent/sessions/* names. that command would have saved some trouble」；@sacenox 明确反对：**「Just a different perspective: I wouldn't like to have pi session files at project level… We already have a custom session dir param for custom session location, and managing the files themselves feels like it shouldn't be part of the Agent core but into a small extension maybe.」**
- 维护者回应（原文）：
  - @badlogic（COLLABORATOR）：**「the proposed solution would require cross-process file locks, which is pretty terrible.」**
  - @mitsuhiko（MEMBER）：**「No amount of substitution is going to fully resolve that issue, URL encoding is not a solution either. What's hard about solving this problem is not finding a new encoding scheme but also migrating the old one over.」**；并补充 Windows 长路径问题。
  - @mitsuhiko（MEMBER）：**「the issue with the UUIDs is that it becomes a lot more annoying to work with, because then you always need to go through an indirection.」**
  - @mitsuhiko（MEMBER）：**「There is [more indirection]. I do not need to consult any file to translate from a CWD to the path within the session folder and I routinely open up that folder manually by just auto completing.」** ← 这条是「确定性 cwd→路径 映射是刻意的」最强官方措辞。
- 结尾：**报告者自己放弃让我上游改**：「i now realised that this is perfectly solvable outside pi. I just run a simple bash script which calls pi after setting the `PI_CODING_AGENT_SESSION_DIR` variable (after reading the session-dir file, which in my case is located in `<project>/.pi/session-dir-name`). It also migrates the legacy session directory.」并附「There's a 400 line ts script which handles all the complications and edge cases」。——**这正是我们包想做的事的「外部版本」，且它最终被报告者采纳的方向是「`PI_CODING_AGENT_SESSION_DIR` + 每个项目一个 session-dir 名」**。**（此段为原文引用；「这就是我们包的产品定位」是我的推断）**
- 链接：https://github.com/earendil-works/pi/issues/4877

**A2. 上游没有「project-local vs global 开关」提案，但「项目本地会话」已是既成用法 + 官方已有等价开关。** 【事实 + 推断】
- 事实：`sessionDir` 是唯一一个**在解析 project trust 之前就要读取**的项目级设置：`docs/configuration.md:3`「Project configuration lives in `.pi` under the working directory and loads after project trust is granted. **The only exception is `sessionDir`**, which Pi reads before resolving trust so it can locate sessions.」；`docs/security.md:31` 也把它列为 trust 不能回滚的例外。
- 事实：`docs/settings.md:69`「`sessionDir` | string | Agent session directory | Session storage directory. **Relative paths resolve from the working directory.** `PI_CODING_AGENT_SESSION_DIR` and `--session-dir` override this setting.」
- 事实：测试里就有项目级覆盖全局的用例：`packages/coding-agent/test/settings-manager.test.ts:768-770`（`writeFileSync(join(projectDir, ".pi", "settings.json"), JSON.stringify({ sessionDir: "./sessions" }))`）。
- 事实：优先级实现在 `packages/coding-agent/src/main.ts:746-750`：`--session-dir` → `PI_CODING_AGENT_SESSION_DIR` → `startupSettingsManager.getSessionDir()`。
- 推断：因此「按需在 project-local 与 global 之间切换」**不需要上游新增开关**——项目里放 `.pi/settings.json: {"sessionDir": "./sessions"}` 即等效；我们需要的是「把已存在的会话在这两种布局之间迁移」的工具。
- 相关佐证（社区已在用项目本地 sessionDir）：
  - #5040 报告者 @tmichel：「My workaround was to set `PI_CODING_AGENT_SESSION_DIR` as a project-scoped directory. Essentially mimicking pi's default behavior.」https://github.com/earendil-works/pi/issues/5040
  - #7497 报告者把 `.pi/sessions` 软链进全局 sessions 目录：「with "sessionDir" set to a project-local dir (e.g. `.pi/sessions`), symlinking that dir into the global sessions dir is the natural way to make those sessions visible to cross-project tools.」https://github.com/earendil-works/pi/issues/7497
  - #5040 结果：维护者 @mitsuhiko「The behavior of `PI_CODING_AGENT_SESSION_DIR` is correct, that some functionality breaks when it's set is not.」→「This was fixed in 4b4641c6b07aa77c26f97e8f7e4a93c92a0ba707」【事实：会话目录环境变量是被支持的正式入口，缺陷在该修复里补掉】

**A3. 「全局存储 + 索引/分组层」类提案：有人提过，但 upstream CLI 未采纳；上游自己的 p2 产品线采纳了 catalog 索引。** 【事实】
- #8271「repo-scoped sessions」（closed，1 机器人评论，2026-08-17）原文：**「`cwd` stays the storage key; grouping is a presentation/indexing layer.」**——即社区里已经有人提出「存储键不动，加索引层」的思路，但当天 auto-close，无维护者回应。https://github.com/earendil-works/pi/issues/8271
- #6674「Browse, organize, rename, and archive sessions (folders + close/archive)」：要 session 归组/文件夹/归档，closed 无实现。https://github.com/earendil-works/pi/issues/6674
- 上游 p2/Roam 产品线确实做了「索引」：#12002「p2's session catalog (title, place, model and level, pin, archive, `/tree` branches) lived in `catalog.sqlite`, a plain SQLite file outside Chord」→ 搬到 Chord 表；#11951「session index as chord outbox」：**「Make sessions authoritative, build index from them」**，并列出「cwd/env, archived, createdAt | the server (catalog)」这一层归属。**注意：catalog 里的「cwd/env」是服务端持有、并明确写有「relocation and archive unchanged」**。https://github.com/earendil-works/pi/pull/12002 ，https://github.com/earendil-works/pi/pull/11951
- 还有一个已接但只在宿主层的「可切换存储后端」：PR #6227「feat: sqlite session storage」（`PI_SQLITE_SESSION_STORAGE=1`，jsonl 与 sqlite 并行写）；issue #9001 抱怨 `SqliteSessionRepository` 无法替换 `SessionManager`（SessionManager 硬编码）。→ 说明上游把「存储布局」视为内部实现，扩展点在 SessionRepo/SessionManager 而非面向用户的开关。https://github.com/earendil-works/pi/pull/6227 ，https://github.com/earendil-works/pi/issues/9001

**A4. 「跨 cwd 移动会话」的官方答复：用 Fork，不改写原文件。** 【事实】
- #11060「Chosen folder for a moved session is not saved, so every resume asks again」（2026-10-16 → 2026-11-09 修）https://github.com/earendil-works/pi/issues/11060
- 修复 PR #11975「fix(coding-agent): offer fork when a session cwd no longer exists」，标题即结论，正文原文：**「The session file is never rewritten. `docs/sessions.md` states that a session records its cwd and never changes it; Fork keeps that rule.」** 三个选项 = Continue（不落盘）/ Fork（新 ID，`parentSession` 指向原文件，header 写新 cwd）/ Cancel。https://github.com/earendil-works/pi/pull/11975
- 合入后维护者在 #11060 的总结（@petrroll, COLLABORATOR）：「the session file itself is not rewritten; sessions keep the cwd they were created with.」并且「This applies at startup (`--session`, `--resume`), `/resume`, `/import`, and extension `ctx.switchSession()`」。
- 相关：#8269「Allow session replacement to carry history across cwds (fork-across-cwd / session move)」（closed，2026-08-17）：明确要的是「**A session-move primitive that rewrites the header cwd and re-homes the file into the target cwd's session directory**」，并要求「`SessionManager.open(path, sessionDir, cwdOverride)` already exists internally; this is mostly about exposing a supported path on the replacement lifecycle」——未实现，被 auto-close。https://github.com/earendil-works/pi/issues/8269
- #8554「Seamlessly move my current session into a new working directory」(2026-08-24, closed)：worktree 场景诉求，无实现。https://github.com/earendil-works/pi/issues/8554
- #11583「Move an inactive session to the current directory from the session selector」(2026-10-29, closed)：维护者 @davidbrai 给的「today without a patch」方案是 `cd <newdir> && pi --session <id>` → 回答 y fork → 到 `/resume` paging 删除旧副本，并注明差异「the session gets a new id, and its header points to the old file as its parent」；报告者 @maxmo74 拒绝：「as I normally have 50-60 sessions per server, and going through those steps for several sessions doesn't sound really practical… I'll keep my patch locally」。**这条最能说明「批量迁移」在官方路径里是缺失的。** https://github.com/earendil-works/pi/issues/11583
- #11064「Add a /cd command to start a new session in another directory」(2026-10-17)：诉求方也自认「a fresh session in the target directory is the right behavior rather than moving the existing one」。https://github.com/earendil-works/pi/issues/11064

**A5. 存储布局相关的已知缺陷/补丁（做迁移工具必须知道的边界条件）。** 【事实】
- #11561 / #11562 / #12702：`usesDefaultSessionDir()` 原来是「拿 session 所在目录和 cwd 的默认目录做路径比较」来猜用户是否设了自定义 sessionDir → 一旦会话以别的 cwd 打开（例如原目录被删后选了 Continue），Pi 会把这个本该是默认目录的 `--old-path--/` 误判成 custom `--session-dir`，后果：(a) `/resume` 的 All 只列一个项目，(b) exit resume hint 会打印 `pi --session-dir ~/.pi/agent/sessions/--home-u-a-- --session <id>`，(c) `/new` `/fork` `/clone` 写进旧目录也跑在旧 cwd。**#12702 的修法（已合）是「显式记录传入的 custom sessionDir」，并「A `sessionDir` equal to the cwd's default folder counts as default storage」，且「session 目录直接位于 sessions/ 之下就视为默认存储」。** https://github.com/earendil-works/pi/pull/12702 ，https://github.com/earendil-works/pi/pull/11561 ，https://github.com/earendil-works/pi/pull/11562
  → **推断（对我们设计直接相关）**：把会话从 `--oldpath--/` 搬到 `--newpath--/` 时必须落在 `~/.pi/agent/sessions/` 的下一层且名字等于新 cwd 的编码，否则会被判成 custom session dir（#12702 之后不再误判，但仍要求目录位置在 sessions/ 直下）。
- #9836「ENAMETOOLONG: session directory names exceed 255-byte limit on Linux with long/CJK paths」：编码 = `--` + 去掉前导分隔符 + `[/\\:]`→`-` + `--`，CJK 长路径直接 mkdir 失败；明确写「This was previously discussed in #4877 but was not resolved」。closed（auto-close），无修复。https://github.com/earendil-works/pi/issues/9836
- #7497「Session discovery silently ignores symlinked directories in the global sessions dir」：`listSessions` 用 `readdir({withFileTypes:true})` + `isDirectory()`，软链目录被丢——影响「把项目本地 sessions 软链进全局」这种做法（现已被 contributor 接手修复）。https://github.com/earendil-works/pi/issues/7497
- #9753「resuming a worktree-born session … offers "Fork this session into current directory?"」：路径是**字面比较**，worktree/符号链接会踩坑；#9754 PR 试图改为「同 repo worktrees 视为一个 project + 解析 session-dir 符号链接」。https://github.com/earendil-works/pi/issues/9753 ，https://github.com/earendil-works/pi/pull/9754
- #2870「Follow XDG Base Directory」（32 评论）：@badlogic 明确「things will stay as is」，XDG 不做。说明存储根目录本身不打算动。https://github.com/earendil-works/pi/issues/2870

### B. 上游「集中式存储」的设计意图：能找到什么、不能找到什么

**B0. 结论：未找到官方对「为什么集中存到全局」的正面解释（无 RFC、无设计文档段落、无 ADR 类文档）。** 我检索了本地仓库 `packages/coding-agent/docs/`（含 `sessions.md`、`session-format.md`、`configuration.md`、`settings.md`、`cli.md`、`how-pi-works.md`、`security.md`）与 `README.md`，没有一句「因为…所以我们集中在 agent dir」。以下为**能支撑意图的原文（事实）**，以及我基于它的推断。

1. **布局与编码（事实，原文）**
   - `docs/sessions.md:66`：**「By default, Pi stores sessions under `~/.pi/agent/sessions/`, grouped by working directory. Use `--session-dir`, `PI_CODING_AGENT_SESSION_DIR`, or the `sessionDir` setting to choose another location. The CLI option has highest precedence.」**
   - `docs/session-format.md:8-18`：`~/.pi/agent/sessions/--<path>--/<timestamp>_<session-id>.jsonl`，「For `<path>`, Pi removes the leading path separator and replaces `/`, `\\`, and `:` with `-`.」+「Deleting Sessions：Sessions can be removed by deleting their `.jsonl` files under `~/.pi/agent/sessions/`.」（**即：官方把「直接用文件系统删文件」当作受支持的删除方式，这与集中目录+可读目录名配套**）
   - 源码：`packages/coding-agent/src/config.ts:690-691` `export function getSessionsDir() { return join(getAgentDir(), "sessions") }`；`packages/coding-agent/src/core/session-manager.ts:588-597` `getDefaultSessionDirPath()`（注释「Compute the default session directory for a cwd. Encodes cwd into a safe directory name under ~/.pi/agent/sessions/.」）；`session-manager.ts:1774-1778` `SessionManager.create` 注释「`@param sessionDir Optional session directory. If omitted, uses default (~/.pi/agent/sessions/<encoded-cwd>/).`」
2. **cwd 是权威身份、且「永不变更」（事实，原文）**
   - `docs/sessions.md:16`：**「Each session records the working directory it was created in and never changes it. Pi runs a session in its working directory, so tools, `@path` references, project configuration, and context files resolve from there.」**
   - `docs/sessions.md:24-30`：目录不存在时的 Continue/Fork/Cancel 三选项表，其中「**Continue** runs the session in the current directory. Pi does not store that choice, so it asks again the next time you open the session.」
   - `docs/sessions.md:12-14`：`--continue` 的语义 = 「The most recent session for the current directory」，`--resume` 则可跨目录（用 session 的 cwd 运行）。
3. **维护者给出的「为什么不要让 cwd→路径 需要查表」（事实，原文，来自 #4877）**
   - 「I do not need to consult any file to translate from a CWD to the path within the session folder and I routinely open up that folder manually by just auto completing.」
   - 「the issue with the UUIDs is that it becomes a lot more annoying to work with, because then you always need to go through an indirection.」
   - 「What's hard about solving this problem is not finding a new encoding scheme but also migrating the old one over.」
   - 「the proposed solution would require cross-process file locks, which is pretty terrible.」（针对「把 UUID 写在项目内 / 需要并发读写的映射表」）
   - **推断**：把这些拼起来，等价于一条非正式的设计立场——(i) 存储路径必须能从 cwd 纯函数推导，便于人直接看文件系统、便于无锁并发；(ii) 目录名只是缓存，真正的身份在 header 的 `cwd` 里；(iii) 因此「跨目录迁移」在上游模型里是 `fork`（复制+新 ID）而非「移动」；(iv) 但「同一个 cwd 被重命名」这种情况上游只有「Continue（不记忆）/ Fork」两条路，没有 relocation 原语。
4. **附带证据：官方技术文档把「项目本地配置」与「会话」刻意分开**
   - `docs/configuration.md` 的 Agent directory 表把 `<agent-dir>/sessions/` 列在用户级资源（settings/keybindings/mcp/models/auth/extensions/skills/prompts/themes）里；Project `.pi` 表里**没有 sessions**（只有 settings/mcp/SYSTEM/APPEND/extensions/skills/prompts/themes），唯一的例外入口就是 `sessionDir` 这个设置项。**推断：这是「默认全局、允许按项目覆盖」的官方产品姿态，而不是「不支持项目本地」。**

### C. 社区讨论与其他工具（挑有实际用户量/活跃度的）

**C1. Claude Code（对标最强，生态最成熟）**
- 官方文档（primary）：`~/.claude/projects/<project>/<session-id>.jsonl`，`<project>` = 「your working directory path with non-alphanumeric characters replaced by `-`」，超 200 字符则截断 + 加 hash；可配 `CLAUDE_CONFIG_DIR` 搬根目录，`CLAUDE_CODE_PROJECT_DIR_NAME` 覆盖 project 目录名（用于多租户/嵌入式宿主）。**Migration 相关能力：有官方 `/cd` 命令——「Moving a session with `/cd` relocates it to the new directory's project storage, so it appears in that directory's picker afterward.」** 还有「session’s own worktree no longer exists → resumes it in your current directory」。来源：https://code.claude.com/docs/en/sessions 【事实，官方文档】
- 官方 issue（已 closed 但清楚描述痛点）：anthropics/claude-code **#33634「Sessions lost when project directory is moved or renamed」**——根因即「uses the **absolute filesystem path** as the project identifier」，提出四类建议（migration tool / git-based identity / fuzzy match / manual linking）。https://github.com/anthropics/claude-code/issues/33634 【事实】
- 迁移工具生态（说明「批量改归属」是真实高频需求，且社区用外部 CLI 解决）：
  - `Mahiler1909/claudepath` ★26（2026-07-03，活跃）—「Move Claude Code projects without losing session history — CLI tool to update all path references after renaming or relocating a project directory」
  - `kriste11er/claude-mv` ★2 / `tsvikas/claude-mv` ★1 —「Move directories without orphaning your Claude Code conversation threads」
  - `enginyilmaaz/claude-code-move-session`（bash 脚本）、`mrhihi/claude-sessions`、`terrylica/cc-skills` 里的 `project-directory-migration` skill（公开了 `sessions-index.json` / `history.jsonl` / MEMORY.md 的字段级迁移表，是很好的「需要改哪些字段」参考）
  - 博客：curiouslychase「Rescuing Your Claude Conversations When You Rename Projects」；daviddalbusco「Move a Project Without Losing Your Claude Code History」（明确写 `~/.claude/projects/` 目录改名 + `.jsonl` 内 cwd 全量替换 + `history.jsonl` 更新 + sandbox allowRead 也要改）；redpen「How Claude Code Remembers Your Project (and What Breaks When You Move Folders)」
- **推断**：Claude Code 生态的迁移工具都是「改目录名 + 改 jsonl 内路径 + 改索引/history + 保留旧路径软链/兼容」，且官方自己后来也补了 `/cd`（相当于承认 relocation 是正当操作）。这对我们「是否要改写 header cwd」给出了社区先例。

**C2. OpenAI Codex CLI**
- 存储：`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`（按日期分层，不按 cwd 分层），另有 `session_index.jsonl`（thread → title）与 `state_5.sqlite` 索引；归档在 `archived_sessions/`；`CODEX_HOME` 改根。来源（第三方实测 + 多篇一致）：https://codesesh.xingkaixin.me/guides/codex-session-history/ 、https://hivra.cloud/blog/codex-resume-session 【事实：非官方文档措辞，属实测/第三方】
- 关键设计：`codex resume --last` 默认只看当前 cwd，需 `--all` 跨目录；配置 **`tui.resume_cwd` = `"current"` | `"session"`** 决定「会话 cwd 与当前目录不一致时以谁为准」。→ **这是「全局存储 + 按 cwd 过滤 + 冲突可配」的现成先例。** 【事实，第三方对 config 的描述】；**推断：它正好对应我们问题 1(b) 说的「全局 + 按需切换」的另一种实现方式（不搬文件，改 resume 时的 cwd 解释）。**
- 索引本身带来性能坑：#20103（CLI 0.125）「resume picker is slow … despite state_5.sqlite index」——因为列表路径仍会扫 rollout 做校验（`use_state_db_only: false`），且 `--all` 跨目录；上游在 0.126 修。#16280 反映「`session_index.jsonl` 与 state_5.sqlite 双写导致不一致」。→ **推断：对我们「要不要维持一份索引」是直接的反面教训：双写/多源索引容易不一致，离线批量工具如果引入索引，应把文件系统当唯一真相。** https://github.com/openai/codex/issues/20103
- 存储膨胀研究（有 52.49 GiB 实测语料，说明「全局集中」下每用户单目录体量会很大）：https://community.openai.com/t/when-context-compaction-expands-storage-what-52-49-gib-of-codex-sessions-revealed/1410346

**C3. opencode**
- 存储：SQLite（`~/.local/share/opencode/opencode.db`）+ 每 session 存 `directory`/`path` 字段 + 项目 id（git root commit hash，缓存在 `.git/opencode`）。**「目录重命名 → 会话孤立」在 opencode 是长期高热度议题**：
  - #23248「Sessions become orphaned when project directory is renamed」（2026-04-18）——多处复现（Linux/macOS/WSL/Windows），并给出**字段级迁移清单**：「不只是 `session.directory`，还要改 `session.path`、`event.data` 里的 JSON 载荷（`session.created/updated` payload 保留旧路径）、以及 Desktop 的 `opencode.global.dat`」，且「stored paths appear plain, forward-slashed, and JSON-escaped at one and two levels… plus base64(path)-keyed entries」；社区 PR #45133（rename-with-relocation + cascade delete）；**最终由成员 Hona 在 2026-09-01 以「Fixed for opencode2 launch via #46713」关闭**。https://github.com/anomalyco/opencode/issues/23248
  - #6696「Project ID collision when repos cloned from same source share sessions」——项目 ID 用首个 root commit 导致的碰撞（与 pi 的「路径碰撞」是同一类身份键设计缺陷）。https://github.com/anomalyco/opencode/issues/6696
  - #46330「Desktop: moving a project directory leaves stale `worktree` in project table」——迁移只做了一半时最典型的坏结局（ENOENT、Desktop 打不开）。https://github.com/anomalyco/opencode/issues/46330
  - #9881「Filter TUI session list by current directory/worktree」（closed as **not planned**）——官方不愿意做「按 cwd 过滤」，因为 session 属于 project（worktree 共享）。https://github.com/anomalyco/opencode/issues/9881
- **推断**：opencode 是「一次正规的 in-place relocation（迁移/relink）被官方接受并修复」的样本，验证了「改归属」是合理需求；代价是它必须改很多处冗余的路径副本——反过来说，**pi 把 cwd 只存在 header 一处（`{"type":"session","cwd":...}`）是迁移成本结构上更低的设计**。

**C4. pi 自身生态（依赖全局目录布局的第三方工具，说明「改布局」有生态成本）**
- `Blue-B/pisesh` ★13（2026-12-08，活跃）— 书签/搜索/恢复 pi 会话的 TUI；README 原文：「Session discovery | Direct filesystem scan of `~/.pi/agent/sessions/<projectSlug>/*.jsonl`」；「The `Here` tab shows only sessions whose effective cwd matches the directory you launched pisesh from」；并且**已有 `p` 键「re-points the working directory」= 改 session 的 resume cwd**（「sets the cwd pi `cd`s into」，走 `ctx.switchSession()` / `pi --session`）。→ 我们包的「重设归属」在 pi 生态已有轻量同类功能（单条、交互式），**但它是「改 resume 时的 cwd」而不是「搬文件 + 改 header」**，需要确认差异。https://github.com/Blue-B/pisesh
- `Gang-of-Beads/pi-web` ★119（活跃）— 让 pi 会话常驻在真实 workspace 的 Web UI，强调「run agents inside real repositories and git worktrees」「manage projects, workspaces… sessions」。https://github.com/Gang-of-Beads/pi-web
- `BlackBeltTechnology/pi-agent-dashboard` ★371、`DLYZZT/pi-desktop` ★382、`dodo-reach/apple-pi` ★91（「Browse, resume sessions, and run Pi terminal tabs」）——都读全局 sessions 目录并按 cwd 分桶展示。
- 与「离线批量迁移」最接近的上游生态参照其实是 §A1 报告者自己写的 400 行 TS 脚本（未公开成包，gist 待其放出）。
- **推断**：以上工具全部假设 `~/.pi/agent/sessions/<slug>/*.jsonl`。因此我们的迁移工具**必须保持「落在 sessions/ 下一层、目录名 = 新 cwd 的编码」这一形态**，否则会打碎 pisesh / pi-web / dashboard 这类消费方（这也是 #7497、#11561/#12702 的实际后果）。

### D. 「按项目存 vs 全局存 + 索引」的利弊要点（社区观点 vs 上游官方立场）

| 维度 | 按项目/工作区存（`<project>/.pi/sessions` 或项目 uuid 目录） | 全局存 + 索引（现状 / catalog） | 来源归属 |
|---|---|---|---|
| 目录重命名/搬迁 | 项目 uuid 方案「sessions follow automatically」（社区原话）；但需要项目内放文件 | cwd 变了就断，必须迁移（#4877 / #11060 / #11583 / Claude #33634 / opencode #23248） | 社区 + 官方文档 |
| 迁移成本 | 首次引入要给项目写文件 + 迁移旧数据 | 「What's hard … is also migrating the old one over」（mitsuhiko） | 官方（#4877） |
| 跨目录 resume / 总览 | 难：每个项目一个目录，跨项目要聚合多个根；#5040 的「All」视图在自定义 dir 下就出过 bug | 天然集中：`listAll()` 扫一个根（#7497 软链、#11561 误判 custom dir 影响 All 视图） | 官方源码 + issue |
| 隐私 / git 误提交 | 会进仓库（#2870 论点：用户想把 config 版本化但不想版本化 sessions/auth/cache）；社区 @sacenox 也不想「session files at project level」 | 与仓库隔离，不担心 `git add -A` 误提交会话；但单目录膨胀（Codex 52GiB 实测） | 社区 |
| 同步 / 备份 | 随仓库/云盘同步，容易泄漏；项目内 uuid 会被 git 记录 | #11951/#12002（p2）走「会话自持 + 服务端 catalog 索引」；第三方 Codex 用户靠 Dropbox 同步 sessions 目录 | 官方（p2）+ 社区 |
| 索引损坏/一致 | 无索引，靠目录名 | 索引会不一致：Codex #16280（`session_index.jsonl` vs sqlite 双写）、#20103（有索引仍扫盘）；opencode 需改 sqlite + event payload + desktop state 多处副本 | 官方 issue（其他项目） |
| 并发 | 需要跨进程文件锁（badlogic：cross-process file locks is pretty terrible）；项目内放 id 文件也涉及并发写 | 现状是每 session 一个文件（#9596 反映同目录并发 `-c` 无锁的隐患）；无中央锁 | 官方 + 社区 |
| 文件系统可读/可自动补全 | 需查表（mitsuhiko 反对 indirection） | cwd→路径 纯函数，可在文件管理器里直接打开 | 官方（#4877） |
| 命名冲突/长路径 | 用 uuid 规避（#4877 / #9836 的碰撞与 ENAMETOOLONG 都是 cwd 编码的副产品） | 这两个缺陷**至今未修**（#9836 auto-closed；#4877 由报告者自解） | 官方 issue |

---

## Contradictions
1. **上游内部对立已记录**：#4877 中 @olivierverdier 主张「项目内 uuid + 全局 uuid 目录，自动跟随搬迁」，@mitsuhiko/@badlogic 反对 indirection 与跨进程锁；@sacenox 明确「不想 session 放在项目层」。最终无实现，报告者改为外部脚本绕行。→ **该 issue 是 closed，但结论不是「上游否决不做了」，而是「上游没有结论 + 报告者放弃争取」。** 引用时不要写成「官方明确拒绝」，只能写「维护者反对该方案的具体理由」。
2. **官方立场 vs 我们的产品**：官方明文（`docs/sessions.md:16` + #11975）「session 记录创建时的 cwd 且从不改变」「session 文件从不被改写，Fork 保持这条规则」；而离线批量迁移工具几乎必然要改写 header 的 `cwd`（Claude Code 生态工具全部这么做）。**这属于已知的立场分歧，不是文献冲突**；风险是上游如果将来做 `SessionManager` 校验/签名/迁移，或文档坚持「cwd 不可变」，我们的产物语义会与上游文档冲突。
3. **#5040 的「正确行为」**：mitsuhiko 说「`PI_CODING_AGENT_SESSION_DIR` 的 flat 行为是正确的，坏的是某些功能在设置它时挂了」——与报告者「预期应该像默认路径一样加 `--<cwd>--` 子目录」的预期**相反**。若我们要支持「项目自定义 sessionDir」场景，必须以「flat」（无 cwd 子目录）为合法形态（后续被 #11561/#12702 修正为可识别）。（证据：`session-manager.ts:1816-1818` 里 `continueRecent` 对自定义 dir 会用 `filterCwd` 按 header cwd 过滤）
4. **#9836 / #4877 是否已修**：未找到任何修复提交（本地浅克隆历史不足，无法用 git log 证明；#9836 是 auto-close；#4877 由报告者自解）。→ 标记为「未见修复证据」，不写成「确认未修」。

## Missing evidence
- **未找到官方对「为什么集中存储」的正面解释**（无 RFC/设计文档/ADR）。所有「意图」都由文档句子 + 维护者 issue 发言拼出来。
- **未找到**任何 issue/PR 提出「project-local vs global 的开关/配置项」；也没有找到「按项目 locale 存 sessions 且作为官方选项」的提案（只有 §A1 的 uuid 讨论与 §C1/#7497 里用户自设 `sessionDir` 的用法）。
- 未验证 #4877 报告者提到的「400 line ts script」是否有公开 gist（issue 中他说「just let me know if you are interested, i can make a gist out of it」，未见后续）。
- 本地 `pi-upstream` 是浅克隆（`git log --oneline | wc -l` = 2），无法确认历史上是否有过相关提交/回滚；也无法确认 `main` 是否有尚未进入本地快照的修复。
- 未核对 `docs/sessions.md`「relative paths resolve from the working directory」的**具体实现点**（`SettingsManager.getSessionDir()` 只做 `normalizePath`，相对路径的实际解析依赖进程 cwd/join 时机；`main.ts:746-750` 只是取字符串）。这属于文档与实现的细节gap，未深挖。
- 我们没有（也不应该）向上游提问；上述「官方立场」均来自既有文本。

## Sources
**Kept (primary / 直接证据)**
- pi issue #4877 Session folder collision — https://github.com/earendil-works/pi/issues/4877 — 唯一系统讨论存储模型的 issue，含维护者三段反对原话 + 社区「移动目录/`pi mv`」诉求 + 报告者外部脚本方案
- pi issue #5040 PI_CODING_AGENT_SESSION_DIR forces flat storage — https://github.com/earendil-works/pi/issues/5040 — sessionDir 语义与「flat 是正确的」官方表态、项目级 env 变通
- pi issue #7497 symlinked session dirs — https://github.com/earendil-works/pi/issues/7497 — 「项目本地 `.pi/sessions` 软链进全局」是现实用法 + 扫描器不跟软链
- pi issue #9836 ENAMETOOLONG — https://github.com/earendil-works/pi/issues/9836 — cwd 编码的长度上限缺陷，未修
- pi issue #8271 repo-scoped sessions — https://github.com/earendil-works/pi/issues/8271 — 「cwd stays the storage key; grouping is a presentation/indexing layer」原话
- pi issue #11060 + PR #11975 — https://github.com/earendil-works/pi/issues/11060 , https://github.com/earendil-works/pi/pull/11975 — 官方「不改写 session 文件、用 Fork」的最终裁决（权威立场）
- pi issue #11583 — https://github.com/earendil-works/pi/issues/11583 — 官方给出的手工迁移路径 + 用户因「50-60 sessions」拒绝 → 批量迁移空白
- pi issue #8269 / #8554 / #11064 — https://github.com/earendil-works/pi/issues/8269 , https://github.com/earendil-works/pi/issues/8554 , https://github.com/earendil-works/pi/issues/11064 — 跨 cwd 移动/`/cd` 的多次诉求，均未实现
- pi issue #2870 XDG Base Directory — https://github.com/earendil-works/pi/issues/2870 — 存储根目录不改的官方态度
- pi PR #12702 / #11561 / #11562 — https://github.com/earendil-works/pi/pull/12702 , https://github.com/earendil-works/pi/pull/11561 , https://github.com/earendil-works/pi/pull/11562 — `usesDefaultSessionDir` 误判 custom dir 的修复（迁移后行为边界）
- pi PR #11951 / #12002 — https://github.com/earendil-works/pi/pull/11951 , https://github.com/earendil-works/pi/pull/12002 — 上游 p2 的「index/catalog」形态与归属划分
- pi PR #6227 / issue #9001 — https://github.com/earendil-works/pi/pull/6227 , https://github.com/earendil-works/pi/issues/9001 — sqlite 存储后端 / SessionManager 硬编码
- 本地源码：`packages/coding-agent/src/core/session-manager.ts:588-604, 1156-1161, 1774-1820`；`src/config.ts:690-691`；`src/main.ts:746-777`；`src/core/settings-manager.ts:719-722`；`test/settings-manager.test.ts:762-778`
- 本地文档：`packages/coding-agent/docs/sessions.md:12-30, 66`；`session-format.md:8-18`；`configuration.md:3, 16-39`；`settings.md:69`；`security.md:31, 55`；`environment-variables.md:82`
- Claude Code 官方文档 Manage sessions — https://code.claude.com/docs/en/sessions — 存储布局、`/cd` relocation、`CLAUDE_CODE_PROJECT_DIR_NAME`、跨 worktree/项目行为
- Claude Code issue #33634 — https://github.com/anthropics/claude-code/issues/33634 — 「绝对路径即项目身份」导致迁移丢会话
- claudepath (★26) — https://github.com/Mahiler1909/claudepath ；claude-mv — https://github.com/kriste11er/claude-mv ；cc-skills project-directory-migration（字段级迁移表）— https://github.com/terrylica/cc-skills
- opencode #23248 — https://github.com/anomalyco/opencode/issues/23248 ；#6696 — https://github.com/anomalyco/opencode/issues/6696 ；#46330 — https://github.com/anomalyco/opencode/issues/46330 ；#9881 — https://github.com/anomalyco/opencode/issues/9881
- Codex issues #20103 / #16280 — https://github.com/openai/codex/issues/20103 ；CodeSesh 指南 — https://codesesh.xingkaixin.me/guides/codex-session-history/ ；resume 指南（含 `tui.resume_cwd`）— https://hivra.cloud/blog/codex-resume-session
- pi 生态：pisesh ★13 — https://github.com/Blue-B/pisesh ；pi-web ★119 — https://github.com/Gang-of-Beads/pi-web ；pi-agent-dashboard ★371 — https://github.com/BlackBeltTechnology/pi-agent-dashboard ；pi-desktop ★382 — https://github.com/DLYZZT/pi-desktop
- 博客（二次但有操作细节）：https://curiouslychase.com/posts/rescuing-your-claude-conversations-when-you-rename-projects/ ；https://daviddalbusco.com/blog/move-a-project-without-losing-claude-code-history ；https://buttondown.com/redpen/archive/how-claude-code-remembers-your-project-and-what/

**Rejected / deprioritized**
- #2870 里 XDG 的长评论区（多数是重复表达偏好，只保留 badlogic 的一句官方表态）
- #4877 里大段「哈希 cwd 前 32 位」「escape-then-replace」等编码方案讨论（与我们产品不直接相关，且被维护者一句「不是新编码方案的问题」否掉）
- 各类 SEO 型「AI 聊天记录查看器」站点（Prism MD、verdent.ai 等），只取其中的实测事实，不当作权威
- 明显冷门/无维护的 claude 迁移 gist 与 0★ 仓库（仅在 Sources 里保留 2-3 个作为生态存在性证据）

## Next steps
1. 若要引用「上游立场」到设计文档，**建议只引三条硬证据**：`docs/sessions.md:16`（cwd 写入且不改）、`#11975` 的「session file is never rewritten」、`#4877` mitsuhiko 的「I do not need to consult any file…」（确定性路径是刻意的）。不要写「官方拒绝项目本地存储」——`sessionDir` 正是官方给项目本地的口子。
2. 需要实测确认的工程边界（本子代理只读未跑）：
   - 迁移后 `SessionManager.usesDefaultSessionDir()`（#12702 后）是否把 `--newpath--` 视为默认存储（预期是：只要目录在 `sessions/` 直下）。
   - 「flat 自定义 sessionDir」与「cwd 子目录」两种布局同时存在时，`listAll()` / `/resume` All / exit resume hint 的表现。
   - header 改写是否影响 v1/v2→v3 自动迁移与 `parentSession` 关系（`parentSession` 存的是**绝对路径**，搬文件会让指向旧文件的 parent 悬空——见 session-format.md 的 header 示例）。**这条未在任何 issue 里被讨论，值得单独确认，是迁移工具最容易漏的字段。**
3. 若要「索引」方案作参照，优先看 pi p2 的 #11951/#12002（上游自己的 catalog 形态）与 Codex #16280（双写索引不一致的反例），而不是外部工具的实现。


外部agent第二轮（看了第二个子代理有关上游的报告）
这份调研报告对我上一轮的评审有三处**实质性修正**，也验证了草稿里大部分判断。下面按"报告改变了什么 → 对草稿的重新评估"来说。

---

## 一、报告对我上一轮评审的两处修正

### 1. 我说"活跃检测盲区前移到 plan"——方向对，但报告揭示了更根本的盲区

报告 §A5 的 #11561/#11562/#12702 说明：`usesDefaultSessionDir()` 曾经**用路径比较来猜**会话是否在默认目录，导致迁移后 pi 可能把 `--newpath--/` 误判成自定义 sessionDir。这个缺陷直接命中你草稿的 `verify` 和 `doctor` 设计——**你的迁移结果是否正确，一部分取决于 pi 内部如何判定"默认 vs 自定义"，而这个判定逻辑本身在历史上出过 bug，最近才修**。

这比"未装插件的 pi 进程不可见"更棘手：它不是竞态，而是**语义判定依赖上游实现细节**。草稿 §5.1 写了"必须复制 `getDefaultSessionDirPath` 编码公式"，但没写"必须对照 `usesDefaultSessionDir` 的判定规则做 verify"。报告 #12702 的修法（"session 目录直接位于 sessions/ 之下就视为默认存储"）是一条可验证的硬约束，应该写进你的 `verify` 规则里——**迁移后的目标路径必须落在 `sessions/` 直下一层且目录名等于新 cwd 的编码，否则即使 header 改对了，pi 也可能按自定义目录语义处理它**。这条比"路径长度/碰撞"更值得进 golden test。

### 2. 我说"parentSession 集合判定是最脆弱一环"——报告确认了它，但漏了它为何从没被上游讨论过

报告 §Next steps 第 2 条自己承认：**"`parentSession` 存的是绝对路径，搬文件会让指向旧文件的 parent 悬空——这条未在任何 issue 里被讨论，值得单独确认，是迁移工具最容易漏的字段。"** 这印证了我上一轮说它是脆弱点，但同时说明：**上游社区里没有任何先例可参照**。也就是说，你草稿里 `parentSession` 的改写规则不是"对齐已有做法"，而是在**填补一个上游从未处理过的空白**。这提高了它的设计权重——它不应该是 §5.2 表格里的一行，而应该是一个独立的小节，带 golden test 和明确的三种状态枚举。

### 3. 报告给了一条我上一轮没提、但直接影响产品定位的硬约束：**上游明文禁止改写 session 文件**

`docs/sessions.md:16`："Each session records the working directory it was created in and **never changes it**"，#11975 更进一步："The session file is **never rewritten**. Fork keeps that rule."

这条对我上一轮的"设计得好、值得保留"判断没有推翻，但**改变了它的性质**。你的工具不是"实现上游想要但没做的功能"，而是**有意偏离上游明文语义**。报告 §A1 里维护者反对项目内 uuid 的理由（"需要跨进程文件锁""目录名要能自动补全"）表明上游对"集中存储 + 确定性路径"是**有立场的**，不是疏忽。所以草稿 §2 的"为什么不做插件"论证仍然成立（那是机制必然），但**需要补一段"为什么我们仍要做这件事，尽管上游明文说 cwd 不可变"**。这不是自辩，是给维护者和用户的正当性交代——Claude Code 生态的迁移工具全都这么干，且被官方 `/cd` 追认为正当操作，但 pi 上游目前没有这个追认。

---

## 二、报告验证了草稿的三处判断（可以放心保留）

### 1. "没有现成批量迁移方案"——报告把它从"没找到"升级为"有官方手工路径 + 用户明确嫌不够"

#11583 的对话是最有力的证据：维护者给的官方路径是 `cd <newdir> && pi --session <id>` → 回答 y fork → `/resume` 分页删旧副本，报告者 @maxmo74 明确拒绝："I normally have 50-60 sessions per server, and going through those steps for several sessions doesn't sound really practical."**这条直接支撑你草稿 §9 的"没有满足本需求的现成方案"结论**，而且比"没找到"强得多——它是**用户对着官方方案说"这不行"**的原文。

### 2. "只改 header、正文逐字节保留"——报告给出了反例支撑

报告 §C3 的 opencode #23248 展示了"改归属"如果做了路径级联替换会变成什么样：要改 `session.directory`、`session.path`、`event.data` JSON 载荷（`session.created/updated` payload 保留旧路径）、Desktop 的 `opencode.global.dat`、"stored paths appear plain, forward-slashed, and JSON-escaped at one and two levels… plus base64(path)-keyed entries"。**这就是"改正文/改所有引用"的灾难性成本**。你草稿的"只改 header"边界因此不是保守，是**规避一个已被验证的复杂度爆炸**。这段可以加进 §5.2 的理由栏。

### 3. "subagent-artifacts 整桶才搬、部分迁移留原处告警"——报告印证了"多副本路径"是真实风险

opencode 的 `event.data` 双写、Codex 的 `session_index.jsonl` 与 `state_5.sqlite` 双写不一致（#16280），都指向同一条经验：**任何跨存储面的路径副本都是不一致的来源**。你的 artifact 目录是 bucket 级共享的，按 `parentSessionId` 精确切分需要读 artifact 内容建索引——这正是报告说"索引会不一致"的那类操作。MVP 不碰它是对的。

---

## 三、报告揭示的、草稿需要补的三件事

### 1. 上游已有的"项目本地会话"入口，应该写进 §1 边界

报告 §A2 确证：`sessionDir` 是唯一一个**在 project trust 之前读取**的项目级设置（`docs/configuration.md:3`），且 `docs/settings.md:69` 明确"relative paths resolve from the working directory"。社区已在用这个口子（#5040 报告者的 workaround、#7497 的软链方案）。

这意味着：**"用户想要项目本地会话"这件事，上游已经给了一个官方开关**，只是它不迁移历史会话。草稿 §1 的需求边界里应该加一句："本工具不替代 `sessionDir` 项目级设置，而是处理**设置/目录变更后既有会话的归属迁移**"。这个区分能让用户理解：如果你现在就想让某个项目走本地存储，`sessionDir` 是入口；rehome 处理的是"已经用默认全局存储、现在目录改了"的场景。两者正交，不是竞品。

### 2. `--from-root` 的"路径边界"golden test 有了官方案例

报告 §A1 的 #4877 里，`/a/b-c` 与 `/a-b/c` 同桶是编码碰撞的原始案例；#9836 是 CJK 长路径 `ENAMETOOLONG`。这两条应该直接进入你 §7.2 的测试矩阵——不是"参考"，是**上游已记录的具体输入**。特别是 #9836 的编码公式（`--` + 去前导分隔符 + `[/\\:]`→`-` + `--`）与 CJK 长路径的组合，是 `--from-root` 前缀边界测试之外必须单列的用例。

### 3. "落在 sessions/ 直下一层"是 `verify` 的硬约束

#12702 的修法是"session 目录直接位于 sessions/ 之下就视为默认存储"；#11561 的旧 bug 是"路径比较猜默认目录"。#7497 是"软链目录被 `readdir` 的 `isDirectory()` 丢弃"。这三条合起来给 `verify` 一条可写死的规则：**目标路径必须满足 `dirname(target) == sessionsDir` 且 `basename(target) == encode(newCwd)`，且目标路径上不存在软链中间层**。草稿 §5.1 只写了"复制编码公式"，没写这条验证规则。补上它，`verify` 才能抓住"迁移后 pi 不认识"这一类失败。

---

## 四、一个报告没给、但值得草稿自己决断的问题

报告 §B0 明确说"未找到官方对'为什么集中存储'的正面解释"，但 §A1 拼出了三条隐含立场：确定性路径是刻意的、cwd 是不可变身份、迁移难在"搬旧数据"而非"找新编码"。

这对草稿的**发布定位**有直接含义：**你这次不是在实现上游计划中的功能，而是在做一个上游明确放弃、社区用外部脚本自行解决的需求**（#4877 报告者最终用 400 行 TS 脚本 + `PI_CODING_AGENT_SESSION_DIR` 绕过）。这个定位决定了你的 README 应该怎么写——不是"pi 缺少的功能"，而是"**对上游明文语义的一次有边界的偏离，理由是批量场景下的可操作性缺口，且可回滚**"。诚实标注这一点，比假装它是"官方认同但未实现"更经得起追问。

---

## 总结：结合报告后，草稿需要动的清单

**必须改（影响正确性/可信度）：**
1. `verify` 增加"目标路径在 `sessions/` 直下一层 + 无软链中间层 + 目录名 == 新 cwd 编码"的硬规则（#12702/#11561/#7497）。
2. §1 边界加"与 `sessionDir` 项目级设置正交"一句，避免用户误解为竞品。
3. 增加一段"与上游明文语义的偏离声明"：`docs/sessions.md:16` + #11975 说 session 文件不改写，本工具改写 header；理由是批量场景可操作性缺口（#11583 用户拒绝官方手工路径），且可回滚。
4. `parentSession` 从表格一行升级为独立小节，带三态枚举 + golden test（报告确认这是上游从未处理的空白）。

**建议改（支撑性）：**
5. §7.2 测试矩阵加入 #4877 碰撞用例（`/a/b-c` vs `/a-b/c`）与 #9836 CJK 长路径 `ENAMETOOLONG` 用例。
6. §5.2 "只改 header"理由栏引用 opencode #23248 的路径级联替换灾难作为反例。
7. §9 "没有现成方案"替换为 #11583 的"用户对官方手工路径说不"原文。

**可以保留不动：**
- §2 副作用表（直接证据，未被报告推翻）。
- §5.4 artifact 策略（被 Codex #16280 双写反例支持）。
- §6.6 事务模型（报告未涉及，但工程约定与 pi-relay 一致）。
- 命名 `rehome`（报告未提冲突）。

报告对我上一轮"三件必改"里的第 1 条（parentSession）是加强，第 2 条（header 备份逐文件）没涉及、仍成立，第 3 条（活跃检测盲区前移）被 #12702 的历史 bug 加强了——不只是"未装插件的进程不可见"，还有"上游自己判定默认目录的逻辑出过错"。所以上一轮的三条必改，结合报告后是**四件**（加"目标路径位置硬约束"），不是缩减。

用户追加意见：一个更灵活的变通方案：我只做一个一次性工具，让这个新目录打开的时候，需要展示会话的时候，加一个钩子让他主动检索并呈列旧会话路径的内容——这个更小巧，可以根本不改写会话文件的存储，只改变交互终端搜索返回的结果——这个怎么样？


外部agent第三轮：这个方向比"接管运行时"轻得多，但有一个**决定成败的前提问题**必须先回答：**"展示会话时加钩子"这个钩子挂在哪里？** 如果 pi 没有官方提供的"会话列表查询"扩展点，那这个方案会从"更小巧"变成"又一次 patch 内部函数"。我按"钩子是否有官方挂载点"分三种情况说。

---

## 一、先核对：pi 有没有"会话列表/搜索"的官方扩展点

你的草稿 §5.1 已经记录了 pi 的发现语义——`SessionManager.list(cwd)`、`listAll()`、`findMostRecentSession()`、`/resume` 的 All/树视图（`session-selector.ts:196-212`）都是 **core 内部直接调 `fs`**。扩展面 hook 的是 `session_start`、`ctx.switchSession()`，**不是"给我一份会话列表"的查询接口**。

如果这个判断成立，那么：

- **挂不到官方 hook** → 你只能 patch `session-selector.ts` 或 `SessionManager.list/listAll` → 这就不是"不改存储、只改搜索返回"的轻量方案，而是**fork 一个 UI/查询层**，维护成本回到"接管"那一档，只是范围小一点。
- **挂得到官方 hook**（比如扩展 SDK 里有 `listSessions` 或命令注册）→ 那这个方案成立，而且非常干净。

**所以第一件事是：确认 pi 扩展 API 里有没有"向 `/resume` / 会话选择器注入候选"的官方入口。** 你在草稿 §2 引的 `pi-session-relocate` 是"单会话 `/migrate` 命令"，它能在会话内操作，但**它改的是当前会话的 header + 搬文件**，不是"给选择器加候选"。`pisesh`（报告 §C4）是外部 TUI，**它自己扫描 `~/.pi/agent/sessions/` 并按 cwd 过滤**——它是"另一个 UI"，不是"给 pi 原生选择器加钩子"。

**结论先行：如果 pi 没有官方查询钩子，这个方案不能以"钩子"形态存在，只能以"外部工具替代选择器"或"patch"形态存在。这两者的性质和你原草稿的"离线 CLI"完全不同。**

---

## 二、假设有官方钩子：这个方案的真正价值与三个硬伤

假设扩展 API 允许你往 `/resume` 的选择器注入候选（或注册一个 `/rehome-resume` 命令），方案成立。它的价值是明确的：

- **零改写**：会话文件、bucket、header 全部原样，`docs/sessions.md:16` 的"cwd 不可变"完全守住，不背离上游语义。
- **可逆/无状态**：钩子卸载即恢复原状，没有事务、没有回滚、没有 journal。
- **可打包**：旧会话仍在其原 bucket，只是"被一个钩子索引到了"。

但三个硬伤需要正视：

**1. "旧会话能列出来"和"旧会话能正确恢复"是两件事。** 你把旧会话列进 `/resume` 的候选，用户选中它，pi 会**用 header 里的旧 cwd 去运行**。如果旧 cwd 已经不存在（目录改名了），pi 的行为是 #11060/#11975 那条路：Continue（不记忆）/ Fork（新 ID + parentSession 指旧文件）/ Cancel。**钩子让旧会话"可见"，但选中后仍然走 fork 或 continue，不是"在新目录继续旧会话"**。用户期望的"带着会话去新目录"没有被满足——除非钩子还做"选中后用新 cwd 打开"的拦截，那又回到 patch 运行时。

**2. `listAll()` / exit resume hint / `-c` 这些**不是选择器 UI，它们直接调 `SessionManager`。** 钩子只改"选择器里显示什么"，改不了"`pi -c` 在 newdir 找不到旧会话"、"exit 时提示 `pi --session-dir ... --session <id>` 指旧路径"。要让这些一致，还是得 patch core。**"只改搜索结果"的边界比看起来更窄。**

**3. 第三方消费者不认钩子。** 报告 §C4 列的 `pisesh`、`pi-web`、`pi-agent-dashboard`、`pi-desktop` 全部**直接扫 `~/.pi/agent/sessions/<slug>/*.jsonl` 并按 cwd 过滤**。你的钩子只在 pi 原生选择器里生效，这些工具看到的仍是旧 cwd、旧 bucket——**跨工具的一致性没有解决**，只是把不一致从"磁盘"搬到了"不同 UI 之间"。

---

## 三、如果钩子不存在（更可能）：这个方案实际会退化成什么

如果 pi 没有官方查询钩子，你要实现"新目录打开时展示旧会话候选"，只有三条路：

**路 1：外部 TUI（像 pisesh 那样）**——你自己扫描 `sessions/`，按映射关系把"旧 cwd 的会话"在"新 cwd 的视图"里列出来，选中后调 `pi --session <id>` 打开。这是**可行的、零改写的**，但它不是"给 pi 加钩子"，是"**另一个入口**"。用户要记住"在这个目录用我的 TUI 而不是 `pi -r`"。这其实是报告 §C4 里 pisesh 已经做的事（它有 `p` 键 re-point cwd），你只是把它做成"目录迁移感知"的版本。**成本低、语义干净，但它是"替代入口"，不是"增强原生入口"。**

**路 2：patch `session-selector.ts` / `SessionManager`**——这是 fork 内部实现，回到"接管"那一档的维护成本，只是范围小。不推荐，理由同上一轮。

**路 3：symlink 兼容层**——在 `--newdir--/` 里放软链指向旧 bucket 的文件？但 #7497 明确 `listSessions` 用 `readdir({withFileTypes:true})` + `isDirectory()`，**软链目录被丢弃**；软链文件是否被 `*.jsonl` 通配符认到、header cwd 仍是旧路径会不会被 `filterCwd` 过滤掉——这两条都未验证，且 #11561/#12702 的 `usesDefaultSessionDir` 判定可能把这种混合布局误判。**软链是"看起来轻、实际踩上游三个已知坑"的方案**，不建议作为主路径。

---

## 四、我的建议

**这个方向的价值在于"零改写、守上游语义、可卸载"，值得保留；但它的正确形态取决于钩子是否存在，而我的判断是——pi 目前没有官方查询钩子，所以它更可能落地为"外部 TUI 替代入口"（路 1），而不是"给原生选择器加钩子"。**

具体建议：

1. **先花半天核对 pi 扩展 SDK**：有没有"向会话选择器/`/resume` 注入候选"或"注册列表命令"的官方 API。有 → 方案成立，做钩子；没有 → 走下面的路 1。

2. **走"外部 TUI + 迁移感知"形态**（路 1）：
   - 你自己扫描 `sessions/`，读 header 的 `cwd`，维护"old cwd → new cwd"的映射（来自用户给的映射文件或 `--from-root`）。
   - 当用户在新目录运行你的 TUI 时，**把"header cwd 属于映射旧路径"的会话列出来**，标为"来自旧路径，未迁移"。
   - 选中后：调 `pi --session <id>` 打开（pi 会按 header 旧 cwd 跑，走 Continue/Fork 官方路径），**或者**提示用户"这个会话仍归属旧路径，要真正迁移请用 rehome"。
   - **不改任何文件**，卸载即恢复。
   - 代价：用户要用你的 TUI 而不是 `pi -r`；跨工具（pisesh/pi-web）仍看到旧 cwd。这是**已知的、可接受的边界**，因为它守住了"不背离上游语义"。

3. **把"钩子"作为 Phase 2 的可选增强**：如果 pi 未来开放查询扩展点（报告 §A3 的 `SessionRepo` 可替换性方向），再把 TUI 逻辑挂进原生选择器。在此之前不 patch。

4. **明确区分"可见"与"可继续"**：在 TUI 里对"旧 cwd 会话"标注"选中后将按 pi 官方语义在旧路径运行 / 或 fork 到新目录"，不要承诺"带着会话去新目录"——那是 rehome（改写 header）才能做到的，而这个方案有意不做改写。**这个边界必须写在 UI 里，否则用户选中后发现还是旧路径，会认为工具坏了。**

---

## 五、一句话总结

**"钩子式只改搜索、不改存储"在理念上比"接管运行时"和"改写 header"都更守上游语义，但它能否成立取决于 pi 有没有官方查询扩展点——我的判断是没有，所以它实际会落地为"一个迁移感知的外部 TUI 入口"，而不是"给原生选择器加钩子"。这个形态值得做，成本低、可卸载、不碰文件；但你要接受它的两个边界：用户要用你的入口而不是 `pi -r`，且它只能"让旧会话可见"，不能"让旧会话在新目录继续"——后者仍然是 rehome 的职责。两者不是替代关系，是"可见层"与"迁移层"的分工。**
