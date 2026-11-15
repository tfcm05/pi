# pi-agent-core

构建在 `pi-ai` 之上的有状态 agent loop：工具、事件流、提示词与会话状态。

```ts
import { Agent } from "pi-agent-core";
```

由 `pi-coding-agent` 使用。本 fork 不发布此包，通过 workspace 引用。

`Agent`、工具钩子（`beforeToolCall` / `afterToolCall`）与事件类型见包内源码。
