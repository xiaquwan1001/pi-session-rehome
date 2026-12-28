# 开发流程（pi-session-rehome）

面向贡献者的简明操作手册：环境、目录职责、命令、测试约定、门禁、提交流程与复核分工。
设计与语义细节见 `docs/design.md` 与 `docs/design/` 归档，不在本文重复。

## 1. 环境要求

- Node.js **>= 22.19**（`package.json` 的 `engines` 字段；无 transpile/bundler）。
- **运行时依赖**：仅 `pi-session-jsonl`（`>=0.1.0`），用于只读解析会话头和尾部。源码检出后用 `npm install --no-package-lock` 安装；测试使用 `node:test`。
- **ESM**：`"type": "module"`，文件后缀统一 `.mjs`。
- 平台：Linux / macOS（MVP 目标；Windows 见 `docs/design.md` 的 Phase 3）。
- 不需要网络、不需要启动 `pi`、不加载任何 pi 插件。

## 2. 目录与模块职责

```
bin/pi-session-rehome.mjs   CLI 入口（薄壳，转调 lib/cli.mjs）
lib/
  cli.mjs              参数解析、命令分发（scan/plan/apply/verify/rollback/selftest）、help
  paths.mjs            路径归一化（词法 resolvePath / realpath canonPath）、isPathWithin、桶名编码
  header.mjs           session header 发现与 D1 JSON token 级 cwd/parentSession 改写扫描器
  mapping.mjs          映射解析（--from/--to、--from-root/--to-root、--map JSON/TSV）与链/环/重叠校验
  scan.mjs             只读盘点 sessions 树、mismatch 分组、孤儿/transcript/artifacts 分类
  preflight.mjs        活跃性信号采集（/proc、mailbox、state/auto、integrity 指针、hub、pi-web、pan-sync、freshness）
  plan.mjs             只读迁移计划（plan/v2）与 planChecksum 规范化输入
  doctor.mjs           `scan --doctor` 面板（路径/磁盘/锁/journal/活跃性/state-auto 清单）
  apply.mjs            事务式迁移（默认 dry-run；--yes 才写）、漂移检查、写阶段自动回滚
  verify.mjs           只读 V1-V6 校验（exit 0/7）
  rollback.mjs         `rollback --tx <id>` 三态（clean / append-only / refuse）与 E1 字节区间恢复
  tx.mjs               事务目录布局、WAL journal、六分支 recover 决策表
  lock.mjs             基于 sessionsDir 哈希的锁目录、跨 state-dir 共享锁、死锁回收
  fsutil.mjs           原子写（tmp+fsync+rename）、磁盘空间、软链/越界安全检查
  snapshot.mjs         只读树快照（sha256+mtime）与增量对比，用于零写入断言与漂移检测
  selftest.mjs         隐藏 dev/CI 命令的自检 harness（仅 mkdtemp 临时目录）
  selftest-fixtures.mjs selftest 使用的合成 fixtures 构造器
test/                  node:test 测试套件 + helpers.mjs 公共夹具
scripts/
  check-hardcode.mjs   零硬编码门禁（含 .gz 解压扫描）
  check-pack.mjs       发布包门禁（真实 npm pack 解包、文件白名单 + 解包内容零硬编码）
  gate.sh              一次性总门禁（check-hardcode + check-pack + node --test + selftest + 阴性对照 + SKIP 自证）
docs/
  design.md            实现摘要（MVP-0/MVP-1 范围、F1-F4、已知内部取舍）
  design/              设计稿与审计归档（README.md 列出原始来源与 sha256）
  development.md       本文
```

## 3. 常用命令（均可直接运行）

```bash
# 环境检查
node --version

# 单元/集成测试（node:test，全部走 mkdtemp 夹具；gate 会递归发现 test/**/*.test.mjs）
node --test test/*.test.mjs

# 自检（隐藏的 dev/CI 命令，仅临时目录）
node bin/pi-session-rehome.mjs selftest

# 一键总门禁（推荐提交前必跑；输出 GREEN / RED）
bash scripts/gate.sh

# 零硬编码门禁（默认扫描全仓；也可指定单个文件/目录）
node scripts/check-hardcode.mjs
node scripts/check-hardcode.mjs docs/development.md

# 阴性对照与 SKIP 自证（gate 内部会跑；单独调试时）
node bin/pi-session-rehome.mjs selftest --inject-bad     # 必须非零退出并打印 FAIL
node bin/pi-session-rehome.mjs selftest --inject-skip    # 必须打印 SKIP 且非零退出
```

CLI smoke（全隔离，不触碰真实 `~/.pi/agent`，可整段复制）：

```bash
tmp="$(mktemp -d)"
mkdir -p "$tmp/agent/sessions" "$tmp/home"
export HOME="$tmp/home" PI_MAILBOX_DIR="$tmp/mailbox" PI_AUTO_AGENT_STATE="$tmp/auto"

node bin/pi-session-rehome.mjs --version
node bin/pi-session-rehome.mjs --help
node bin/pi-session-rehome.mjs --help --all

node bin/pi-session-rehome.mjs scan --json \
  --agent-dir "$tmp/agent" --sessions-dir "$tmp/agent/sessions"

node bin/pi-session-rehome.mjs scan --doctor --json \
  --agent-dir "$tmp/agent" --sessions-dir "$tmp/agent/sessions" \
  --state-dir "$tmp/state" \
  --proc-dir "$tmp/no-proc" --hub-dir "$tmp/no-hub" \
  --pi-web-dir "$tmp/no-web" --pan-sync-dir "$tmp/no-pan"

node bin/pi-session-rehome.mjs plan --json \
  --agent-dir "$tmp/agent" --sessions-dir "$tmp/agent/sessions" \
  --state-dir "$tmp/state" \
  --proc-dir "$tmp/no-proc" --hub-dir "$tmp/no-hub" \
  --pi-web-dir "$tmp/no-web" --pan-sync-dir "$tmp/no-pan" \
  --from "$tmp/old-app" --to "$tmp/new-app"

rm -rf "$tmp"
```

真实迁移的完整流程（plan 保存 -> dry-run -> `--yes` -> verify -> rollback）见 `README.md`
的 Apply / verify / rollback 小节；本仓库开发过程中不要对真实 `~/.pi/agent` 执行 `apply --yes`。

## 4. 测试约定

- 框架：`node:test` + `node:assert/strict`，文件命名 `test/<主题>.test.mjs`。
- **绝不读写真实 `~/.pi/agent`**：所有测试自建 `mkdtempSync` 夹具；需要 HOME 相关路径时设假
  HOME 或 `PI_MAILBOX_DIR`。`test/helpers.mjs` 负责：
  - `cleanEnv()` 清掉 `PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`、`PI_MAILBOX_DIR`、
    `PI_AUTO_AGENT_STATE`、`XDG_STATE_HOME` 以及 `PI_SESSION_REHOME_*` 等环境变量，避免本机污染；
  - `runCli(args, { env, cwd })` 以干净环境 spawn CLI；
  - `isolatedArgs(fixture)` / `quietLivenessArgs(fixture)` / `migrateArgs(fixture, extra)` 显式传入
    隔离的 `--agent-dir/--sessions-dir/--state-dir/--proc-dir/--hub-dir/--pi-web-dir/--pan-sync-dir`；
  - `buildMigrateFixture(root, options)` 构造含字节级保真陷阱（20 位整数、`\u` 转义、嵌套
    `cwd` 陷阱、CRLF、末尾无换行）的迁移夹具。
- 活跃性相关用例必须传隔离的 `--proc-dir/--hub-dir/--pi-web-dir/--pan-sync-dir`（通常指向
  不存在的 `no-*` 目录）与假 HOME，确保不依赖本机运行中的 pi 进程。
- **门禁发现与零硬编码**：`gate.sh` 用 `find test -name '*.test.mjs'` 递归发现用例（子目录/命名
  错误不会静默漏跑）；`check-hardcode.mjs` 遇到读不出/损坏（含 `.gz` 解压失败）的文件计为失败，
  不再静默 skip。新增边界/漏洞修复必须补 `test/regression-edge.test.mjs` 或对应主题的回归用例。
- **SKIP 不算绿**：`gate.sh` 以 TAP 摘要严格判定——`# pass` 必须 > 0，且 `# fail 0`、
  `# skipped 0`、`# cancelled 0`、`# todo 0`；selftest 输出出现 `SKIP ` 行即视为红。
  空夹具场景必须显式归类为 `SKIP`，不得静默 PASS（见 `lib/selftest.mjs` 的
  `empty-fixture-is-skipped-not-passed` 检查）。
- **阴性对照（negative control）**：
  - `selftest --inject-bad` 会注入一个故意错误的断言，必须非零退出并打印 `FAIL `；
  - `selftest --inject-skip` 会注入一个 `SKIP`，必须非零退出、打印 `SKIP ` 且不打印全通过摘要；
  - `test/negative-control.test.mjs` 另外验证“篡改非 header 字节 / plan 字段”会被
    `sourceSha256`/`nonHeaderSha256`/`planChecksum`/快照检出。
- **fixture 不可变快照**：只读命令（`scan`/`plan`/`scan --doctor`/`selftest`/`apply` 默认 dry-run）
  在调用前后用 `snapshotTree` + `diffSnapshots`（`lib/snapshot.mjs`）断言零变更；`selftest` 末尾
  的 `fixture-immutability-snapshot` 检查整个夹具树 sha256+mtime 不变。
- 新增/修复缺陷时补**回归用例**，并尽量回放旧实现确认新用例曾为红（提交 Evidence 里写明）。
- 时间元数据断言必须显式用 `utimesSync` 把夹具设成固定的远古时间再跑，不能依赖 `now`；
  断言口径用 `Math.round(statSync(p).mtimeMs)`。`test/negative-control.test.mjs` 有
  “未保留 mtime 的 copyFileSync 必被比较器拒绝”的阴性对照。

## 5. 零硬编码门禁

`scripts/check-hardcode.mjs` 以真实 OS 账户身份（非 `$HOME`）扫描全仓文本文件与 `.gz` 解压内容，命中即 exit 1：

- 禁止本机用户名与真实 home 绝对路径；
- 禁止 IPv4 literal（形如 `a.b.c.d` 的四段数字也可疑，测试里用 `localhost` 占位或假目录替代）；
- 文档/注释中的路径示例统一用占位符 `<user>`（如 `/home/<user>`、`<tmp>`）或仓库相对路径；
- 通用账户名（`node`、`user`、`runner`、`ci`、`home` 等）被显式过滤不会误报，但真实本地标识符会被拦。

发布包门禁 `scripts/check-pack.mjs` 会真实执行 `npm pack`，解包后检查文件白名单（禁止 `docs/sessions/`、
`docs/design/` 与任何 `.gz/.jsonl/.tgz/.zip`）并对解包内容再跑一次 `check-hardcode`；
因此只有 `package.json` 的 `files` 与真实 tarball 都干净才算通过。

提交前自检：

```bash
node scripts/check-hardcode.mjs
node scripts/check-hardcode.mjs docs/development.md   # 只查单文件
node scripts/check-pack.mjs                           # 真实 tarball 白名单 + 内容扫描
# 期望输出：check-hardcode: clean (...)
```

## 6. 改动流程

1. **先查设计**：涉及语义/安全边界/路径规则/退出码的改动，先读 `docs/design.md`；跨模块或
   有争议的设计问题先看 `docs/design/` 归档（`v3.md`、`review.md`、`audit-cross-review.md`），
   必要时在复核轮更新设计摘要，不要凭感觉改契约。
2. **小步提交**：一个提交只做一件连贯的事。提交信息用 `type(scope): 摘要`，
   如 `fix(apply): ...`、`feat(audit): ...`、`docs(design): ...`；scope 通常对应模块名。
3. **门禁全绿再提交**：

   ```bash
   bash scripts/gate.sh        # 必须输出 GREEN
   node scripts/check-hardcode.mjs
   ```

   任何 `FAIL`/`SKIP`/非零退出/skipped/todo/cancelled 都算红，不允许“先红后修”提交。
4. **提交 body 记录事实**（若适用，按团队约定写 trailer，参考近期 `git log` 格式）：

   ```
   Progress: 改了什么、为什么（按修复项编号列出）
   Evidence: 新增/更新了哪些测试与文档，旧实现回放为何为红，check-hardcode 输出
   Verify: 实际执行过的验证命令与结果（如 gate GREEN，node --test N pass / 0 fail / 0 skipped）
   Status: done（或 ready-for-review）
   Task: 一句话任务标题
   ```

   只写实际跑过的命令与真实结果，不写未验证的断言。
5. **不留脏工作区**：提交前确认 `git status --short` 干净；仅提交与本任务相关的文件，
   不要顺手改无关文档/代码。

## 7. 子代理分工与 reviewer 复核约定

- **主代理**负责编排、决策、最终验收与后续任务派发；子代理负责单点执行，不在任务外扩展范围。
- **分工按职责拆**：
  - 实现类子代理：只改任务指定的文件集合，改完跑对应测试与 `check-hardcode`；
  - 探查/审计类子代理：只读，产出带路径与行号的结论；
  - 复核（reviewer）子代理：只读审查，按 `P0/P1/P2` 分级列出缺陷，附复现方式与期望行为，
    不直接改代码。
- **复核轮必须闭环**：每条 P0/P1/P2 都要有对应改动或明确的“不修 + 理由”；修复后补回归用例，
  并在提交 Evidence 中写明旧实现回放为红。复核结论与独立审计材料归档进 `docs/design/`。
- **交付物格式**：子代理返回应包含改动文件列表、可执行的验证命令与实际结果、剩余风险；
  不在文档中记录具体模型名或本机账户信息（遵守第 5 节零硬编码门禁）。

## 8. 事故记录

### 2026-12-24 本地仓库被发布后清理命令删除

- **经过**：v0.1.0 发布到 npm、推送到 GitHub 与 USTC GitLab 后，发布清理命令在
  `2026-12-24T04:33:15Z` 执行 `tar -czf /tmp/pi-session-rehome-local-*.tar.gz pi-session-rehome`
  后紧接 `rm -rf pi-session-rehome`（原意是“移除本地包，只保留 npm 部署”）。当时 agent 会话的
  cwd 就在该目录内，删除后后续 shell 调用报 `getcwd() failed` / `Working directory does not exist`。
- **结论**：不是发布前检查（`scripts/gate.sh` / `scripts/check-pack.mjs`）误删；是显式清理命令
  按预期执行。目录未进入外层 `agent-utility` 的 git 索引，但独立 git 仓已推远端且保留备份，
  无数据丢失。
- **恢复**：`tar -xzf /tmp/pi-session-rehome-local-20261224-123315.tar.gz` 解回当时布局的
  `pi-related/pi-packages/pi-session-rehome`（现 `~/agent-utility/npm-packages/pi-session-rehome`），`git status` 干净、HEAD `c70b85d`；
  npm 全局包 `pi-session-rehome@0.1.0` 同时保留。
- **改进**：清理命令中执行 `rm -rf` 前先 `cd` 到父目录或工作区外并断言目标存在；不要在会话
  cwd 位于待删目录时执行删除。发布清理只删除明确的本地检出，不删除 `~/.local/state/pi-session-rehome`。
