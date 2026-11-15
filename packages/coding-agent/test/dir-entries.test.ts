/**
 * readDirEntries: one level of readdir with symlinks followed.
 *
 * The scanners that call it (skills, templates, themes, extensions, packages) all relied on the same
 * rule: a symlink counts as whatever it points at, and one whose target is gone is skipped rather
 * than reported as neither file nor directory.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readDirEntries } from "../src/utils/storage/dir.ts";

test("plain files and directories report as what they are", () => {
	const dir = mkdtempSync(join(tmpdir(), "dir-entries-"));
	try {
		writeFileSync(join(dir, "a.md"), "x");
		mkdirSync(join(dir, "sub"));
		const byName = new Map(readDirEntries(dir).map((entry) => [entry.name, entry]));
		assert.equal(byName.get("a.md")?.isFile, true);
		assert.equal(byName.get("a.md")?.isDirectory, false);
		assert.equal(byName.get("a.md")?.path, join(dir, "a.md"));
		assert.equal(byName.get("sub")?.isDirectory, true);
		assert.equal(byName.get("sub")?.isFile, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a symlink reports its target, and a broken one is dropped", () => {
	const dir = mkdtempSync(join(tmpdir(), "dir-entries-"));
	const outside = mkdtempSync(join(tmpdir(), "dir-entries-target-"));
	try {
		writeFileSync(join(outside, "real.md"), "x");
		mkdirSync(join(outside, "real-dir"));
		symlinkSync(join(outside, "real.md"), join(dir, "linked-file.md"));
		symlinkSync(join(outside, "real-dir"), join(dir, "linked-dir"));
		symlinkSync(join(outside, "gone.md"), join(dir, "broken"));

		const byName = new Map(readDirEntries(dir).map((entry) => [entry.name, entry]));
		assert.equal(byName.get("linked-file.md")?.isFile, true, "symlinked file");
		assert.equal(byName.get("linked-dir")?.isDirectory, true, "symlinked directory");
		assert.equal(byName.has("broken"), false, "broken symlink is dropped");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	}
});
