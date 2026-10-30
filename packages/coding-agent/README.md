# pi-coding-agent

本 fork 的 CLI / 会话 / 扩展入口。从源码跑、装本机 `pi` 的步骤见仓库根 `README.md`。

扩展与 agent loop 入口未改；本机扩展仍从 `~/.pi/agent/extensions/` 加载。

```bash
pnpm install
./scripts/pi-test.sh --version
pnpm build:offline
./scripts/install-global.sh
```

`pnpm check` 只跑 `tsc --noEmit`。
