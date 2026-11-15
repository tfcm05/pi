# pi（本地精简 fork）

Pi 1.4.0 的本地源码 fork。只保留 **CLI 循环 + 扩展 API**：从源码跑 `pi`，扩展照常加载。

## 包

| 包 | 作用 |
| --- | --- |
| `pi-coding-agent` | CLI / 会话 / 扩展入口 |
| `pi-agent-core` | agent loop |
| `pi-ai` | 模型 API |
| `pi-tui` | 终端 UI |
| `pi-mcp` | MCP 客户端 |
| `pi-codemode` | 代码模式运行时 |
| `pi-telemetry` | `pi-ai` 的可选 span 契约（默认 noop） |

## 已裁剪

- 商业接线：Radius 登录/分享/目录、pi.dev 自更新、安装遥测、归因、`/bug`、`/share`（GitHub gist）。`pi update` 无目标、`--self`、`--all`、`--force` 已删。`pi-ai` 仍保留 `radiusProvider` 库实现，但已从 `builtinProviders()` / CLI 拿掉
- 非 CLI 运行时：`packages/chord`、`packages/durable`、`packages/env`、`packages/evals`
- 上游仓务：`.github`、`.husky`、Nix/flake、发布/模型目录脚本、contributor 门禁文档
- 文档与示例：各包 `examples`（含 doom）
- HTML 导出：`export-html` 与 `--export` / RPC `export_html`
- Bedrock/AWS 与多余 provider：只留 openai、anthropic、qwen/xiaomi 的 CN token-plan

各包 README 只保留本 fork 仍用到的接口说明，不含上游商业/发布/示例长文。

## 从源码开发

```bash
cd /path/to/pi
pnpm install
./scripts/pi-test.sh --version
./scripts/pi-test.sh            # 任意目录也行，脚本会定位本仓
```

模型 JSON 在 `packages/ai/src/providers/data/`（gitignore）。没有时：

```bash
pnpm hydrate:model-data
```

扩展 API 与 agent loop 未改入口。本机扩展仍从 `~/.pi/agent/extensions/` 加载。

### 验证

```bash
pnpm check   # tsc + 结构不变量
pnpm test    # node:test
pnpm verify  # check + test
```

## 编译并替换本机 `pi`

```bash
cd /path/to/pi
pnpm build:offline
./scripts/install-global.sh
```

`~/.local/bin/pi` 直指本仓 `packages/coding-agent/dist/bundle/cli.js`。改源码后再 `pnpm build:offline` 即可，不必重装。

## License

MIT。详见 `LICENSE`。
