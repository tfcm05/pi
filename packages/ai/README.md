# pi-ai

LLM provider layer for this fork: streaming, auth, tools, model catalog.

## Providers kept here

- `openai`
- `anthropic`
- `qwen-token-plan-cn` / `xiaomi-token-plan-cn`

Bedrock and other upstream catalogs were removed from the CLI/`builtinProviders` path. Library leftovers that are unused should stay out of the default path.

## Model JSON

Lives under `src/providers/data/` (gitignored). Hydrate:

```bash
pnpm hydrate:model-data
```

## Usage sketch

```ts
import { createModels } from "pi-ai";
```

Details: `src/` — stream/complete APIs, credential store, tool calling. No npm publish from this fork.
