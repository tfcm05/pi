# Development Rules

本仓是本地精简 fork，不是上游 earendil-works/pi。

## Conversational Style

- Keep answers short and concise
- No emojis in commits or code
- Technical prose only, be direct
- When the user asks a question, answer it first before making edits

## Code Quality

- Read files in full before wide-ranging changes
- No `any` unless absolutely necessary
- Inline single-line helpers that have only one call site
- **No inline imports** (`await import()`, `import("pkg").Type`). Top-level imports only
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts`. Do not use `__dirname` directly
- Use only erasable TypeScript syntax in `packages/*/src`: no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`
- Never hardcode key checks. Add defaults to `DEFAULT_EDITOR_KEYBINDINGS` or `DEFAULT_APP_KEYBINDINGS`
- Never modify `packages/ai/src/models.generated.ts` directly; update `packages/ai/scripts/generate-models.ts`, then regenerate. Generated model data in `packages/ai/src/providers/data/` is gitignored: never stage it

## This fork

Keep the CLI loop and extension API. Do not restore:

- `.github`, `.husky`, Nix/flake, publish/release/model-catalog scripts
- `packages/chord`, `packages/durable`, `packages/env`, `packages/evals`
- Radius / pi.dev commercial wiring

Do not preserve upstream backward compatibility unless the user asks.

## Commands

- After code changes (not docs): `pnpm check`（仅 `tsc --noEmit`）。修完再提交。
- Never run `pnpm build` unless requested.
- No biome / vitest / `./test.sh` in this fork. Local CLI: `./scripts/pi-test.sh`.
- For ad-hoc scripts, write them to a temp file, run, remove when done.
- Never commit unless the user asks.
- Hydrate/update locally with `pnpm install`.

## Git

- Only commit files YOU changed in THIS session.
- Stage explicit paths; never `git add -A` / `git add .`.
- Never run `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git commit --no-verify`.
- Never force push.

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.
