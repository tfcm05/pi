/**
 * UI capability helpers
 */
import { type ExtensionCommandContext, type ExtensionContext } from "../../../core/extensions/index.ts";
import { notify } from "./notify.ts";

type AnyContext = ExtensionCommandContext | ExtensionContext;

type UICapability = "none" | "dialog" | "custom";

/** Missing trust information is intentionally treated as untrusted. */
export function isProjectTrusted(ctx: AnyContext): boolean {
  return typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted();
}

function getUICapability(ctx: AnyContext): UICapability {
  if (!ctx.hasUI) {
    return "none";
  }

  return ctx.mode === "tui" && typeof ctx.ui?.custom === "function" ? "custom" : "dialog";
}

export function hasCustomUI(ctx: AnyContext): boolean {
  return getUICapability(ctx) === "custom";
}

export function requireUI(ctx: ExtensionCommandContext, featureName: string): boolean {
  if (!ctx.hasUI) {
    notify(
      ctx,
      `${featureName} requires interactive mode. Use command line arguments instead.`,
      "warning"
    );
    return false;
  }
  return true;
}

/**
 * Run an operation and report a failure instead of throwing. `errorMessage`
 * prefixes the cause; it never replaces it, since the cause is often the
 * only actionable part ("Destination already exists: …").
 */
export async function tryOperation<T>(
  ctx: ExtensionCommandContext,
  operation: () => Promise<T>,
  errorMessage?: string
): Promise<T | undefined> {
  try {
    return await operation();
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    const msg =
      !errorMessage || !cause || cause.startsWith(errorMessage)
        ? cause || errorMessage || "Operation failed"
        : `${errorMessage}: ${cause}`;
    notify(ctx, msg, "error");
    return undefined;
  }
}
