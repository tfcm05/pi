# pi-codemode

Run model-written JS in a QuickJS sandbox; scripts only call injected tools.

```ts
import { CodemodeSandbox } from "pi-codemode";

const sandbox = new CodemodeSandbox({
  timeoutMs: 60_000,
  tools: [{ name: "read", execute: async (args) => { /* … */ } }],
});
const result = await sandbox.execute(`return 1;`);
```

Node/Bun: `CodemodeSandbox`. Portable/CF paths exist under `pi-codemode/portable` if you need them; this fork mainly uses the Node worker sandbox for the coding-agent `codemode` tool. Upstream `examples/` were removed.
