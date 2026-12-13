#!/usr/bin/env node
import { APP_NAME } from "./utils/storage/config.ts";
import { main, setupCli } from "./main.ts";

setupCli(() => import("./api/extension-entry.ts"), `${APP_NAME}-rpc`);
main(["--mode", "rpc", ...process.argv.slice(2)]);
