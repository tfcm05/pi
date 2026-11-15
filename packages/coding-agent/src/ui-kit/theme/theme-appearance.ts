/**
 * Light or dark terminal appearance, shared by `theme.ts` and `system-theme.ts`.
 */

/** The two terminal backgrounds a theme is drawn for. */
export type TerminalTheme = "dark" | "light";

/** Alias used where the appearance of the *theme* (not the terminal) is meant. */
export type ThemeAppearance = TerminalTheme;
