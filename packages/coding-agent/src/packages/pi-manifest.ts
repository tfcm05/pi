import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stripBom } from "../utils/render/text.ts";

export interface PiManifest {
	extensions?: string[];
	skills?: string[];
	prompts?: string[];
	themes?: string[];
	changelogPath?: string;
}

export type PiManifestResourceField = Exclude<keyof PiManifest, "changelogPath">;

const RESOURCE_FIELDS = ["extensions", "skills", "prompts", "themes"] as const;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readPiManifest(packageJsonPath: string): PiManifest | null {
	try {
		const pkg: unknown = JSON.parse(stripBom(readFileSync(packageJsonPath, "utf-8")));
		if (!isObject(pkg) || !isObject(pkg.pi)) {
			return null;
		}

		const manifest: PiManifest = {};
		for (const field of RESOURCE_FIELDS) {
			const entries = pkg.pi[field];
			if (Array.isArray(entries) && entries.every((entry) => typeof entry === "string")) {
				manifest[field] = entries;
			}
		}

		const changelogPath = pkg.pi.changelogPath;
		if (typeof changelogPath === "string") {
			manifest.changelogPath = changelogPath;
		}

		return manifest;
	} catch {
		return null;
	}
}

/**
 * Extension entry points a directory exposes: the manifest's `extensions` list when it resolves to
 * existing files, otherwise a top-level index.ts / index.js. Null when the directory is not a package
 * of extensions.
 */
export function resolveExtensionEntries(dir: string): string[] | null {
	const packageJsonPath = join(dir, "package.json");
	if (existsSync(packageJsonPath)) {
		const manifest = readPiManifest(packageJsonPath);
		if (manifest?.extensions?.length) {
			const entries: string[] = [];
			for (const extPath of manifest.extensions) {
				const resolved = resolve(dir, extPath);
				if (existsSync(resolved)) entries.push(resolved);
			}
			if (entries.length > 0) return entries;
		}
	}

	const indexTs = join(dir, "index.ts");
	if (existsSync(indexTs)) return [indexTs];
	const indexJs = join(dir, "index.js");
	if (existsSync(indexJs)) return [indexJs];

	return null;
}
