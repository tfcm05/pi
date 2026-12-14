# pi（本地精简 fork）

Pi 1.6.0 的本地源码 fork。只保留 **CLI 循环 + 扩展 API**：从源码跑 `pi`，扩展照常加载。

## 包

| 包 | 作用 |
| --- | --- |
| `pi-coding-agent` | CLI / 会话 / 扩展入口 |
| `pi-agent-core` | agent loop |
| `pi-ai` | 模型 API |
| `pi-tui` | 终端 UI |
| `pi-mcp` | MCP 客户端 |
| `pi-codemode` | 代码模式运行时 |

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

`~/.local/bin/pi` 是本仓编译出的 C 入口存根，非 meta 命令仍会 exec 到 `packages/coding-agent/dist/bundle/cli.js`。改源码后再 `pnpm build:offline` 并运行安装脚本即可。`./scripts/pi-test.sh` 仍直接跑源码，不经过入口存根。

仅当参数全部是 `--version` 或 `-v`，并且当前工作目录仍可用时，入口会直接打印构建时从 `package.json` 写入的版本号，不启动 JS 运行时。其余命令（包括带其他参数的 `--version`）都会转到原有 CLI。参数、工作目录、环境变量、标准流和退出码保持不变。

### 入口存根找运行时与真实入口

入口存根在运行时不依赖编译时烧进的绝对路径，Node 运行时和 JS 入口按以下顺序取值：

1. 环境变量 `PI_NODE`（Node 运行时）、`PI_REAL_BIN`（JS 入口）。设了就直接使用，不再往下找：`PI_NODE` 不是绝对路径、或 `PI_REAL_BIN` 指向的文件不存在时直接报错退出
2. 与存根同目录的 `pi-stub.conf`，由 `scripts/build-stub.mjs` 写出，并随 `install-global.sh` 装到 `~/.local/bin/pi-stub.conf`。`PI_STUB_CONFIG` 可指定另一个配置文件，必须是绝对路径。格式为每行一个 `键=绝对路径`，键名 `node`、`real_bin`、`addon`，`#` 开头为注释，只接受属主为当前用户且组和其他用户不可写的文件
3. 编译时烧入的默认路径
4. 存根同目录下的 `bundle/cli.js`、`cli.js`、`pi-real`（仅 JS 入口）
5. `PATH` 里的 `node`（仅 Node 运行时）

第 2–4 步每一步都先验证文件存在再使用，失效就继续往下走，所以换了 Node 版本或移动了仓库也不必重装。全部失效时错误信息会列出试过的候选项，以及该用哪个环境变量覆盖。此时可用 `PI_NODE=$(which node) pi --version` 之类的命令临时绕过。

`pi-stub.conf` 里的相对路径值会被忽略，相对的 `PI_STUB_CONFIG` 等同于没有配置文件：存根的 `cwd` 属于调用方，相对值会产生不确定的结果。

工作进程使用的 `pi-daemon-sock.node` 只从 `pi-stub.conf` 的 `addon` 取，没有环境变量可以覆盖。配置里没有可用的 `addon` 时，工作进程在自身 JS 代码所在的构建目录里找。

守护进程默认开启：入口把非 meta 命令转到本用户的 Unix 套接字。首次调用会在后台拉起一个监督进程（C 入口本身），之后的调用复用它。如果监督进程已就绪，命令由它交给一个已启动的工作进程执行，短命令因此不需要再启动一次 Node（`pi list` 从约 150 ms 降到约 5 ms）。如果还没就绪，这次调用立刻 exec 原有 CLI，同时在后台拉起守护进程，不等待就绪。之后的调用在它就绪前同样立刻 exec，不会阻塞。

`PI_DAEMON` 未设或为空时开启。设为 `1`、`true`、`yes`（不区分大小写）以外的任意非空值（如 `0`）可关闭该路径，回到每次直接 exec。监督进程是 C 入口，负责监听套接字并分发请求。没有运行中的请求时，空闲 `PI_DAEMON_IDLE_MS` 毫秒后监督进程与全部工作进程一起退出，默认 10 分钟，接受 0–86400000 的整数，越界或无效值回到默认。设为 `0` 表示一直常驻，直到 `pi daemon stop`。`pi daemon status` 这类探测不算活动，不会延长它的寿命。

只使用内置功能的命令可以复用已预热的工作进程。多个工作进程空闲时，监督进程优先选择上次请求摘要匹配的进程。摘要只用于调度：加载过外部扩展文件的工作进程仍会独立核对工作目录、命令行参数和环境，并检查进程监听器和 Node 报告的活动资源。请求结束后若仍有扩展加载以来创建的定时器，即使调用过 `unref()`，工作进程也会退出。复用检查不通过时，工作进程在读取新请求的标准输入前退出，入口改在本地执行本次命令。没有其他工作进程时，监督进程会自动补充预热。

扩展在原目录解析依赖，TypeScript 转译结果按源码内容缓存在 `~/.pi/agent/cache/extensions/objects/`，可跨进程复用。原生加载器在复用前校验扩展入口和已跟踪的本地依赖，包括 `.cjs` 和 `.json`。发生变更时，本次请求使用新代码，完成后工作进程退出，避免旧版模块常驻。不同版本可共享内容相同的延迟导入源码，不共享这份快照的执行状态。未变更的模块仍可能保留顶层变量，需要每次使用独立进程时设置 `PI_DAEMON=0`。

在默认 Node CLI 中，扩展只使用传入的 `pi`、`pi-tui` 或 `typebox` 根入口时，不会额外加载完整的 `pi-coding-agent` 入口和 TypeBox 校验器。只需要类型时请用 `import type { ExtensionAPI } from "pi-coding-agent"`。运行时导入 `pi-coding-agent`、`pi-coding-agent/compat` 或对应的旧作用域包名，仍会得到同一套宿主导出。

原生加载器在执行扩展前遇到不支持的模块格式会回退到 jiti。只要已跟踪的文件和解析结果未变，工作进程就复用这个选择，不复用 jiti 的执行结果。缺失依赖等其他加载错误会在下次加载时重试。扩展开始执行后若抛出异常，加载器会报告错误，不会重跑扩展入口。设置 `PI_EXTENSION_CACHE_DEBUG=1` 可查看回退原因，设置 `PI_EXTENSION_CACHE=0` 可跳过原生加载器，直接使用 jiti。

在 Node 中，jiti 每次加载扩展时重新读取通过相对路径导入的本地脚本和 JSON。同一次加载中重复引用的 JSON 仍是同一个对象。此行为不清空 Node 的全局缓存；通过 `createRequire()` 自行加载的依赖和 `node_modules` 中的包仍可能保留旧状态，更新后可执行 `pi daemon stop` 再运行。

监督进程通过 fork 启动而不 exec，进程命令行可能保留发起命令（如 `pi list`）。请用 `pi daemon stop` 停止，避免 `pkill -f` 按命令行匹配时误杀。

重建 CLI 后不必手动重启：监督进程发现工作进程使用的构建与磁盘上的不一致时，会让本次调用在本地 exec 新代码，然后退出，下一次调用再拉起新的守护进程。这里的构建包括 JS 入口、入口同目录和 `chunks` 下的脚本、工作进程使用的 addon，以及入口存根本身。其中任一文件被改写、替换或删除都算变化，所以 `pnpm build:offline` 重编存根或 `install-global.sh` 覆盖 `~/.local/bin/pi` 之后，下一次调用同样会走新代码。

每次运行都在独立的工作进程里执行，并发调用可以同时复用同一个守护进程。`PI_DAEMON_MAX` 控制工作进程数量上限，默认 4，接受 1–8 的整数，越界或无效值回到默认 4。监督进程在上限内按需启动工作进程。一阵并发过后，多出的空闲工作进程再空闲 `PI_DAEMON_SURPLUS_MS` 毫秒就退出，只留一个保持预热，默认 30000，接受 0–3600000 的整数，越界或无效值回到默认。全部工作进程都在忙且已达上限时，新命令立刻退回本地 exec，仍不排队等待。

```bash
pi daemon start     # 启动并等待至少一个工作进程就绪
pi daemon stop      # 停止守护进程
pi daemon status    # 工作进程已就绪时退出码为 0，启动中或未运行时为 1
```

`PI_DAEMON_SOCK` 可指定套接字路径，必须是绝对路径，且父目录不能是 `/`。相对路径会被拒绝，也不会改动当前目录的权限。默认使用 `$XDG_RUNTIME_DIR/pi/daemon.sock`，没有该目录时用 `/tmp/pi-<uid>/daemon.sock`。套接字目录权限为 0700，套接字为 0600，且必须属于当前用户。属主或权限不符时拒绝连接。

套接字已失效时，入口会在后台重新拉起一次，这次调用仍立刻 exec，不会等待替换完成。`pi daemon start` 会启动并等到就绪，启动失败或等待超时会报错退出，不会一直等待。`PI_DAEMON_TIMEOUT_MS` 可调整等待毫秒数，监督进程等待新工作进程就绪也用这个上限，默认 15000，接受 1–300000 的整数，越界或无效值回到默认。`PI_DAEMON_LOG` 可指定一个文件，监督进程和工作进程的标准输出与标准错误追加写到这里，不设时丢弃。

监督进程并行接收最多 16 个尚未读完的请求。连接被接受后，若 250 ms 内未收到完整请求，该连接会被丢弃；分段发送不会重置期限。目录权限不是 0700 时直接报错而不是去改它——只创建、不修改用户已有的目录与文件。

客户端在等待一次运行时若收到 SIGINT、SIGTERM、SIGHUP 或 SIGQUIT，会在同一条连接上发出中断，只取消这一次运行，守护进程和其他正在执行的请求继续运行。窗口变化信号会沿同一条连接转发给正在执行该请求的工作进程，以便终端界面调整尺寸。从一次运行里再调用 `pi`（嵌套/子进程）会复用同一个监督进程，由另一个工作进程执行。工作进程已满时，嵌套调用同样立刻退回本地 exec。

## License

MIT。详见 `LICENSE`。
