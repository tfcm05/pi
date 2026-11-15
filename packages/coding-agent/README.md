# pi-coding-agent

CLI / 会话 / 扩展入口。

```ts
import { createAgentSession, createCodingTools, ModelRegistry } from "pi-coding-agent";
```

## 公开面

包根只导出 `src/api/keep.json` 里的契约名（`createAgentSession` / `createCodingTools` / `ModelRegistry` / `ExtensionAPI` 等），其余导出在 `pi-coding-agent/compat`。扩展不受影响：宿主把 `pi-coding-agent` 解析到 `src/api/extension-entry.ts`（root ∪ compat）。

新增公开名改 `scripts/build-public-surfaces.mjs` 的 `CONTRACT` 后重新生成。
