#!/usr/bin/env node
/**
 * pi-tui 的扩展入口就是整份 index。宿主把 `pi-tui` 指到 dist/index.js。
 *
 * upstream 是原仓库 packages/tui 的导出。仓库里没有调用方也不能删，
 * 扩展在仓库外。fork 是这份 fork 多出来的名字，同样记在名单里，
 * 避免再被「没人引用」清掉。
 *
 * src/index.ts 和 extension-api.json 不一致就失败。改接口要同时改名单。
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const spec = JSON.parse(read("extension-api.json"));
const upstream = new Set(spec.upstream);
const fork = new Set(spec.fork);

const both = [...upstream].filter((name) => fork.has(name)).sort();
if (both.length) {
	console.error("extension-api.json upstream ∩ fork is not empty:", both.join(", "));
	process.exit(1);
}

const namesIn = (src) => {
	const names = new Set();
	const re = /export\s+(type\s+)?\{([\s\S]*?)\}\s+from/g;
	let match;
	while ((match = re.exec(src))) {
		const body = match[2].replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
		for (const raw of body.split(",")) {
			const part = raw.trim();
			if (!part) continue;
			const parsed = part.match(/^(type\s+)?(\w+)(?:\s+as\s+(type\s+)?(\w+))?$/);
			if (!parsed) {
				console.error("unparsed export:", JSON.stringify(part));
				process.exit(1);
			}
			names.add(parsed[4] || parsed[2]);
		}
	}
	return names;
};

const exported = namesIn(read("src/index.ts"));
const missingUpstream = [...upstream].filter((name) => !exported.has(name)).sort();
const missingFork = [...fork].filter((name) => !exported.has(name)).sort();
const unlisted = [...exported].filter((name) => !upstream.has(name) && !fork.has(name)).sort();
if (missingUpstream.length || missingFork.length || unlisted.length) {
	if (missingUpstream.length) {
		console.error("原仓库扩展 API 未导出:", missingUpstream.join(", "));
	}
	if (missingFork.length) {
		console.error("fork 扩展 API 未导出:", missingFork.join(", "));
	}
	if (unlisted.length) {
		console.error("已导出但名单里没有:", unlisted.join(", "));
	}
	process.exit(1);
}

console.log(
	`OK pi-tui extension API = upstream(${upstream.size}) ∪ fork(${fork.size}) = ${upstream.size + fork.size}`,
);
