/**
 * Narrow view of the settings store, for layers that sit below `settings/`. `SettingsManager`
 * satisfies it structurally.
 */
import type { TerminalCapabilities } from "pi-tui";
import type { PackageSource, Settings } from "./settings-schema.ts";

export interface SettingsPort {
	getGlobalSettings(): Settings;
	getProjectSettings(): Settings;
	isProjectTrusted(): boolean;
	setProjectTrusted(trusted: boolean): void;
	reload(): Promise<void>;
	getNpmCommand(): string[] | undefined;
	setPackages(packages: PackageSource[]): void;
	setProjectPackages(packages: PackageSource[]): void;
	getTerminalCapabilityOverrides(): Partial<TerminalCapabilities>;
}
