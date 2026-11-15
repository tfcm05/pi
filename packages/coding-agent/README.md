# pi-coding-agent

CLI / 会话 / 扩展入口。

```ts
import { createAgentSession, createCodingTools, ModelRegistry } from "pi-coding-agent";
```

## 公开面

包根 `pi-coding-agent` 导出 `src/api/extension-entry.ts`（`keep.json` ∪ `compat.json`），与宿主别名是同一个模块。`src/index.ts` 仍只重新导出 keep 契约，不是包导出；print / rpc 不静态导入它。只要长尾时用 `pi-coding-agent/compat`。

新增公开名改 `scripts/build-public-surfaces.mjs` 的 `CONTRACT` 后重新生成。
