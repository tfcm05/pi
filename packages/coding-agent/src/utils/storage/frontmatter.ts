import type * as Yaml from "yaml";
import { lazyModule } from "../lazy.ts";
import { stripBom } from "../render/text.ts";

const loadYaml = lazyModule<typeof Yaml>("yaml", () => require("yaml"));

type ParsedFrontmatter<T extends Record<string, unknown>> = {
	frontmatter: T;
	body: string;
};

export const parseFrontmatter = <T extends Record<string, unknown> = Record<string, unknown>>(
	content: string,
): ParsedFrontmatter<T> => {
	const text = stripBom(content);
	const normalized = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
	const end = normalized.startsWith("---") ? normalized.indexOf("\n---", 3) : -1;
	if (end === -1) return { frontmatter: {} as T, body: normalized };

	const yaml = normalized.slice(4, end);
	const parsed: unknown = yaml ? loadYaml().parse(yaml) : undefined;
	return { frontmatter: (parsed ?? {}) as T, body: normalized.slice(end + 4).trim() };
};

export const stripFrontmatter = (content: string): string => parseFrontmatter(content).body;
