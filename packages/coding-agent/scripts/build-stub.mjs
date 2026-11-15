#!/usr/bin/env node
/**
 * Compile the C stub (`dist/pi-stub`) and the daemon socket addon
 * (`dist/native/pi-daemon-sock.node`). Unix only; exits 0 with a skip message
 * on other platforms unless --required is passed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, cpSync, readFileSync, chmodSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = dirname(here);
const nativeDir = join(pkgDir, "native");
const distDir = join(pkgDir, "dist");
const required = process.argv.includes("--required");
const cc = process.env.CC || "cc";

if (process.platform === "win32") {
	const message = "pi stub/daemon are Unix-only; skipping native build on Windows";
	if (required) {
		console.error(message);
		process.exit(1);
	}
	console.log(message);
	process.exit(0);
}

function commandExists(name) {
	try {
		execFileSync("sh", ["-c", `command -v ${JSON.stringify(name)}`], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

if (!commandExists(cc)) {
	const message = `C compiler not found: ${cc}`;
	if (required) {
		console.error(message);
		process.exit(1);
	}
	console.log(`${message}; skipping stub build`);
	process.exit(0);
}

const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const version = typeof pkg.version === "string" && pkg.version.length > 0 ? pkg.version : "0.0.0";

const defaultRealBin = join(distDir, "bundle", "cli.js");
const stubOut = join(distDir, "pi-stub");
const addonDir = join(distDir, "native");
const addonOut = join(addonDir, "pi-daemon-sock.node");

mkdirSync(distDir, { recursive: true });
mkdirSync(addonDir, { recursive: true });

const cflags = ["-std=c11", "-D_GNU_SOURCE", "-Wall", "-Wextra", "-Werror", "-O2"];

execFileSync(
	cc,
	[
		...cflags,
		`-DPI_VERSION=${JSON.stringify(version)}`,
		`-DPI_REAL_BIN_DEFAULT=${JSON.stringify(defaultRealBin)}`,
		`-DPI_NODE_DEFAULT=${JSON.stringify(process.execPath)}`,
		"-o",
		stubOut,
		join(nativeDir, "pi-stub.c"),
		join(nativeDir, "pi-protocol.c"),
		join(nativeDir, "pi-supervisor.c"),
	],
	{ stdio: "inherit" },
);
chmodSync(stubOut, 0o755);


const nodeIncCandidates = [
	process.env.NODE_INCLUDE_PATH,
	join(dirname(process.execPath), "..", "include", "node"),
].filter(Boolean);
const nodeInc = nodeIncCandidates.find((p) => existsSync(join(p, "node_api.h")));
if (!nodeInc) {
	console.error("node_api.h not found; set NODE_INCLUDE_PATH to Node's include/node directory");
	process.exit(1);
}

execFileSync(
	cc,
	[
		...cflags,
		"-shared",
		"-fPIC",
		`-I${nodeInc}`,
		"-o",
		addonOut,
		join(nativeDir, "pi-daemon-sock.c"),
		join(nativeDir, "pi-protocol.c"),
	],
	{ stdio: "inherit" },
);

const bundleDir = join(distDir, "bundle");
if (existsSync(bundleDir)) {
	cpSync(addonOut, join(bundleDir, "pi-daemon-sock.node"));
}

/* The stub reads these back at run time, so a rebuilt or relocated install does
 * not depend on the paths baked in at compile time. */
const stubConf = join(distDir, "pi-stub.conf");
const stubConfBody = [
	"# Written by scripts/build-stub.mjs; see native/pi-stub.c for the lookup order.",
	"# One absolute path per line. A value that no longer resolves is skipped.",
	`node=${process.execPath}`,
	`real_bin=${defaultRealBin}`,
	`addon=${addonOut}`,
	"",
].join("\n");
writeFileSync(stubConf, stubConfBody, { mode: 0o644 });
chmodSync(stubConf, 0o644);

console.log(`Built ${stubOut} (version ${version})`);
console.log(`Built ${addonOut}`);
console.log(`Wrote ${stubConf}`);
