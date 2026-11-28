/**
 * `models.generateImages()` from a codemode script: the optional `{ aspectRatio, size }` third
 * argument reaches the provider, and anything else is rejected instead of silently ignored.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { executeCodemode } from "../src/extensions/codemode/execute.ts";

/** A model registry whose image provider records the options it was handed. */
function fakeRegistry(seen: unknown[]) {
	return {
		getModelsOfType: () => [],
		getAvailableOfType: async () => [],
		getModelOfType: (type: string, provider: string, id: string) =>
			type === "image" ? { provider, id, api: "fake-images" } : undefined,
		classify: async () => ({ stopReason: "stop", output: [] }),
		generateImages: async (_model: unknown, _context: unknown, options: unknown) => {
			seen.push(options);
			return { stopReason: "stop", output: [{ type: "text", text: "ok" }] };
		},
	};
}

/** Run a codemode script and return the text its `return` produced. */
async function runScript(code: string, seen: unknown[] = []): Promise<string> {
	const result = await executeCodemode(
		"call-1",
		{ code },
		undefined,
		() => {},
		{
			modelRegistry: fakeRegistry(seen),
			tools: [],
			sessionManager: { getBranch: () => [] },
		} as never,
		{ models: true },
	);
	return result.content
		.filter((item): item is { type: "text"; text: string } => item.type === "text")
		.map((item) => item.text)
		.join("\n");
}

const IMAGE_MODEL = `{ provider: "fake", id: "img" }`;
const TEXT_INPUT = `{ input: [{ type: "text", text: "a cat" }] }`;

test("generateImages forwards aspectRatio and size to the provider", async () => {
	const seen: unknown[] = [];
	const output = await runScript(
		`const r = await models.generateImages(${IMAGE_MODEL}, ${TEXT_INPUT}, { aspectRatio: "16:9", size: "2K" });
		 return r.stopReason;`,
		seen,
	);

	assert.match(output, /stop/);
	assert.equal(seen.length, 1);
	const options = seen[0] as { aspectRatio?: string; size?: string };
	assert.equal(options.aspectRatio, "16:9");
	assert.equal(options.size, "2K");
});

test("generateImages trims the values it forwards", async () => {
	const seen: unknown[] = [];
	await runScript(
		`await models.generateImages(${IMAGE_MODEL}, ${TEXT_INPUT}, { aspectRatio: "  1:1  " });`,
		seen,
	);

	assert.deepEqual((seen[0] as { aspectRatio?: string }).aspectRatio, "1:1");
});

test("generateImages without options sends none", async () => {
	const seen: unknown[] = [];
	await runScript(`await models.generateImages(${IMAGE_MODEL}, ${TEXT_INPUT});`, seen);

	const options = seen[0] as Record<string, unknown>;
	assert.equal(options.aspectRatio, undefined);
	assert.equal(options.size, undefined);
});

test("generateImages rejects options a script should not pass", async () => {
	// A typo or a request field must fail loudly rather than be dropped, especially `apiKey`.
	const rejected = await runScript(
		`try {
			await models.generateImages(${IMAGE_MODEL}, ${TEXT_INPUT}, { apiKey: "secret" });
			return "no error";
		} catch (e) { return String(e.message); }`,
	);
	assert.match(rejected, /does not accept options\.apiKey/);
	assert.match(rejected, /Expected options: \{ aspectRatio\?, size\? \}/);

	const empty = await runScript(
		`try {
			await models.generateImages(${IMAGE_MODEL}, ${TEXT_INPUT}, { size: "  " });
			return "no error";
		} catch (e) { return String(e.message); }`,
	);
	assert.match(empty, /options\.size must be a non-empty string/);

	const notAnObject = await runScript(
		`try {
			await models.generateImages(${IMAGE_MODEL}, ${TEXT_INPUT}, "2K");
			return "no error";
		} catch (e) { return String(e.message); }`,
	);
	assert.match(notAnObject, /expects an options object as its third argument/);
});
