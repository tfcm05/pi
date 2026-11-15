/**
 * Package source parsing.
 *
 * pi owns the classification itself (`isLocalPath` in utils/storage/paths.ts and
 * `parseGitUrl` in utils/git.ts); this module only rewrites the git shorthands
 * pi's parser rejects and derives a stable identity so a configured source can
 * be matched against an installed package.
 */
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { parseGitUrl } from "../../../utils/git.ts";
import { isLocalPath } from "../../../utils/storage/paths.ts";
import { normalizePathIdentity } from "./path-identity.ts";

export type PackageSourceKind = "npm" | "git" | "local";

/** `git+https://…`, `git+ssh://…`, `git+git://…`, `git://…` and `git@host:repo`. */
const GIT_SHORTHAND = /^(?:git\+|git:\/\/|git@)/i;

/** An explicit transport pi already understands. */
const SCHEME = /^(?:npm|git|https?|ssh):/i;

/** Path shaped: absolute, relative, home-relative, file URL, drive letter, UNC. */
const PATH_LIKE = /^(?:[/\\~.]|file:)/;

function unwrapQuoted(source: string): string {
  const trimmed = source.trim();
  if (trimmed.length < 2) return trimmed;
  const first = trimmed[0];
  if ((first !== '"' && first !== "'") || trimmed[trimmed.length - 1] !== first) return trimmed;
  return trimmed.slice(1, -1).trim();
}

/**
 * Rewrite a source into the form pi parses. pi reads `git+https://…`,
 * `git+ssh://…`, `git+git://…`, `git://…` and `git@host:repo` as local paths,
 * so those get the `git:` prefix; a bare name becomes an npm spec, exactly like
 * `/install` does.
 */
export function normalizePackageSource(source: string): string {
  const trimmed = unwrapQuoted(source);
  if (!trimmed) return trimmed;
  if (GIT_SHORTHAND.test(trimmed)) {
    return `git:${trimmed.startsWith("git+") ? trimmed.slice(4) : trimmed}`;
  }
  if (SCHEME.test(trimmed) || PATH_LIKE.test(trimmed) || !isLocalPath(trimmed)) return trimmed;
  return `npm:${trimmed}`;
}

export function isPackageSource(source: string): boolean {
  const trimmed = unwrapQuoted(source);
  if (!trimmed) return false;
  return SCHEME.test(trimmed) || GIT_SHORTHAND.test(trimmed) || PATH_LIKE.test(trimmed) || !isLocalPath(trimmed);
}

/** Strip the `(filtered)` / `(pinned)` annotation pi appends to listed entries. */
export function normalizeConfiguredPackageSource(source: string): string {
  return source.replace(/\s+\((?:filtered|pinned)\)$/i, "").trim();
}

export function getPackageSourceKind(source: string): PackageSourceKind {
  const normalized = normalizePackageSource(normalizeConfiguredPackageSource(source));
  if (normalized.startsWith("npm:")) return "npm";
  return parseGitUrl(normalized) ? "git" : "local";
}

export function packageSourceString(value: string | { source: string }): string {
  return typeof value === "string" ? value : value.source;
}

function parseNpmSpec(source: string): { name: string; version?: string } | undefined {
  if (!source.startsWith("npm:")) return undefined;
  const spec = source.slice(4).trim();
  if (!spec) return undefined;
  const at = spec.lastIndexOf("@");
  // A scoped name without a version starts with '@' but has no second '@'.
  if (at <= 0) return { name: spec };
  const name = spec.slice(0, at);
  if (!name) return undefined;
  return at === spec.length - 1 ? { name } : { name, version: spec.slice(at + 1) };
}

export function parsePackageNameAndVersion(source: string): { name: string; version?: string } {
  const npm = parseNpmSpec(source);
  if (npm) return npm;

  const git = parseGitUrl(normalizePackageSource(source));
  if (git) {
    const last = git.path.split("/").filter(Boolean).pop() || git.repo;
    return { name: last.replace(/\.git$/i, "") || last };
  }

  const installed = source.match(/node_modules\/(.+)$/);
  if (installed?.[1]) return { name: installed[1] };

  const fileName = source.split(/[\\/]/).pop();
  return { name: fileName || source };
}

function resolveLocalPath(source: string, cwd?: string): string {
  if (source.startsWith("file://")) {
    try {
      return fileURLToPath(source);
    } catch {
      return source;
    }
  }
  if (source.startsWith("~/")) return join(homedir(), source.slice(2));
  if (cwd && /^\.\.?[\\/]/.test(source)) return resolvePath(cwd, source);
  return source;
}

/**
 * A comparable key for one source: `npm:<name>` (version dropped), `git:<repo>`
 * or `local:<path>` — enough to tell "the same package" from a different one
 * when matching configured entries and installed directories.
 */
export function normalizePackageIdentity(
  source: string,
  options?: { resolvedPath?: string; cwd?: string }
): string {
  const normalized = normalizeConfiguredPackageSource(source);
  if (normalized.startsWith("npm:")) {
    const name = parseNpmSpec(normalized)?.name ?? normalized.slice(4);
    return `npm:${name.toLowerCase()}`;
  }
  const git = parseGitUrl(normalizePackageSource(normalized));
  if (git) return `git:${git.repo.replace(/\\/g, "/").toLowerCase()}`;
  return `local:${normalizePathIdentity(options?.resolvedPath ?? resolveLocalPath(normalized, options?.cwd))}`;
}
