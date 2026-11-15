# pi-codemode

在 QuickJS 沙箱里执行模型生成的 JS；脚本只能调用注入的工具。

```ts
import { CodemodeSandbox } from "pi-codemode";

const sandbox = new CodemodeSandbox({
  timeoutMs: 60_000,
  tools: [{ name: "read", execute: async (args) => { /* … */ } }],
});
const result = await sandbox.execute(`return 1;`);
```

Node/Bun 下用 `CodemodeSandbox`。需要时可用 `pi-codemode/portable` 下的 portable/CF 路径；本 fork 主要使用 Node worker 沙箱来支撑 coding-agent 的 `codemode` 工具。
