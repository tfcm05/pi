import { renderLayoutDocument } from "../../render/layout.ts";
import { Stack, type StackChild, type StackOptions } from "./stack.ts";

export class HStack extends Stack {
	protected readonly layoutType = "hstack" as const;

	constructor(children: StackChild[] = [], options: StackOptions = {}) {
		super(children, options);
	}

	/** Document path: flatten via LAYOUT_NODE (same structure as the alt viewport layout). */
	override render(width: number): string[] {
		return renderLayoutDocument(this, width);
	}
}
