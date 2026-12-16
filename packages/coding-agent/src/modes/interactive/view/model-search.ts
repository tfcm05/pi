export interface ModelSearchItem {
	id: string;
	provider: string;
	name?: string;
}

const modelSearchTexts = new WeakMap<ModelSearchItem, ModelSearchItem & { text: string }>();

export function getModelSearchText(item: ModelSearchItem): string {
	const { id, provider, name } = item;
	const cached = modelSearchTexts.get(item);
	if (cached?.id === id && cached.provider === provider && cached.name === name) return cached.text;
	const text = `${id} ${provider} ${provider}/${id} ${provider} ${id}${name ? ` ${name}` : ""}`;
	modelSearchTexts.set(item, { id, provider, name, text });
	return text;
}

const splitModelLabel = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const modelLabels = new WeakMap<object, { id: string; name: string; label?: string }>();

/**
 * Returns the model name when it has words the ID does not, e.g. a renamed override like
 * "MiniMax M3 [rasmus@openrouter, parasail]" for "minimax/minimax-m3". Names that only
 * restate the ID with different casing, separators, or a dropped namespace/version suffix
 * ("Claude Sonnet 4.5 (EU)" for "eu.anthropic.claude-sonnet-4-5-20250929-v1:0") return undefined.
 */
export function getDistinctModelName(item: { id: string; name?: string }): string | undefined {
	const { id } = item;
	const name = item.name?.trim();
	if (!name || name === id) return undefined;
	const cached = modelLabels.get(item);
	if (cached?.id === id && cached.name === name) return cached.label;

	const idWords = splitModelLabel(id);
	const compactId = idWords.join("");
	// Single-character words must match a whole ID token: "4" is not covered by "mistral-small-2603".
	const covered = splitModelLabel(name).every((word) => word.length === 1 ? idWords.includes(word) : compactId.includes(word));
	const label = covered ? undefined : name;
	modelLabels.set(item, { id, name, label });
	return label;
}

/**
 * The /model selector search should rank exact provider-prefixed queries before proxy-provider IDs
 * like openrouter/openai/gpt-5, so keep the bare model ID out of the leading position.
 */
export function getModelSelectorSearchText(item: ModelSearchItem): string {
	const { id, provider } = item;
	const name = item.name ? ` ${item.name}` : "";
	return `${provider} ${provider}/${id} ${provider} ${id}${name}`;
}
