#!/usr/bin/env node
import { setExtensionHostProvider } from "./core/extensions/host/virtual-modules.ts";
import { setupCli } from "./cli/commands/setup.ts";
import { main } from "./main.ts";

// Root entry duty: the extension loader asks this provider when an extension first resolves
// `pi-coding-agent`. Registered here (not in main.ts) because compat-surface re-exports main,
// and a main.ts → api edge would close a runtime cycle through the API façade.
setExtensionHostProvider(() => import("./api/extension-entry.ts"));

setupCli();
main(process.argv.slice(2));
