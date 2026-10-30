# pi-mcp

Small MCP client: stdio + Streamable HTTP, no official MCP SDK dependency.

```ts
import { McpClient, StdioTransport } from "pi-mcp";

const transport = new StdioTransport({ command: "…", args: [] });
const client = new McpClient({ name: "my-client", version: "1.0.0" });
await client.connect(transport);
const tools = await client.listTools();
await client.close();
```

`toLlmContent()` maps tool results toward `pi-ai` content shapes. Examples from upstream were deleted in this fork.
