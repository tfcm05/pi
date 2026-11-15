import { type ExtensionCommandContext } from "../../../core/extensions/index.ts";
import { type AutocompleteItem } from "pi-tui";
import { promptRemove, removePackage, showInstalledPackagesList } from "../packages/management.ts";
import { showInteractive, showListOnly } from "../ui/unified.ts";
import { notify } from "../utils/notify.ts";
import { getLocalCompletionIndex } from "./completion.ts";
import { handleInstallSubcommand, INSTALL_USAGE } from "./install.ts";
import { handleTrashSubcommand } from "./trash.ts";
import { type CommandDefinition } from "./types.ts";
import { handleUpdateSubcommand } from "./update.ts";

const REMOVE_USAGE = "Usage: /extensions remove <npm:package|git:url|path>";

const COMMANDS: readonly CommandDefinition[] = [
  {
    id: "local",
    description: "Open interactive manager (default)",
    run: (_tokens, ctx) => (ctx.hasUI ? showInteractive(ctx) : showListOnly(ctx)),
  },
  {
    id: "list",
    description: "List local extensions",
    run: (_tokens, ctx) => showListOnly(ctx),
  },
  {
    id: "installed",
    description: "List installed packages",
    run: (_tokens, ctx) => showInstalledPackagesList(ctx),
  },
  {
    id: "install",
    description: "Install a package",
    run: (tokens, ctx) =>
      tokens.length > 0 ? handleInstallSubcommand(tokens, ctx) : notify(ctx, INSTALL_USAGE, "info"),
  },
  {
    id: "remove",
    description: "Remove an installed package",
    aliases: ["uninstall"],
    run: (tokens, ctx) => {
      if (tokens.length > 0) {
        void removePackage(tokens.join(" "), ctx);
        return;
      }
      if (ctx.hasUI) return promptRemove(ctx);
      notify(ctx, REMOVE_USAGE, "info");
    },
  },
  {
    id: "update",
    description: "Preview or update selected packages",
    run: (tokens, ctx) => handleUpdateSubcommand(tokens, ctx),
  },
  {
    id: "trash",
    description: "List, restore, or purge local extension trash",
    run: (tokens, ctx) => void handleTrashSubcommand(tokens, ctx),
  },
];

function matchCommand(name: string): CommandDefinition | undefined {
  const normalized = name.toLowerCase();
  return COMMANDS.find((command) => command.id === normalized || command.aliases?.includes(normalized));
}

export function showExtensionsHelp(ctx: ExtensionCommandContext): void {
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
  const [name, ...args] = tokens;
  const command = name === undefined ? matchCommand("local") : matchCommand(name);
  if (!command) return false;
  // Await: pi retires the command context as soon as the handler returns.
  await command.run(args, ctx);
  return true;
}

export function showUnknownCommandMessage(rawSubcommand: string | undefined, ctx: ExtensionCommandContext): void {
  const known = [...COMMANDS.map((command) => command.id)].sort().join(", ");
  notify(ctx, `Unknown command: ${rawSubcommand ?? "(empty)"}. Try: ${known}`, "warning");
}

function completeFrom(options: readonly string[], prefix: string): AutocompleteItem[] | null {
  const matches = options.filter((option) => option.toLowerCase().startsWith(prefix.toLowerCase()));
  return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
}

export function getExtensionsAutocompleteItems(prefix: string): AutocompleteItem[] | null {
  const commandPrefix = (prefix ?? "").trimStart();
  if (commandPrefix.includes(" ")) {
    const trailingSpace = /\s$/.test(commandPrefix);
    const tokens = commandPrefix.replace(/^\//, "").split(/\s+/).filter(Boolean);
    const command = tokens.shift()?.toLowerCase() ?? "";
    const activePrefix = trailingSpace ? "" : (tokens.pop() ?? "");
    if (tokens.length > 0) {
      return command === "trash" && tokens[0]?.toLowerCase() === "purge"
        ? completeFrom(["all"], activePrefix)
        : null;
    }

    const installed = getLocalCompletionIndex().installedPackages;
    if (command === "remove" || command === "uninstall") return completeFrom(installed, activePrefix);
    if (command === "update") return completeFrom(["--all", "--preview", ...installed], activePrefix);
    if (command === "trash") return completeFrom(["list", "restore", "purge"], activePrefix);
    return command === "install" ? completeFrom(["--global", "--project"], activePrefix) : null;
  }

  const safePrefix = (prefix ?? "").toLowerCase();
  const items = COMMANDS.flatMap((command) =>
    [command.id, ...(command.aliases ?? [])].map((value) => ({
      value,
      label: `${value} - ${command.description}${value === command.id ? "" : " (alias)"}`,
    }))
  );
  const filtered = items.filter(
    (item) => item.value.toLowerCase().startsWith(safePrefix) || item.label.toLowerCase().includes(safePrefix)
  );
  return filtered.length > 0 ? filtered : null;
}
