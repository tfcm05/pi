/**
 * Extensions Manager - manage local extensions and installed packages
 *
 * Based on pi-extmgr (https://github.com/ayagmar/pi-extmgr), MIT licensed:
 *
 * MIT License
 *
 * Copyright (c) 2026 Abdeslam Yassine Agmar
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/index.ts";
import { Key } from "pi-tui/dist/runtime.js";
import { lazyModule, needsEsmPreload } from "../../utils/lazy.ts";
import { getExtensionsAutocompleteItems } from "./commands/completion.ts";
import type * as Commands from "./commands/registry.ts";
import { invalidatePackageCatalog } from "./packages/catalog.ts";
import { listConfiguredPackageSources } from "./packages/package-settings.ts";
import { logWarning, setConsoleDiagnosticsEnabled } from "./utils/log.ts";
import { isProjectTrusted } from "./utils/mode.ts";
import { clearReloadRequired } from "./utils/reload-state.ts";
import { updateExtmgrStatus } from "./utils/status.ts";

const loadCommands = lazyModule<typeof Commands>(
  "./commands/registry.js",
  () => require("./commands/registry.js"),
  import.meta.url
);

async function execute(args: string, ctx: ExtensionCommandContext): Promise<void> {
  if (needsEsmPreload) await loadCommands.preload("extmgr-commands");
  await loadCommands().executeExtensionsCommand(args, ctx);
}

export default function extensionsManager(pi: ExtensionAPI) {
  let getPackages: () => readonly string[] = () => [];

  pi.registerCommand("extensions", {
    description: "Manage local extensions and installed packages",
    getArgumentCompletions: (prefix) => getExtensionsAutocompleteItems(prefix, getPackages),
    handler: execute,
  });

  pi.registerShortcut(Key.ctrlAlt("e"), {
    description: "Open the extensions manager",
    handler: async (ctx) => {
      // Shortcut contexts satisfy everything the manager uses at runtime
      // (ui, cwd, trust); command-only members like reload() are guarded.
      await execute("", ctx as ExtensionCommandContext);
    },
  });

  pi.on("session_start", async (event, ctx) => {
    // The initial footer and completions share one settings read. An in-flight footer
    // from a retired session must never read the next session's project settings.
    let packages: string[] | undefined;
    const sessionPackages = (): readonly string[] => {
      if (getPackages !== sessionPackages) return [];
      try {
        return (packages ??= listConfiguredPackageSources(ctx.cwd, isProjectTrusted(ctx)));
      } catch {
        return [];
      }
    };
    getPackages = sessionPackages;
    setConsoleDiagnosticsEnabled(ctx.mode !== "tui");
    // Another pi process may have changed the package list since the cache was built.
    invalidatePackageCatalog();

    if (event.reason === "reload") {
      // A stale marker is harmless; an unwritable cache dir must not stop
      // the session from starting up.
      await clearReloadRequired().catch((error) => {
        logWarning("Failed to clear the reload-required marker:", error);
      });
    }

    if (!ctx.hasUI) return;
    setImmediate(() => {
      if (getPackages === sessionPackages) void updateExtmgrStatus(ctx, sessionPackages);
    });
  });

  pi.on("session_shutdown", () => {
    getPackages = () => [];
  });
}
