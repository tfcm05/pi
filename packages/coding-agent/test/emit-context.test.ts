import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { UserMessage } from "pi-ai";
import { createExtensionRuntime, loadExtensionFromFactory } from "../src/core/extensions/host/loader.ts";
import { ExtensionRunner } from "../src/core/extensions/host/runner.ts";
import { ModelRegistry } from "../src/models/catalog/model-registry.ts";
import { SessionManager } from "../src/persistence/session-manager.ts";
import { createEventBus } from "../src/utils/event-bus.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-emit-context-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function runnerFor(extensions: ConstructorParameters<typeof ExtensionRunner>[0]): ExtensionRunner {
	const runtime = createExtensionRuntime();
	return new ExtensionRunner(
		extensions,
		runtime,
		scratch,
		SessionManager.inMemory(scratch),
		new ModelRegistry(runtime as never),
	);
}

test("emitContext returns the input array when no context handler is subscribed", async () => {
	const runner = runnerFor([]);
	const original = user("hi");
	const messages = [original];
	const result = await runner.emitContext(messages);
	assert.equal(result, messages);
	assert.equal(result[0], original);
	assert.equal(original.content, "hi");
});

test("emitContext clones before a context handler edits messages in place", async () => {
	const runtime = createExtensionRuntime();
	const extension = await loadExtensionFromFactory(
		(api) => {
			api.on("context", async (event) => {
				const message = event.messages[0];
				if (message && message.role === "user") {
					message.content = "changed";
				}
			});
		},
		scratch,
		createEventBus(),
		runtime,
	);
	const runner = new ExtensionRunner(
		[extension],
		runtime,
		scratch,
		SessionManager.inMemory(scratch),
		new ModelRegistry(runtime as never),
	);
	const original = user("hi");
	const messages = [original];
	const result = await runner.emitContext(messages);
	assert.notEqual(result, messages);
	assert.equal(messages[0], original);
	assert.equal(original.content, "hi");
	assert.notEqual(result[0], original);
	const changed = result[0];
	if (!changed || changed.role !== "user") {
		assert.fail("expected the cloned user message");
	}
	assert.equal(changed.content, "changed");
});
