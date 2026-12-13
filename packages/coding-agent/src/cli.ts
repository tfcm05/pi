#!/usr/bin/env node
import * as nodeModule from "node:module";
import { isTruthyEnvFlag } from "./utils/process/env.ts";

async function runFullCli(): Promise<void> {
	const args = process.argv.slice(2);
	const worker = isTruthyEnvFlag(process.env.PI_DAEMON_WORKER);
	if (!worker && args[0] === "daemon") {
		console.error("请使用安装后的 pi 入口管理守护进程: pi daemon start|stop|status");
		process.exit(2);
	}

	// Match the bundled Node launcher's cache in source mode, without affecting SDK imports.
	nodeModule.enableCompileCache?.();
	const { printStaticMetadata } = await import("./cli/commands/setup.ts");
	if (!worker && !isTruthyEnvFlag(process.env.PI_PERF_PROBE) && printStaticMetadata(args)) return;

	const { main, setupCli } = await import("./main.ts");
	// The host import belongs here: compat-surface re-exports main, so main must not import api.
	setupCli(() => import("./api/extension-entry.ts"));
	if (worker) {
		const { runDaemonWorker, runWithCapturedExit } = await import("./cli/daemon-server.ts");
		void runDaemonWorker({ run: (request) => runWithCapturedExit(() => main(request)) });
		return;
	}
	await main(args);
}

void runFullCli();
