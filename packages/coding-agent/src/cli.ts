#!/usr/bin/env node
import { isTruthyEnvFlag } from "./utils/process/env.ts";

async function runFullCli(): Promise<void> {
	const { setExtensionHostProvider } = await import("./core/extensions/host/virtual-modules.ts");
	const { setupCli } = await import("./cli/commands/setup.ts");
	const { runDaemonWorker, runWithCapturedExit } = await import("./cli/daemon-server.ts");
	const { main } = await import("./main.ts");

	// Root entry duty: the extension loader asks this provider when an extension first resolves
	// `pi-coding-agent`. Registered here (not in main.ts) because compat-surface re-exports main,
	// and a main.ts → api edge would close a runtime cycle through the API façade.
	setExtensionHostProvider(() => import("./api/extension-entry.ts"));

	setupCli();
	if (isTruthyEnvFlag(process.env.PI_DAEMON_WORKER)) {
		void runDaemonWorker({
			run: (args) => runWithCapturedExit(async () => {
				await main(args);
			}),
		});
		return;
	}
	if (process.argv[2] === "daemon") {
		console.error("请使用安装后的 pi 入口管理守护进程: pi daemon start|stop|status");
		process.exit(2);
	}
	await main(process.argv.slice(2));
}

void runFullCli();
