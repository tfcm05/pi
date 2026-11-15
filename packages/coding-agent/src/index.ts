/**
 * Package root: the minimal, committed contract surface.
 *
 * This file is deliberately thin. It re-exports only the keep set in
 * src/api/keep.json (see src/api/public-surface.ts), which keeps the static
 * import graph of `import "pi-coding-agent"` free of modes/interactive and of
 * the whole long tail.
 *
 * Extensions never resolve this file: the host loader aliases
 * `pi-coding-agent` and `pi-coding-agent/compat` to src/api/extension-entry.ts,
 * a strict superset of this surface (public ∪ compat). A name missing here
 * therefore cannot break an extension at runtime — it can only mean keep.json
 * under-reports the committed contract.
 */
export * from "./api/public-surface.ts";
