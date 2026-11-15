/**
 * Package root for `pi-coding-agent`: the committed contract (public-surface)
 * plus the long tail (compat-surface).
 *
 * Node package exports, the host jiti alias, and the virtual module table all
 * land here:
 *   pi-coding-agent
 *     and its legacy scoped spellings -> this file
 *   pi-coding-agent/compat (jiti alias and package export) -> compat-surface.ts
 * Upstream serves its full API from the package root, so extensions keep
 * `import "pi-coding-agent"` and resolve on both trees. Native import() does
 * not see jiti aliases; the package export is what compiled chunks load.
 *
 * src/index.ts stays a separate thin re-export of public-surface.ts. print / rpc
 * do not import this file statically, so their cold graphs stay off
 * modes/interactive and off theme.ts's chalk / cli-highlight stack.
 *
 * `export *` keeps class identity single: Theme et al. are the same bindings in
 * both files, so `instanceof` across the boundary still holds.
 */
import { setExtensionHostProvider } from "../core/extensions/host/virtual-modules.ts";

export * from "./public-surface.ts";
export * from "./compat-surface.ts";

// Same duty as cli.ts / rpc-entry.ts: importing the package must arm the host
// namespace before an extension resolves it. Lazy, so evaluation does not
// re-enter this module. virtual-modules.ts must not statically import this
// file — loader re-enters it, and jiti (moduleCache: false) then overflows.
setExtensionHostProvider(() => import("./extension-entry.ts"));
