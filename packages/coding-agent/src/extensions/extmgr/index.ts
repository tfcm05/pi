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
import { type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "../../core/extensions/index.ts";
import { Key } from "pi-tui";
import { warmLocalCompletionIndex } from "./commands/completion.ts";
import {
  getExtensionsAutocompleteItems,
  runExtensionsSubcommand,
  showExtensionsHelp,
  showUnknownCommandMessage,
} from "./commands/registry.ts";
import { invalidatePackageCatalog } from "./packages/catalog.ts";
import { installPackage } from "./packages/install.ts";
import { tokenizeArgs } from "./utils/command.ts";
import { isPackageSource } from "./utils/source.ts";
import { logWarning, setConsoleDiagnosticsEnabled } from "./utils/log.ts";
import { isProjectTrusted } from "./utils/mode.ts";
import { clearReloadRequired } from "./utils/reload-state.ts";
import { updateExtmgrStatus } from "./utils/status.ts";

async function executeExtensionsCommand(
  args: string,
  ctx: ExtensionCommandContext
): Promise<void> {
  const tokens = tokenizeArgs(args);
  if (await runExtensionsSubcommand(tokens, ctx)) return;

  const rawSubcommand = tokens[0];
  if (rawSubcommand && isPackageSource(rawSubcommand)) {
    await installPackage(args.trim(), ctx);
    return;
  }

  if (ctx.hasUI) {
    showUnknownCommandMessage(rawSubcommand, ctx);
  } else {
    showExtensionsHelp(ctx);
  }
}

export default function extensionsManager(pi: ExtensionAPI) {
  pi.registerCommand("extensions", {
    description: "Manage local extensions and installed packages",
    getArgumentCompletions: getExtensionsAutocompleteItems,
    handler: async (args, ctx) => {
      await executeExtensionsCommand(args, ctx);
    },
  });

  pi.registerShortcut(Key.ctrlAlt("e"), {
    description: "Open the extensions manager",
    handler: async (ctx) => {
      // Shortcut contexts satisfy everything the manager uses at runtime
      // (ui, cwd, trust); command-only members like reload() are guarded.
      await executeExtensionsCommand("", ctx as ExtensionCommandContext);
    },
  });

  // The context of the running session. pi retires it on reload and session
  // replacement, so background work must look it up instead of capturing it.
  let activeCtx: ExtensionContext | undefined;

  pi.on("session_start", async (event, ctx) => {
    activeCtx = ctx;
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

    // Both are niceties: never let either hold up session start.
    warmLocalCompletionIndex(ctx.cwd, isProjectTrusted(ctx));
    setImmediate(() => {
      if (activeCtx !== ctx) return;
      updateExtmgrStatus(ctx).catch((err) => {
        logWarning("Status update failed:", err);
      });
    });
  });

  pi.on("session_shutdown", () => {
    activeCtx = undefined;
  });
}
