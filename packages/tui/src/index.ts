// Core TUI interfaces and classes

export { Marked, type Token, type Tokens } from "marked";
// Autocomplete support
export {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	CombinedAutocompleteProvider,
	type SlashCommand,
} from "./input/autocomplete.ts";
// Colors and styling
export {
	backgroundAnsi,
	type Color,
	type ColorMixSpace,
	colorToHex,
	colorToOkhsl,
	colorToOklch,
	colorToRgb,
	foregroundAnsi,
	type IndexedColor,
	indexedColor,
	mixColors,
	type OkhslChannels,
	type OklchChannels,
	type OklchColorValue,
	okhslColor,
	oklchColor,
	parseColor,
	type RgbColorValue,
	rgbColor,
	styleText,
	styleTextWithAnsi,
	type TerminalColorMode,
	type TextAttributes,
	type TextStyle,
} from "./render/colors.ts";
// Components
export { Box } from "./components/layout/box.ts";
export { CancellableLoader } from "./components/feedback/cancellable-loader.ts";
export { Editor, type EditorOptions, type EditorTheme } from "./components/input/editor.ts";
export { HStack } from "./components/layout/h-stack.ts";
export {
	Image,
	type ImageOptions,
	type ImageTheme,
	type ImageTranscoder,
	setImageTranscoder,
} from "./components/media/image.ts";
export { Input } from "./components/input/input.ts";
export { Loader, type LoaderIndicatorOptions } from "./components/feedback/loader.ts";
export { type DefaultTextStyle, Markdown, type MarkdownOptions, type MarkdownTheme } from "./components/text/markdown.ts";
export { MouseRegion, type MouseRegionHandler } from "./components/layout/mouse-region.ts";
export {
	ScrollView,
	type ScrollViewOptions,
	type ScrollViewScrollbar,
	type ScrollViewScrollToOptions,
} from "./components/layout/scroll-view.ts";
export {
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SelectListTheme,
	type SelectListTruncatePrimaryContext,
} from "./components/lists/select-list.ts";
export { type SettingItem, SettingsList, type SettingsListTheme } from "./components/lists/settings-list.ts";
export { Spacer } from "./components/layout/spacer.ts";
export { Text, type TextOptions, type TextOverflow } from "./components/text/text.ts";
export { TruncatedText } from "./components/text/truncated-text.ts";
export {
	type StackChild,
	type StackEntry,
	type StackEntryOptions,
	type StackOptions,
	VStack,
} from "./components/layout/v-stack.ts";
// Editor component interface (for custom editors)
export type { EditorComponent } from "./input/editor-component.ts";
// Fuzzy matching
export { type FuzzyMatch, fuzzyFilter, fuzzyMatch } from "./input/fuzzy.ts";
export {
	centeredVisibleRange,
	clampIndex,
	type ListEdge,
	type MoveOptions,
	pageIndex,
	stepIndex,
	wrapStep,
} from "./input/list-navigation.ts";
// Keybindings
export {
	getKeybindings,
	getSelectPageIndex,
	type Keybinding,
	type KeybindingConflict,
	type KeybindingDefinition,
	type KeybindingDefinitions,
	type Keybindings,
	type KeybindingsConfig,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
} from "./input/keybindings.ts";
// Keyboard input handling
export {
	decodeKittyPrintable,
	isKeyRelease,
	isKeyRepeat,
	isKittyProtocolActive,
	Key,
	type KeyEventType,
	type KeyId,
	matchesKey,
	parseKey,
	setKittyProtocolActive,
} from "./input/keys.ts";
// LaTeX rendering (lazy chunk; ensureLatexLoaded / first Markdown with latex kicks it)
export {
	type RenderLatexOptions,
	ensureLatexLoaded,
	getRenderLatex,
	renderLatex,
} from "./render/latex.lazy.ts";
// Native platform integration
export { getNativeClipboard, type NativeClipboard } from "./terminal/native-platform.ts";
export { oklabToOkhslLightness } from "./render/oklab.ts";
// Program status reporting (OSC 7501)
export { formatProgramStatus, type ProgramStatus } from "./terminal/program-status.ts";
// Program resume reporting (OSC 7577)
export {
	formatProgramResume,
	formatProgramResumeClear,
	type ProgramResumeCommand,
	type ProgramResumeSender,
	takeProgramResumeToken,
} from "./terminal/program-resume.ts";
export { componentParent, linkComponentParent } from "./render/component-tree.ts";
export { markAlwaysDirty, markComponentDirty } from "./render/render-context.ts";
// Input buffering for batch splitting
export { StdinBuffer, type StdinBufferEventMap, type StdinBufferOptions } from "./terminal/stdin-buffer.ts";
// Terminal interface and implementations
export { isAppleTerminalSession, ProcessTerminal, type Terminal } from "./terminal/terminal.ts";
// Terminal colors
export {
	parseTerminalColorSchemeReport,
	type RgbColor,
	type TerminalColorScheme,
	type TerminalColors,
} from "./render/terminal-colors.ts";
// Terminal image support
export {
	allocateImageId,
	type CellDimensions,
	calculateImageRows,
	deleteAllKittyImages,
	deleteKittyImage,
	detectCapabilities,
	encodeITerm2,
	encodeKitty,
	getCapabilities,
	getCellDimensions,
	getGifDimensions,
	getImageDimensions,
	getJpegDimensions,
	getPngDimensions,
	getTerminalColorMode,
	getWebpDimensions,
	hyperlink,
	type ImageDimensions,
	type ImageProtocol,
	type ImageRenderOptions,
	imageFallback,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCapabilityOverrides,
	setCellDimensions,
	type TerminalCapabilities,
} from "./terminal/terminal-image.ts";
export {
	type Component,
	Container,
	CURSOR_MARKER,
	compositeTuiLine,
	type Focusable,
	isFocusable,
	isViewportTUI,
	type OverlayAnchor,
	type OverlayBounds,
	type OverlayHandle,
	type OverlayMargin,
	type OverlayOptions,
	type OverlayUnfocusOptions,
	renderFakeCursor,
	type SizeValue,
	TranscriptContainer,
	type TUI,
	type TuiInputListener,
	type TuiInputListenerResult,
	type TuiMode,
	type TuiMouseButton,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	type TuiMouseEventType,
	type TuiStopOptions,
	type ViewportTUI,
} from "./tui.ts";
export { TuiAltScreen, type TuiAltScreenOptions } from "./tui-alt-screen.ts";
export { TuiMainScreen, type TuiMainScreenRenderState } from "./tui-main-screen.ts";
// Text metrics, wrapping, truncation
export { stripTerminalSequences } from "./text/ansi.ts";
export { getOsc8LinkAtColumn, replaceControlCharacters, visibleWidth } from "./text/width.ts";
export { wrapTextWithAnsi } from "./text/wrap.ts";
export { sliceByColumn, truncateToWidth } from "./text/truncate.ts";
export type { WheelScrollLines } from "./input/wheel-scroll.ts";
