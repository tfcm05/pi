import type { AutocompleteItem } from "pi-tui";

// Keep descriptions and aliases available without loading the command handlers or their UI.
const COMMANDS = [
  ["local", "Open interactive manager (default)"],
  ["list", "List local extensions"],
  ["installed", "List installed packages"],
  ["install", "Install a package"],
  ["remove", "Remove an installed package", "uninstall"],
  ["update", "Preview or update selected packages"],
  ["trash", "List, restore, or purge local extension trash"],
] as const;

export type CommandId = (typeof COMMANDS)[number][0];

export function matchCommand(name: string): CommandId | undefined {
  const normalized = name.toLowerCase();
  return COMMANDS.find(([id, , alias]) => id === normalized || alias === normalized)?.[0];
}

function completeFrom(options: readonly string[], prefix: string): AutocompleteItem[] | null {
  const lower = prefix.toLowerCase();
  const matches = options.filter((option) => option.toLowerCase().startsWith(lower));
  return matches.length > 0 ? matches.map((value) => ({ value, label: value })) : null;
}

export function getExtensionsAutocompleteItems(
  prefix: string,
  getPackages: () => readonly string[]
): AutocompleteItem[] | null {
  const commandPrefix = (prefix ?? "").trimStart();
  if (commandPrefix.includes(" ")) {
    const trailingSpace = /\s$/.test(commandPrefix);
    const tokens = commandPrefix.replace(/^\//, "").split(/\s+/).filter(Boolean);
    const command = matchCommand(tokens.shift() ?? "");
    const activePrefix = trailingSpace ? "" : (tokens.pop() ?? "");
    if (tokens.length > 0) {
      return command === "trash" && tokens[0]?.toLowerCase() === "purge"
        ? completeFrom(["all"], activePrefix)
        : null;
    }

    if (command === "remove") return completeFrom(getPackages(), activePrefix);
    if (command === "update") return completeFrom(["--all", "--preview", ...getPackages()], activePrefix);
    if (command === "trash") return completeFrom(["list", "restore", "purge"], activePrefix);
    return command === "install" ? completeFrom(["--global", "--project"], activePrefix) : null;
  }

  const lower = (prefix ?? "").toLowerCase();
  const items = COMMANDS.flatMap(([id, description, ...aliases]) =>
    [id, ...aliases].map((value) => ({
      value,
      label: `${value} - ${description}${value === id ? "" : " (alias)"}`,
    }))
  ).filter((item) => item.label.toLowerCase().includes(lower));
  return items.length > 0 ? items : null;
}
