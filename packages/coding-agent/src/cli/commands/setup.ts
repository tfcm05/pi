import { VERSION } from "../../utils/storage/config.ts";
import { isAuthCommandHelp, printAuthCommandHelp } from "./auth-command.ts";

/** Only metadata that never depends on extension flags may bypass main(). */
export function printStaticMetadata(args: string[]): boolean {
	if (isAuthCommandHelp(args)) {
		printAuthCommandHelp();
		return true;
	}
	if (args.length !== 1 || (args[0] !== "--version" && args[0] !== "-v")) return false;
	// Managed installs must still clean staging. A missing cwd needs main's diagnostic.
	if (process.env.PI_MANAGED_INSTALL_ROOT) return false;
	try {
		process.cwd();
	} catch {
		return false;
	}
	console.log(VERSION);
	return true;
}
