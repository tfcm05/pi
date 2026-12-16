declare module "highlight.js/lib/index.js" {
	// The default TokenTreeEmitter in the pinned highlight.js 10.x release.
	export interface HighlightNode {
		kind?: string;
		sublanguage?: boolean;
		children: (string | HighlightNode)[];
	}
	const hljs: {
		getLanguage(name: string): object | undefined;
		highlight(code: string, options: { language: string; ignoreIllegals: boolean }): {
			emitter: { root: HighlightNode };
			illegal: boolean;
			errorRaised?: Error;
		};
	};
	export default hljs;
}
