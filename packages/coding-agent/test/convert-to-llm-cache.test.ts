import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantMessage, Usage, UserMessage } from "pi-ai";
import {
	BRANCH_SUMMARY_PREFIX,
	BRANCH_SUMMARY_SUFFIX,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	bashExecutionToText,
	convertToLlm,
	createBranchSummaryMessage,
	createCompactionSummaryMessage,
	createCustomMessage,
	invalidateConvertToLlmCacheForMessage,
	type BashExecutionMessage,
} from "../src/shared/schema/messages.ts";
import { perfProbe, resetPerfProbe } from "../src/utils/process/perf-probe.ts";

const USAGE: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function user(text: string): UserMessage {
	return { role: "user", content: text, timestamp: 1 };
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: USAGE,
		stopReason: "stop",
		timestamp: 1,
	};
}

function bashExecution(overrides: Partial<BashExecutionMessage> = {}): BashExecutionMessage {
	return {
		role: "bashExecution",
		command: "echo hi",
		output: "hi\n",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: 1,
		...overrides,
	};
}

function expectedConvertUncached(message: Parameters<typeof convertToLlm>[0][number]): UserMessage | undefined {
	switch (message.role) {
		case "bashExecution":
			if (message.excludeFromContext) {
				return undefined;
			}
			return {
				role: "user",
				content: [{ type: "text", text: bashExecutionToText(message) }],
				timestamp: message.timestamp,
			};
		case "custom": {
			const content =
				typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
			return { role: "user", content, timestamp: message.timestamp };
		}
		case "branchSummary":
			return {
				role: "user",
				content: [
					{
						type: "text",
						text: BRANCH_SUMMARY_PREFIX + message.summary + BRANCH_SUMMARY_SUFFIX,
					},
				],
				timestamp: message.timestamp,
			};
		case "compactionSummary":
			return {
				role: "user",
				content: [
					{
						type: "text",
						text: COMPACTION_SUMMARY_PREFIX + message.summary + COMPACTION_SUMMARY_SUFFIX,
					},
				],
				timestamp: message.timestamp,
			};
		case "system":
		case "user":
		case "assistant":
		case "toolResult":
			return message as UserMessage;
		default:
			return undefined;
	}
}

function replaceMessageInPlace(target: Record<string, unknown>, replacement: Record<string, unknown>): void {
	for (const key of Object.keys(target)) {
		delete target[key];
	}
	Object.assign(target, replacement);
}

test("convertToLlm cache hits reuse custom message projections", () => {
	resetPerfProbe();
	const branch = createBranchSummaryMessage("branch", "from-1", "2020-01-01T00:00:00.000Z");
	const compaction = createCompactionSummaryMessage("compact", 42, "2020-01-01T00:00:00.000Z");
	const bash = bashExecution();
	const custom = createCustomMessage("note", "hello", true, undefined, "2020-01-01T00:00:00.000Z");

	const firstBranch = convertToLlm([branch])[0];
	const secondBranch = convertToLlm([branch])[0];
	assert.equal(firstBranch, secondBranch);

	const firstCompaction = convertToLlm([compaction])[0];
	const secondCompaction = convertToLlm([compaction])[0];
	assert.equal(firstCompaction, secondCompaction);

	const firstBash = convertToLlm([bash])[0];
	const secondBash = convertToLlm([bash])[0];
	assert.equal(firstBash, secondBash);

	const firstCustom = convertToLlm([custom])[0];
	const secondCustom = convertToLlm([custom])[0];
	assert.equal(firstCustom, secondCustom);

	assert.equal(perfProbe.convertCacheHits, 4);
});

test("excludeFromContext bashExecution caches filtered result", () => {
	resetPerfProbe();
	const excluded = bashExecution({ excludeFromContext: true });

	assert.deepEqual(convertToLlm([excluded]), []);
	assert.deepEqual(convertToLlm([excluded]), []);
	assert.equal(perfProbe.convertCacheHits, 1);
});

test("passthrough messages return same reference without cache hits", () => {
	resetPerfProbe();
	const msg = user("plain");

	const first = convertToLlm([msg])[0];
	const second = convertToLlm([msg])[0];

	assert.equal(first, msg);
	assert.equal(second, msg);
	assert.equal(perfProbe.convertCacheHits, 0);
});

test("invalidateConvertToLlmCacheForMessage drops stale custom projections", () => {
	resetPerfProbe();
	const branch = createBranchSummaryMessage("before", "from-1", "2020-01-01T00:00:00.000Z");

	const before = convertToLlm([branch])[0];
	invalidateConvertToLlmCacheForMessage(branch);
	replaceMessageInPlace(branch as unknown as Record<string, unknown>, {
		role: "branchSummary",
		summary: "after",
		fromId: "from-1",
		timestamp: branch.timestamp,
	});

	const after = convertToLlm([branch])[0];
	assert.notEqual(before, after);
	assert.match((after?.content as { type: "text"; text: string }[])[0]?.text ?? "", /after/);

	const cachedAgain = convertToLlm([branch])[0];
	assert.equal(after, cachedAgain);
	assert.equal(perfProbe.convertCacheHits, 1);
});

test("convertToLlm mixed batch matches uncached expectations", () => {
	resetPerfProbe();
	const branch = createBranchSummaryMessage("branch", "from-1", "2020-01-01T00:00:00.000Z");
	const compaction = createCompactionSummaryMessage("compact", 10, "2020-01-01T00:00:00.000Z");
	const bash = bashExecution();
	const custom = createCustomMessage("note", "custom-body", false, { x: 1 }, "2020-01-01T00:00:00.000Z");
	const excluded = bashExecution({ excludeFromContext: true, command: "secret" });
	const plainUser = user("user");
	const plainAssistant = assistant("assistant");

	const batch = [branch, compaction, bash, custom, excluded, plainUser, plainAssistant];
	const expected = batch
		.map((message) => expectedConvertUncached(message))
		.filter((message): message is UserMessage => message !== undefined);

	const converted = convertToLlm(batch);
	assert.deepEqual(converted, expected);

	convertToLlm(batch);
	assert.equal(perfProbe.convertCacheHits, 5);
});
