import assert from "node:assert/strict";
import { test } from "node:test";
import { UndoStack } from "../src/input/undo-stack.ts";

test("default clone keeps the snapshot after the original changes", () => {
	const stack = new UndoStack<{ value: string }>();
	const state = { value: "old" };
	stack.push(state);
	state.value = "new";
	assert.deepEqual(stack.pop(), { value: "old" });
});

test("custom clone runs on push and not again on pop", () => {
	let calls = 0;
	const stack = new UndoStack<string[]>((state) => {
		calls += 1;
		return state.slice();
	});
	const state = ["a"];
	stack.push(state);
	assert.equal(calls, 1);
	state.push("b");
	const popped = stack.pop();
	assert.equal(calls, 1);
	assert.deepEqual(popped, ["a"]);
	assert.notEqual(popped, state);
});
