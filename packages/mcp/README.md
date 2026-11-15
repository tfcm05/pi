# pi-mcp

轻量 MCP 客户端：stdio + Streamable HTTP，不依赖官方 MCP SDK。

```ts
import { McpClient, StdioTransport } from "pi-mcp";

const transport = new StdioTransport({ command: "…", args: [] });
const client = new McpClient({ name: "my-client", version: "1.0.0" });
await client.connect(transport);
const tools = await client.listTools();
await client.close();
```

`toLlmContent()` 会把工具结果映射成 `pi-ai` 的内容结构。
