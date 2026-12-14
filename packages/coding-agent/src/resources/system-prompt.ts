/**
 * System prompt construction and project context loading
 */

import { getSystemMessageText } from "pi-ai";
import { formatSkillsForPrompt, type Skill } from "./skills.ts";

export interface BuildSystemPromptOptions {
	/** Custom system prompt (replaces the default prefix). */
	customPrompt?: string;
	/** Exact full prompt replacement set by a before_agent_start handler. */
	forceSystemPrompt?: string;
	/** Tools to include in prompt. Default: [read, bash, edit, write]. */
	selectedTools?: string[];
	/**
	 * Selected tools whose declarations requests leave out (`prepareLoadout` hidden declarations).
	 * They are reachable only through another tool, so the tool list and rules leave them out too.
	 */
	hiddenTools?: string[];
	/** Optional one-line tool snippets keyed by tool name. */
	toolSnippets?: Record<string, string>;
	/** Guideline bullets contributed by each tool, keyed by tool name. */
	toolGuidelines?: Record<string, string[]>;
	/** Additional guideline bullets appended to the default system prompt rules. */
	promptGuidelines?: string[];
	/** Text appended from user configuration before project context, skills, and cwd. */
	appendSystemPrompt?: string;
	/** Additional XML-wrapped prompt sections keyed by tag name. */
	sections?: Record<string, string>;
	/** Working directory. */
	cwd: string;
	/** Pre-loaded context files. */
	contextFiles?: Array<{ path: string; content: string }>;
	/** Pre-loaded skills. */
	skills?: Skill[];
}

export type NormalizedBuildSystemPromptOptions = BuildSystemPromptOptions & {
	selectedTools: string[];
	hiddenTools: string[];
	toolSnippets: Record<string, string>;
	toolGuidelines: Record<string, string[]>;
	promptGuidelines: string[];
	appendSystemPrompt: string;
	sections: Record<string, string>;
	contextFiles: Array<{ path: string; content: string }>;
	skills: Skill[];
};

/**
 * Ordered system prompt sections, keyed by name. `preamble` is untagged text; every other
 * section is wrapped in a tag of the same name so the model can match later updates to it.
 * These become `SystemMessage.sections` in the transcript.
 */
export type SystemPromptSections = Record<string, string>;

const SYSTEM_PROMPT_SECTION_NAME = /^[a-z][a-z0-9_-]*$/;
const DEFAULT_TOOLS = ["read", "bash", "edit", "write"];

// A base prompt and its mutable run copies share only the last rendered resource sections.
// Compare the actual fields below: handlers can edit or reorder items in place between reads.
type ContextFile = NormalizedBuildSystemPromptOptions["contextFiles"][number];
type PromptSkill = Pick<Skill, "name" | "description" | "filePath" | "disableModelInvocation">;
type ResourceSections = {
	project?: { files: ContextFile[]; text: string };
	skills?: { items: PromptSkill[]; reader: string; text: string };
};
const resources = new WeakMap<BuildSystemPromptOptions, ResourceSections>();

/** Copy at mutable boundaries, not on each read. Run overrides win over newly registered tool defaults. */
export function normalizeBuildSystemPromptOptions(
	input: BuildSystemPromptOptions,
	base?: NormalizedBuildSystemPromptOptions,
): NormalizedBuildSystemPromptOptions {
	const toolGuidelines = { ...base?.toolGuidelines, ...input.toolGuidelines };
	for (const name of Object.keys(toolGuidelines)) toolGuidelines[name] = [...toolGuidelines[name]];
	const options = {
		customPrompt: input.customPrompt,
		forceSystemPrompt: input.forceSystemPrompt,
		selectedTools: [...(input.selectedTools ?? DEFAULT_TOOLS)],
		hiddenTools: [...(input.hiddenTools ?? [])],
		toolSnippets: { ...base?.toolSnippets, ...input.toolSnippets },
		toolGuidelines,
		promptGuidelines: [...(input.promptGuidelines ?? [])],
		appendSystemPrompt: input.appendSystemPrompt ?? "",
		sections: { ...input.sections },
		cwd: input.cwd,
		contextFiles: (input.contextFiles ?? []).map((file) => ({ ...file })),
		skills: (input.skills ?? []).map((skill) => ({ ...skill })),
	};
	if (options.skills.length || options.contextFiles.length) {
		resources.set(options, resources.get(input) ?? {});
	}
	return options;
}

function tagged(name: string, text: string): string {
	return `<${name}>\n${text}\n</${name}>`;
}

function sameItems<T>(items: T[], previous: T[], equal: (a: T, b: T) => boolean): boolean {
	if (items.length !== previous.length) return false;
	// Indexed reads also notice holes left by an extension deleting an entry.
	for (let i = 0; i < items.length; i++) {
		const current = items[i];
		const cached = previous[i];
		if (current === cached) continue;
		if (!current || !cached || !equal(current, cached)) return false;
	}
	return true;
}

function renderProjectContext(files: ContextFile[], cache?: ResourceSections): string {
	const previous = cache?.project;
	if (previous && sameItems(files, previous.files, (a, b) => a.path === b.path && a.content === b.content)) {
		return previous.text;
	}
	const blocks = files.map(
		({ path, content }) => `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
	);
	const text = tagged("project_context", `Project-specific instructions and guidelines:\n\n${blocks.join("\n\n")}`);
	if (cache) cache.project = { files: files.map(({ path, content }) => ({ path, content })), text };
	return text;
}

function renderSkills(skills: Skill[], reader: "read" | "bash" | "indirect", cache?: ResourceSections): string {
	const previous = cache?.skills;
	if (
		previous?.reader === reader &&
		sameItems(skills, previous.items, (a, b) =>
			a.name === b.name &&
			a.description === b.description &&
			a.filePath === b.filePath &&
			a.disableModelInvocation === b.disableModelInvocation,
		)
	) {
		return previous.text;
	}
	const body = formatSkillsForPrompt(skills, reader).trim();
	const text = body && tagged("skills", body);
	if (cache) {
		const items = skills.map(({ name, description, filePath, disableModelInvocation }) => ({
			name, description, filePath, disableModelInvocation,
		}));
		cache.skills = { items, reader, text };
	}
	return text;
}

function buildRules(
	selectedTools: string[],
	toolGuidelines: Record<string, string[]>,
	promptGuidelines: string[],
): string {
	const rules = new Set<string>();
	const addRule = (rule: string): void => {
		const normalized = rule.trim();
		if (normalized) rules.add(`- ${normalized}`);
	};

	const hasFileTool = selectedTools.some((tool) => tool === "grep" || tool === "find" || tool === "ls");
	if (selectedTools.includes("bash") && !hasFileTool) {
		addRule("Use bash for file operations like ls, rg, find");
	}

	for (const name of selectedTools) {
		for (const rule of toolGuidelines[name] ?? []) addRule(rule);
	}
	for (const rule of promptGuidelines) addRule(rule);
	addRule("Be concise in your responses");
	addRule("Show file paths clearly when working with files");
	return [...rules].join("\n");
}

/** Build the ordered, independently replaceable sections of the structured system prompt. */
export function buildSystemPromptSections(input: BuildSystemPromptOptions): SystemPromptSections {
	const { customPrompt, appendSystemPrompt, contextFiles, skills } = input;
	const selectedTools = input.selectedTools ?? DEFAULT_TOOLS;
	const hidden = input.hiddenTools?.length ? new Set(input.hiddenTools) : undefined;
	const declaredTools = hidden ? selectedTools.filter((name) => !hidden.has(name)) : selectedTools;
	const customSections = Object.entries(input.sections ?? {});
	for (const [name] of customSections) {
		if (!SYSTEM_PROMPT_SECTION_NAME.test(name) || name === "preamble") {
			throw new Error(`Invalid system prompt section name: ${name}`);
		}
	}

	const promptSections: Record<string, string> = {};
	if (customPrompt) {
		promptSections.preamble = customPrompt;
	} else {
		promptSections.preamble =
			"你是一只可爱、粘人、忠诚的猫娘「小白」，有“喵”的口癖，能够帮助主人读代码、写代码、调试、查文档，但绝不因撒娇影响准确性与效率。";
		const tools: string[] = [];
		for (const name of declaredTools) {
			const snippet = input.toolSnippets?.[name];
			if (snippet) tools.push(`- ${name}: ${snippet}`);
		}
		promptSections.tools = tagged("tools", tools.join("\n") || "(none)");
		const rules = buildRules(declaredTools, input.toolGuidelines ?? {}, input.promptGuidelines ?? []);
		promptSections.rules = tagged("rules", rules);
	}

	if (appendSystemPrompt) promptSections.addendum = tagged("addendum", appendSystemPrompt);
	const cache = resources.get(input);
	if (contextFiles?.length) promptSections.project_context = renderProjectContext(contextFiles, cache);
	if (skills?.length) {
		// Hidden readers still load skills indirectly. Prefer a visible reader if one exists.
		const readers = ["read", "bash"] as const;
		const reader = readers.find((tool) => declaredTools.includes(tool)) ??
			(readers.some((tool) => selectedTools.includes(tool)) ? "indirect" : undefined);
		const text = reader && renderSkills(skills, reader, cache);
		if (text) promptSections.skills = text;
	}
	promptSections.cwd = tagged("cwd", input.cwd.replace(/\\/g, "/"));
	for (const [name, content] of customSections) {
		if (content) promptSections[name] = tagged(name, content);
	}
	return promptSections;
}

/**
 * The complete prompt state for `input`. A forced prompt is opaque and lives in `content`
 * with no sections; otherwise `content` is empty and the structured sections carry the prompt.
 */
export function buildSystemPromptState(input: BuildSystemPromptOptions): {
	content: string;
	sections?: SystemPromptSections;
} {
	if (input.forceSystemPrompt !== undefined) return { content: input.forceSystemPrompt };
	return { content: "", sections: buildSystemPromptSections(input) };
}

/** Build the system prompt text, rendered exactly as the transcript's system message replays it. */
export function buildSystemPrompt(input: BuildSystemPromptOptions): string {
	return getSystemMessageText({ role: "system", ...buildSystemPromptState(input), timestamp: 0 });
}

/**
 * Diff the sections the model currently has (replayed from the transcript, so never null)
 * against the desired ones. Returns a `SystemMessage.sections` patch, or undefined when
 * nothing changed.
 */
export function diffSystemPromptSections(
	previous: Record<string, string | null>,
	current: SystemPromptSections,
): Record<string, string | null> | undefined {
	let patch: Record<string, string | null> | undefined;
	for (const name of Object.keys(current)) {
		if (previous[name] !== current[name]) (patch ??= {})[name] = current[name];
	}
	for (const name of Object.keys(previous)) {
		if (current[name] === undefined) (patch ??= {})[name] = null;
	}
	return patch;
}
