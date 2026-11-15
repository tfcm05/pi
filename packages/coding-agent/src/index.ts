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

// Root entry duty (see cli.ts): SDK consumers reach extension loading through createAgentSession,
// so importing the package root must also arm the lazy host-namespace provider. Registered here
// rather than in main.ts: compat-surface re-exports `main`, and a main.ts → api edge would close
// a runtime cycle through the API façade.
import { setExtensionHostProvider } from "./core/extensions/virtual-modules.ts";

setExtensionHostProvider(() => import("./api/extension-entry.ts"));
