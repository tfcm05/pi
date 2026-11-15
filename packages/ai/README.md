# pi-ai

本 fork 的 LLM provider 层：流式、鉴权、工具调用、模型目录。

## 保留的 provider

- `openai`
- `anthropic`
- `qwen-token-plan-cn` / `xiaomi-token-plan-cn`

Bedrock 等上游目录已从 CLI 与 `builtinProviders` 路径移除。库内未被使用的残留不应再进入默认路径。

## 模型 JSON

位于 `src/providers/data/`（已 gitignore）。拉取：

```bash
pnpm hydrate:model-data
```

## 用法示意

```ts
import { createModels } from "pi-ai";
```

细节见 `src/`：stream/complete API、凭据存储、工具调用。本 fork 不从 npm 发布。
