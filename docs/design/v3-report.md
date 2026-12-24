# 报告：pi-session-rehome 设计稿 v3 补完（供外部复核）

> 状态：**只读设计文档补完**；未实现代码、未提交、未修改任何仓库文件、未触碰 `~/.pi/agent`。仅写入 `/tmp/pi-session-rehome-design-v3.md` 与本报告。
> v3 设计稿：`/tmp/pi-session-rehome-design-v3.md`（1015 行，sha256 `cd563599458d53f1deb4a493fc409e40ff41b5042b4055a927558faf0e4252f6`）
> v2 基线：`/tmp/pi-session-rehome-design-v2.md`（915 行，sha256 `81a1f5bced5c3c5911f5f8c680153aabb609ac7a0f005fe360748a0cdc42abaf`）
> 核对基线：本地 pi 源码 `~/agent-utility/pi-related/pi-upstream` @ `3c8a2cc`（`@earendil-works/pi-coding-agent` 1.7.0）；本机只读快照沿用 reviewer 2026-12-23 数据（本次未重新扫描 `~/.pi/agent`）。

---

## 1. 一句话结论

v3 在 v2 基础上把评审指出的 **4 个 P0 规则缺口**与 **8 个 P1/P2 项**全部落成可执行的契约与验收用例（D1–D12），不改变 R13–R16 已拍板决策，**可以进入实现**；建议外部复核只针对 §4 的复核清单逐项签字。

复核证据（本次实查，非引用）：
- `session-manager.ts:41` `CURRENT_SESSION_VERSION = 3`；`:592` `getDefaultSessionDirPath` 未导出；`:610` `MAX_SESSION_HEADER_SCAN_BYTES = 1 MiB`；`:673` `appendFileSync(resolvedFilePath,"\n")`；`:1817/:1903/:1934` `filterCwd` 规则：**5/5 与设计稿锚点一致**。
- `docs/sessions.md:16` 原文「Each session records the working directory it was created in and never changes it.」与 §1.3 偏离声明一致。
- v3 新增/修改的章节、冲突类、verify 规则、验收行已做 grep 自查（见 §3）。

---

## 2. v2→v3 逐项闭合表

| 项 | 级别 | v2 问题 | v3 闭合方式（章节） | 验收用例（§8.2） | 状态 |
|---|---|---|---|---|---|
| D1 | P0 | header 字段级替换仍「二选一」；裸文本搜索会被嵌套同名键/重复键/转义键打穿 | §5.1/§5.2 写死 JSON token 级扫描器：只认顶层对象键，记录 `cwd`/`parentSession` 值字节区间；重复/转义键 `header-key-ambiguous` skip；缺 cwd 报 `missing-header-cwd`；CRLF/前导空坏行/无尾换行进 golden | `header token 解析（D1）` | 闭合 |
| D2 | P0 | 伴随目录事务粒度不闭环；recover 缺 `commit-file → commit-companion` 断点；bucket 级 artifacts 不在 journal/rollback | §5.4 + §6.6：伴随/artifacts 先同目录 staging，再单条 `commit-companion`/`commit-artifacts`；recover 判决表补 2 个断点；新增 `target-companion-exists`；rollback 覆盖伴随/嵌套/artifacts | `伴随目录事务（D2）`、`verify V4/V6（D8）` | 闭合 |
| D3 | P0 | 锁在 `state/`，不同 `--state-dir` 操作同一 `sessions/` 互不可见 | §6.7：锁目录按 `sha256(canonical(sessionsDir)).slice(0,16)` 派生；校验 agentDir/sessionsDir 一致性（不一致需 `--allow-mismatched-dirs`） | `锁作用域（D3）` | 闭合 |
| D4 | P0 | append 回滚写「只换第一行」，与 header 不在第一行冲突；keep-source 回滚来源未定；`tx/` 无清理 | §6.3 + §6.6：journal 记录 `headerByteStart/headerByteEnd`，append 回滚按区间替换；`sources/` pristine 优先；新增 `--prune-tx`/`--prune-sources` 与 `scan --doctor` 用量报告 | `rollback 字节区间（D4）` | 闭合 |
| D5 | P1 | 映射链/环未拒绝 | §6.2 + §6.8：A→B + B→C 或 A→B→A 报 `mapping-chain-ambiguous` exit 3，不隐式链式生效 | `映射链/环（D5）` | 闭合 |
| D6 | P1 | `--mode copy` 同 sessionId 双份副作用未写 | §6.3 + §6.8 + §6.9：`copy-mode-duplicate-id` 警告；V4 的 copy 分支显式豁免并警告 | `copy 模式（D6）` | 闭合 |
| D7 | P1 | plan 缺 `sourceSize/sourceMtime`，`apply --plan` 漂移校验无基准 | §6.4：schema 升 `plan/v2`，items 与 checksum canonical 输入加入 `sourceSize/sourceMtimeMs` | `plan 漂移基准（D7）` | 闭合 |
| D8 | P1 | V4 只查源 bucket 同名文件；无伴随/嵌套完整性检查 | §6.9：V4 改为整个 `sessions/` 同 sessionId 不得双份；新增 V6 校验伴随目录/嵌套 header/artifacts | `verify V4/V6（D8）` | 闭合 |
| D9 | P1 | `/proc` 扫描前缀口径与 macOS 无 `/proc` 盲区未写 | §6.7：按 `--from-root` 分隔符边界判前缀；`cmdline` 同时匹配 `--session <id>`/`<path>`/`--session=<v>`；无 `/proc` 写入 blindSpots | `进程扫描（D9）` | 闭合 |
| D10 | P1 | 自定义 sessionDir opt-in 名称两处不一致 | §5.6/§6.3 统一为 `--rewrite-custom-session-dir-headers` | 文档自查 | 闭合 |
| D11 | P1 | 验收缺阴性对照，可能假绿 | §8.2 + §8.3：注入坏值必红、空夹具 SKIP 不得 PASS | `阴性对照/自证（D11）` | 闭合 |
| D12 | P2 | `--include-bad` 无排期；路径安全/权限未提 | §6.2 目标必须在 sessionsDir 内、拒绝跟随 symlink；§6.9/§8.2 保留 mode；§9.1 `--include-bad` 归 Phase 2 | `路径安全/元数据（D12）` | 闭合 |

### 2.1 v3 二次复议补完（E1–E6）

| 项 | 复议点 | v3 补完（章节） | 验收/观察 | 状态 |
|---|---|---|---|---|
| E1 | append 回滚前导字节+追写字节顺移缺专门 golden | §6.6 区间语义写死为「目标文件中新 header 行区间」，回滚替换回 origHeaderBytes 并顺移追写；§8.2 新增专用用例 `rollback 字节区间/顺移（D4/E1）` | 迁移后追加 N 字节再 append 回滚：前导+原 header 恢复、追写不丢、长度 = 原长 + N | 闭合 |
| E2 | already-migrated 反推 moveMap 来源不可审计 | §5.2.1 定义 `moveMapSource: mapping-derived\|scanned-target`；§6.4 item 输出字段；§6.5 写明反推失败报 `already-migrated-unresolved-parent` | plan 输出可审计每条 already-migrated 的来源 | 闭合 |
| E3 | apply 只校验文件漂移，未重扫 plan 后新启动的 pi | §6.6 流程步骤 2 + §6.7 第 12 项：apply 获锁后、写第一个 `.tmp` 前强制重跑 `/proc` 扫描 + 新鲜度 + 指针重读，命中 exit 5 打印 pid/cwd/cmdline | `apply 前重扫`（并入锁/并发与 liveness 夹具） | 闭合 |
| E4 | 夹具可测 vs 只能灰度观察未区分，存在文档先于验证循环 | §8.2 增加分类说明（D1/D5/D7/D8/D11/E1/E2/E3/E5 夹具可测；D2/D3/D4/D12 灰度观察）；§8.3 新增灰度观察表 | 灰度记录 tx journal 断点/锁/空间/权限观察项 | 闭合 |
| E5 | `--include-bad` 仍在 MVP 选项块；copy 确认时点未写死 | §6.3 Phase 2 注加入 `--include-bad`（标 `(Phase 2)`）；§6.8 `copy-mode-duplicate-id` 写明 plan 阶段显式展示确认，apply `--yes` 不能替代 | `copy 模式（D6）` 断言 plan 展示；help 自查 | 闭合 |
| E6 | selftest 离线通过 vs CI 可选 job 阻塞关系未明确 | §8.3 第 1 条明确：selftest 离线必须全绿（发布阻塞）；CI 对拍 job 可选增强、失败不阻塞发布但 PR 可见 | 验收门槛自查 | 闭合 |

---

### 2.2 独立审计交叉纳入（F1–F4，2026-12-24）

来源 `pi-plugins/plugin-audit-20261224/` 只读分析（当前 `pi-plugins/self@3c0d48e`）。只纳入影响 rehome 正确性的 4 项，不引入插件依赖、不改插件：

| 项 | 内容 | 落地 |
|---|---|---|
| F1 | mailbox 根解析应为 `PI_MAILBOX_DIR` > `~/.pi/agent/mailbox`，默认不跟 `PI_CODING_AGENT_DIR`；否则自定义 agent-dir 时漏检 presence | §0.5、§5.5、§6.7、§8.2（待实现批次落地代码） |
| F2 | `state/auto` 根支持 `PI_AUTO_AGENT_STATE`；补 `timers/bg/waiting` 子目录与 `audit.log/boot-consumed/boot-done` 清单；`next` marker 迁移后 orphan 只报告 | §0.5、§5.5、§6.7、§8.2（待实现批次落地代码） |
| F3 | 修正过时引用：`pi-taskboard/pump.mjs` → `pi-peer-agent/src/state.mjs`；`task_members` 历史遗留；`state/auto` 清单补全 | §0.5、§5.5（文档已改） |
| F4 | 真实 integrity 布局 `.lock/`、`lock-steals.log`、claim 名、viewer/follower 非写者；保持保守阻断并写入文档、补夹具 | §0.5、§5.5、§6.7、§8.2、README（待实现批次） |

拒绝项：不让 rehome import/依赖 `pi-auto-core`/registry/plugin-kit；不在 rehome 任务改 pi-plugins；不把审计 `3d1a038` 历史账本 BLOCK 当 rehome 阻塞；不把 rehome 做成插件。

---

## 3. v3 自查命令与结果（供复核者复跑）

```bash
# 1) 设计稿完整性
sha256sum /tmp/pi-session-rehome-design-v3.md
wc -l /tmp/pi-session-rehome-design-v3.md

# 2) 关键修订是否在稿内（应全部命中）
grep -n "plan/v2\|V6\|mapping-chain-ambiguous\|header-key-ambiguous\|missing-header-cwd\|prune-tx\|headerByteStart\|sessionsDirHash\|copy-mode-duplicate-id\|target-companion-exists\|阴性对照\|moveMapSource\|mapping-derived\|灰度观察表\|顺移" /tmp/pi-session-rehome-design-v3.md

# 3) 源码锚点复核（本地 pi-upstream）
cd ~/agent-utility/pi-related/pi-upstream
grep -n "CURRENT_SESSION_VERSION = 3\|function getDefaultSessionDirPath\|MAX_SESSION_HEADER_SCAN_BYTES = \|appendFileSync(resolvedFilePath" packages/coding-agent/src/core/session-manager.ts
grep -n "never changes it" packages/coding-agent/docs/sessions.md
```

本次实测结果：
- v3 共 **1015 行**（v2 915 行，+100 行），sha256 见页眉。
- 关键修订 grep 全部命中（`plan/v2`、`V6`、`mapping-chain-ambiguous`、`header-key-ambiguous`、`missing-header-cwd`、`prune-tx`、`headerByteStart`、`sessionsDirHash`、`copy-mode-duplicate-id`、`target-companion-exists`、阴性对照，以及 E 组的 `moveMapSource`/`mapping-derived`/`灰度观察表`/`顺移`）。
- 源码锚点 5/5 命中（见 §1）。

---

## 4. 外部复核清单（逐项签字）

请外部复核者只检查以下 10 条，避免重复读全文：

1. **D1 token 扫描器契约**（§5.2）：是否同意「只认顶层对象键值区间 + 重复/转义键 skip」；是否认可 `nonHeaderHash = header 行结束之后的字节` 定义能覆盖前导空/坏行。
2. **D2 journal 事件与 recover 判决表**（§6.6）：staging 命名、`commit-companion`/`commit-artifacts` 断点恢复是否有遗漏状态（特别是跨 FS 部分 staging）。
3. **D3 锁作用域**（§6.7）：按 `sha256(canonical(sessionsDir))` 派生 + `--allow-mismatched-dirs` 是否符合实际多 state/多用户使用。
4. **D4/E1 rollback 字节区间与顺移**（§6.6/§8.2）：`headerByteStart/headerByteEnd` 已写死为「apply 写入的目标文件中新 header 行的字节区间」；回滚时把该区间替换回 `origHeaderBytes` 并顺移保留追写字节；请复核区间语义、`writtenSize` 前缀判据与 E1 golden 断言（长度 = 原长 + N）是否自洽。
5. **D5 映射链/环**（§6.2）：拒绝而非自动合并是否满足用户批量场景。
6. **D6 copy 模式**（§6.3/§6.9）：V4 豁免 + 显式警告是否够。
7. **D7 plan schema v2**（§6.4）：`sourceMtimeMs` 纳入 checksum 是否会造成「仅 mtime 变动就 checksum 变」的预期行为（是设计意图：任何漂移都要重 plan）。
8. **D8 V6**（§6.9）：伴随目录/嵌套/artifacts 完整性判据是否与 §5.3/§5.4 一致。
9. **D9 macOS 盲区**（§6.7）：在无 `/proc` 平台是否接受「仅靠指针+新鲜度」的覆盖。
10. **D11 阴性对照**（§8.3）：判据是否满足项目「注入坏值必红、空夹具 SKIP 不得 PASS」硬规则。
11. **E2 moveMapSource**（§5.2.1/§6.4/§6.5）：`mapping-derived` vs `scanned-target` 的来源划分与反推失败降级是否可审计且不改变行为。
12. **E3 apply 前重扫**（§6.7 第 12 项）：获锁后/首个 `.tmp` 前重跑 `/proc`+新鲜度+指针是否符合真实竞态窗口。
13. **E4 夹具 vs 灰度分类**（§8.2/§8.3）：D2/D3/D4/D12 列灰度观察项、其余列夹具可测是否合理；灰度观察表字段是否够记录。
14. **E5/E6 边界**（§6.3/§6.8/§8.3）：`--include-bad` 标 Phase 2、copy 确认在 plan 阶段、CI 可选 job 不阻塞 selftest 是否写清。

---

## 5. 仍留给实现期的未决点（非设计空洞，已标注）

- `headerByteStart/headerByteEnd` 记录的是**目标写入文件中新 header 行的区间**（已写死）；apply 阶段需用写入侧 spool 定位，需在 selftest 夹具中断言追加后区间仍正确。
- `--prune-tx` 默认值（20 个 / 30 天）为建议值，可在实现前调整。
- `--yes` 是否在 MVP-1 强制：v3 仍按 v2 建议强制（防误触）。
- 真机灰度授权与时间窗由用户显式决定（Phase 3）。
- `--keep-source` 落 `sources/` 与 `--backup copy` 的空间峰值需在 `doctor` 首次真实迁移前实测校准。

---

## 6. 与 v2 的关系声明

- v3 **不推翻** v2 中 R1–R16 的任何决策；所有 v2 已接受的 reviewer 条目保留原编号，新增修订统一编号 D1–D12，并在 v3 §0.3 有映射表。
- v3 仅改 `/tmp/pi-session-rehome-design-v3.md` 与本报告；v2 文件保持原样（sha256 `81a1f5b...`）以便外部 diff 复核。
- 未修改 `pi-plugins` / `pi-packages` / `~/.pi/agent` 任何文件。
