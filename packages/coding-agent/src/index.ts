/**
 * Thin contract module. Not the package root.
 *
 * Re-exports only the keep set in src/api/keep.json (see
 * src/api/public-surface.ts). package.json exports "." to
 * src/api/extension-entry.ts, the same module the host alias serves, so
 * `import "pi-coding-agent"` is the superset. That matches upstream, where the
 * package root is the full API. print / rpc do not import this file.
 *
 * A name missing here cannot break an extension. It means keep.json
 * under-reports the committed contract. Host registration lives on cli.ts,
 * rpc-entry.ts, and src/api/extension-entry.ts. This file does not import
 * virtual-modules, so a relative import stays off that graph.
 */
export * from "./api/public-surface.ts";
