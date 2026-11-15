/**
 * Notifications that work in both the TUI and non-interactive modes.
 */
import { type ExtensionCommandContext, type ExtensionContext } from "../../../core/extensions/index.ts";

export function notify(
  ctx: ExtensionCommandContext | ExtensionContext,
  message: string,
  level: "info" | "warning" | "error" = "info"
): void {
  if (ctx.hasUI) {
    ctx.ui.notify(message, level);
    return;
  }
  console.log(level === "error" ? `Error: ${message}` : message);
}
