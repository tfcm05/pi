import assert from "node:assert/strict";
import { test } from "node:test";
import type { UserMessage } from "pi-ai";
import { SessionManager } from "../src/persistence/session-manager.ts";

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

test("session name follows the latest session_info entry and ignores branch moves", () => {
	const manager = SessionManager.inMemory("/tmp/pi-session-name");
	manager.newSession();
	assert.equal(manager.getSessionName(), undefined);

	manager.appendSessionInfo("alpha");
	assert.equal(manager.getSessionName(), "alpha");

	const messageId = manager.appendMessage(user("hi"));
	assert.equal(manager.getSessionName(), "alpha");

	manager.appendSessionInfo("");
	assert.equal(manager.getSessionName(), undefined);

	manager.appendSessionInfo("   ");
	assert.equal(manager.getSessionName(), undefined);

	manager.appendSessionInfo("kept");
	assert.equal(manager.getSessionName(), "kept");

	manager.branch(messageId);
	assert.equal(manager.getSessionName(), "kept");

	manager.newSession();
	assert.equal(manager.getSessionName(), undefined);
});
