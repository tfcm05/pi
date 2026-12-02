/** Split a leading UTF-8 byte order mark from decoded text. */
export function splitBom(content: string): { bom: string; text: string } {
	return content.startsWith("\uFEFF") ? { bom: "\uFEFF", text: content.slice(1) } : { bom: "", text: content };
}

/** Remove a leading UTF-8 byte order mark from decoded text. */
export function stripBom(content: string): string {
	return splitBom(content).text;
}

/** 错误对象转文本。`Error` 取 `message`，其余值转字符串。 */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** 是否为普通对象（非 null、非数组）。用于校验外部 JSON 的结构。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 转义正则元字符，用于把字面量安全地拼进 `RegExp`。 */
export function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
