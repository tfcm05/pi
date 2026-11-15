/**
 * The codemode tool's input schema. Split from tool.ts so execute.ts (the sandbox runtime) can
 * reference `CodemodeToolInput` without importing tool.ts — tool.ts dynamically imports
 * execute.ts, and any static edge back would keep them a full-graph module cycle.
 */

import { type Static, Type } from "typebox";

export const codemodeSchema = Type.Object({
	code: Type.String({
		description: "Raw JavaScript source.",
	}),
});

export type CodemodeToolInput = Static<typeof codemodeSchema>;
