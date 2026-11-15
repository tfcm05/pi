#!/usr/bin/env node
import { APP_NAME } from "./utils/storage/config.ts";
import { configureHttpDispatcher } from "./models/observability/http-dispatcher.ts";
import { main } from "./main.ts";
import { setExtensionHostProvider } from "./core/extensions/host/virtual-modules.ts";

// Root entry duty (see cli.ts): bind the extension host namespace lazily via api/.
setExtensionHostProvider(() => import("./api/extension-entry.ts"));

process.title = `${APP_NAME}-rpc`;
process.env.PI_CODING_AGENT = "true";
process.env.AI_AGENT = "pi";
process.emitWarning = (() => {}) as typeof process.emitWarning;

configureHttpDispatcher();

main(["--mode", "rpc", ...process.argv.slice(2)]);
