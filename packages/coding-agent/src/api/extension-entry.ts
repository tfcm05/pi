/**
 * Extension-facing `pi-coding-agent` namespace: the committed root contract
 * (public-surface) plus the long tail (compat-surface).
 *
 * Import this only through the host loader, which aliases the extension specifiers
 * to it:
 *   pi-coding-agent and its legacy scoped spellings       -> this file
 *   pi-coding-agent/compat and its legacy scoped spellings -> compat-surface.ts
 *
 * Keeping this separate from src/index.ts is deliberate:
 *   - src/index.ts stays minimal, so host/print/rpc graph never evaluates the
 *     long tail (modes/index.ts pulls interactive-mode.ts) and never pulls
 *     theme.ts's chalk / cli-highlight stack.
 *   - Extensions get a superset, so surface minimisation can never break one at
 *     runtime. This mirrors the pre-existing pi-ai policy, where extensions
 *     resolve `pi-ai` to its compat entrypoint.
 *
 * `export *` keeps class identity single: Theme et al. are the same bindings in
 * both files, so `instanceof` across the boundary still holds.
 */
export * from "./public-surface.ts";
export * from "./compat-surface.ts";
