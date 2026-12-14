/**
 * Presentation for the edit tool.
 *
 * Renderers live apart from the implementation so a process that only displays tool output does not
 * load the execution path or its typebox parameter schema. `edit.ts` spreads these into its
 * definition, so the tool's public shape is unchanged.
 */

import { Box, Container, Spacer, Text } from "pi-tui/dist/runtime.js";
import type { TSchema } from "typebox";
import { renderDiff } from "../../ui-kit/diff.ts";
import type { Theme } from "../../ui-kit/theme/theme.ts";
import type { ToolDefinition } from "../tool-protocol.ts";
import type { EditToolDetails } from "./tool-details.ts";
import { computeEditsDiff, type Edit, type EditDiffError, type EditDiffResult } from "../files/edit-diff.ts";
import { renderToolPath, str } from "./render-utils.ts";

type EditPreview = EditDiffResult | EditDiffError;
export type EditRenderState = {
	callComponent?: EditCallRenderComponent;
};
type RenderableEditArgs = {
	path?: string;
	file_path?: string;
	edits?: Edit[];
	oldText?: string;
	newText?: string;
};
type EditCallRenderComponent = Box & {
	preview?: EditPreview;
	request?: { cwd: string; path: string; edits: Edit[]; controller: AbortController };
	settledError?: boolean;
};

function getRenderablePreviewInput(args: RenderableEditArgs | undefined): { path: string; edits: Edit[] } | null {
	if (!args) {
		return null;
	}

	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
	if (!path) {
		return null;
	}

	if (
		Array.isArray(args.edits) &&
		args.edits.length > 0 &&
		args.edits.every((edit) => typeof edit?.oldText === "string" && typeof edit?.newText === "string")
	) {
		return { path, edits: args.edits };
	}

	if (typeof args.oldText === "string" && typeof args.newText === "string") {
		return { path, edits: [{ oldText: args.oldText, newText: args.newText }] };
	}

	return null;
}

function updatePreview(
	component: EditCallRenderComponent,
	args: RenderableEditArgs | undefined,
	cwd: string,
	invalidate: () => void,
): void {
	const input = getRenderablePreviewInput(args);
	const previous = component.request;
	if (
		input &&
		previous &&
		previous.cwd === cwd &&
		previous.path === input.path &&
		previous.edits.length === input.edits.length &&
		previous.edits.every(
			({ oldText, newText }, i) => oldText === input.edits[i].oldText && newText === input.edits[i].newText,
		)
	) {
		return;
	}

	previous?.controller.abort();
	component.request = undefined;
	component.preview = undefined;
	if (!input) return;

	// Snapshot just the strings needed by the read. Arguments can change in place while it is pending.
	const controller = new AbortController();
	const edits = input.edits.map(({ oldText, newText }) => ({ oldText, newText }));
	component.request = { cwd, path: input.path, edits, controller };
	void computeEditsDiff(input.path, edits, cwd, controller.signal).then((preview) => {
		if (controller.signal.aborted) return;
		component.preview = preview;
		invalidate();
	});
}

function buildEditCallComponent(
	component: EditCallRenderComponent,
	args: RenderableEditArgs | undefined,
	theme: Theme,
	cwd: string,
	outputPad: number,
): EditCallRenderComponent {
	const { preview, settledError } = component;
	const error = settledError || (preview && "error" in preview);
	const bg = error ? "toolErrorBg" : preview ? "toolSuccessBg" : "toolPendingBg";
	component.setBgFn((text) => theme.bg(bg, text));
	component.setPaddingX(outputPad);
	component.clear();
	const path = renderToolPath(str(args?.file_path ?? args?.path), theme, cwd);
	component.addChild(new Text(`${theme.fg("toolTitle", theme.bold("edit"))} ${path}`, 0, 0));
	if (preview) {
		const body = "error" in preview ? theme.fg("error", preview.error) : renderDiff(preview.diff);
		component.addChild(new Spacer(1));
		component.addChild(new Text(body, 0, 0));
	}
	return component;
}

export const editRenderers: Pick<
	ToolDefinition<TSchema, EditToolDetails | undefined, EditRenderState>,
	"renderCall" | "renderResult"
> = {
	renderCall(args, theme, context) {
		const { lastComponent, state, cwd, outputPad } = context;
		const component: EditCallRenderComponent =
			lastComponent instanceof Box ? lastComponent : state.callComponent ?? new Box(1, 1);
		state.callComponent = component;
		const input = args as RenderableEditArgs | undefined;
		// Streaming arguments only need the header; completed calls already have the authoritative diff.
		if (context.isPartial && (context.argsComplete || component.request)) {
			updatePreview(component, context.argsComplete ? input : undefined, cwd, context.invalidate);
		}
		return buildEditCallComponent(component, input, theme, cwd, outputPad);
	},
	renderResult(result, _options, theme, context) {
		const call = context.state.callComponent;
		const diff = !context.isError ? result.details?.diff : undefined;
		if (call) {
			if (!context.isPartial || typeof diff === "string") {
				call.request?.controller.abort();
				call.request = undefined;
			}
			let changed = !!call.settledError !== context.isError;
			call.settledError = context.isError;
			if (typeof diff === "string") {
				const current = call.preview;
				changed ||= !current || "error" in current || current.diff !== diff;
				call.preview = { diff, firstChangedLine: result.details?.firstChangedLine };
			}
			if (changed) {
				buildEditCallComponent(call, context.args as RenderableEditArgs, theme, context.cwd, context.outputPad);
			}
		}

		let output: string | undefined;
		if (context.isError) {
			const message = result.content
				.filter((c) => c.type === "text")
				.map((c) => c.text)
				.join("\n");
			const preview = call?.preview;
			if (message && !(preview && "error" in preview && preview.error === message)) {
				output = theme.fg("error", message);
			}
		} else if (!call && diff) {
			output = renderDiff(diff);
		}
		const component = (context.lastComponent as Container | undefined) ?? new Container();
		component.clear();
		if (!output) {
			return component;
		}
		component.addChild(new Spacer(1));
		component.addChild(new Text(output, context.outputPad, 0));
		return component;
	},
};
