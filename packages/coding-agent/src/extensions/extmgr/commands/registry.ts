import type { ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { installPackage } from "../packages/install.ts";
import { promptRemove, removePackage, showInstalledPackagesList } from "../packages/management.ts";
import { showInteractive, showListOnly } from "../ui/unified.ts";
import { tokenizeArgs } from "../utils/command.ts";
import { notify } from "../utils/notify.ts";
import { isPackageSource } from "../utils/source.ts";
import { type CommandId, matchCommand } from "./completion.ts";
import { handleInstallSubcommand, INSTALL_USAGE } from "./install.ts";
import { handleTrashSubcommand } from "./trash.ts";
import { handleUpdateSubcommand } from "./update.ts";

const REMOVE_USAGE = "Usage: /extensions remove <npm:package|git:url|path>";

type CommandHandler = (tokens: string[], ctx: ExtensionCommandContext) => Promise<unknown> | void;

const handlers: Record<CommandId, CommandHandler> = {
  local: (_tokens, ctx) => (ctx.hasUI ? showInteractive(ctx) : showListOnly(ctx)),
  list: (_tokens, ctx) => showListOnly(ctx),
  installed: (_tokens, ctx) => showInstalledPackagesList(ctx),
  install: (tokens, ctx) =>
    tokens.length > 0 ? handleInstallSubcommand(tokens, ctx) : notify(ctx, INSTALL_USAGE, "info"),
  remove: (tokens, ctx) => {
    if (tokens.length > 0) return removePackage(tokens.join(" "), ctx);
    if (ctx.hasUI) return promptRemove(ctx);
    notify(ctx, REMOVE_USAGE, "info");
  },
  update: handleUpdateSubcommand,
  trash: handleTrashSubcommand,
};

function showExtensionsHelp(ctx: ExtensionCommandContext): void {
  notify(
    ctx,
    [
      "Extensions Manager",
      "",
      "  /extensions                  open the manager",
      "  /extensions list             list local extensions",
      "  /extensions installed        list installed packages",
      `  ${INSTALL_USAGE}   install a package`,
      "  /extensions remove <source>  remove a package",
      "  /extensions update [source]  update one package or all packages",
      "  /extensions trash [action]   manage removed extensions",
    ].join("\n"),
    "info"
  );
}

/**
 * Dispatch a subcommand. Returns false when the first token is not a command,
 * so the caller can treat it as a package source instead.
 */
export async function runExtensionsSubcommand(
  tokens: string[],
  ctx: ExtensionCommandContext
): Promise<boolean> {
  const [name = "local", ...args] = tokens;
  const command = matchCommand(name);
  if (!command) return false;
  // Await: pi retires the command context as soon as the handler returns.
  await handlers[command](args, ctx);
  return true;
}

export async function executeExtensionsCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
  const tokens = tokenizeArgs(args);
  if (await runExtensionsSubcommand(tokens, ctx)) return;

  const name = tokens[0];
  if (name && isPackageSource(name)) {
    await installPackage(args.trim(), ctx);
  } else if (ctx.hasUI) {
    const known = Object.keys(handlers).sort().join(", ");
    notify(ctx, `Unknown command: ${name ?? "(empty)"}. Try: ${known}`, "warning");
  } else {
    showExtensionsHelp(ctx);
  }
}
