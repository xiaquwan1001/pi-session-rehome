# Changelog

版本号与 `package.json` 同步；发布点对应 git tag `v<version>`。

## 0.2.6 — 2027-01-02

- 中断恢复先核对整笔事务的源、目标、暂存与隔离内容。证据不足或出现意外改动时保留现场，返回 `recover-cannot-decide`（退出码 6），避免凭提交日志误删唯一副本。见[中断恢复](README.md#apply--verify--rollback-usage-mvp-1)。

## 0.2.5 — 2027-01-02

- 迁移预检不再因其他目录的 `pi --resume`、项目中的普通 shell、只读查看指针或目录已消失的启动项而退出 5。命中写者和目标会话仍阻断。

## 0.2.4 — 2026-12-29

- 提交目标后先在同目录隔离源文件及目录，校验内容再删除。发现追加、新文件或路径被重建时保留两端，记录事务并拒绝破坏性回滚。恢复分支不删除原路径后来出现的文件。
- 更正备份选项与回滚窗口提示。迁移前仍须停写：旧文件描述符可在最后一次校验后继续写入。
- 打包门兼容 npm 12 的按包名索引清单及旧版单元素数组，保留真实解包扫描。

## 0.2.3 — 2026-12-28

- 映射校验更严格：TSV 行先按 tab 切列再 trim（前导 tab 不再吞掉空 source），空 source/target、多余列、非字符串 mode、含 NUL 的路径按用法/映射错误拒绝。
- 拒绝歧义/非幂等映射：subtree 映射在祖先与后代之间双向拒绝，子树的整个输出范围与其他映射 source 求交，不再只比对字面路径；overlapping/chain 仍以退出码 3 拒绝。
- 只读文件保护：复制目标文件与其时间戳/fsync、以及回滚恢复临时文件均以只读方式打开，不再因文件已被设为只读而失败。
- 回滚边界收紧：回滚临时文件名改用随机 UUID；校验 header 时只哈希 apply 实际写入的字节范围，并拒绝「长度相同但字节被移动/替换」的情况；追加内容不是以 LF 开头时也不会误覆盖后面更早的完整 header。
- 新增 `test/rollback.test.mjs` 等回归用例，覆盖上述拒绝与保护路径。

## 0.2.2 — 2026-12-28

- 只读会话 header/tail 解析迁移到同生态零依赖库 `pi-session-jsonl`（唯一运行时依赖 `>=0.1.0`），删除 `lib/header.mjs` 中约 300 行内联解析实现。
- `plan` 复用共享解析结果，行为与错误语义保持不变。

## 0.2.1 — 2026-12-27

- 边界加固：锁不再按租期抢占同机活跃持有者，补 holder-missing 的 mkdir/写竞态宽限；失败的 holder 写入不再递归删除他人的锁。
- 事务/回滚：未完成事务按 `sessionsDir` 过滤、空 journal 事务隔离、回滚前校验 source/target 并复核 header 哈希、检测未完成回滚。
- plan/header：header `cwd` 必须为绝对路径；planChecksum 覆盖 mode、写入目标、伴随/嵌套 manifest、阻塞冲突、产物与目标快照；修复 UTF-8 跨块解码。
- preflight/doctor/snapshot/verify/CLI/门禁多处修复，新增 `test/regression-edge.test.mjs`（12 条防回归用例）。

## 0.2.0 — 2026-12-25

- 残差伴随目录处理扩展：可 opt-in 采纳孤儿伴随目录，改写嵌套 `parentSession`/`cwd`。
- `MVP-b`：嵌套 header 原地改写事务（journal / recover / rollback），`apply` 支持嵌套原地改写。
- rename 阶段一：目标 cwd 存活判断、bucket 合并提示（advisory）与决策文档。
- preflight 精细化：存活信号证据更细，为嵌套/伴随场景提供更明确的计划输出。
