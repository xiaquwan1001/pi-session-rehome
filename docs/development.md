# 开发与验证

在源码仓按 [package.json](../package.json) 的 Node 版本准备依赖（`npm install --no-package-lock`）。迁移流程和风险见 [README](../README.md)，事务设计见[设计摘要](design.md)。

## 运行检查

`npm run gate` 在本机执行[完整检查](../scripts/gate.sh)，无需启动 Pi 或联网。测试中没有用例通过、出现跳过或阴性对照未能检出错误，都不算通过。定位失败可单跑：

```bash
node --test test/cli.test.mjs    # 替换为相关的 *.test.mjs
npm run selftest                 # 临时目录里的 CLI 自检
npm run check:hardcode           # 本机路径、用户名、IP 等（含压缩内容）
npm run check:pack               # 打包后核对文件范围和解包内容
```

## 写回归用例

- 测试只操作临时夹具，不在真实会话目录试迁移。[公共夹具](../test/helpers.mjs)提供隔离的 CLI、路径及活跃性参数；配合临时 HOME，避免读取本机的进程、信箱或服务状态。
- 只读操作用[快照对比](../lib/snapshot.mjs)检查内容和时间戳。测时间保真时先用 `utimesSync` 固定旧时间，按毫秒取整比较。篡改检测见[阴性对照](../test/negative-control.test.mjs)。
- 清理范围限于本次创建的临时目录，不含源码检出、当前工作目录或用户的迁移状态。
