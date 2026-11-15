/**
 * Core types and interfaces for pi-extmgr
 */

export type Scope = "global" | "project";
export type State = "enabled" | "disabled";

export interface ExtensionEntry {
  id: string;
  scope: Scope;
  state: State;
  activePath: string;
  disabledPath: string;
  displayName: string;
  summary: string;
  /**
   * Set when the entry is reached through a symlinked directory: its real
   * location. Renaming files there would edit the link target (often a
   * source checkout), so extmgr does not toggle such entries.
   */
  linkTarget?: string;
  /**
   * The file is in place but pi does not load it because of an override in
   * the `extensions` setting (as `pi config` writes), not a `.disabled` rename.
   */
  settingsDisabled?: boolean;
}

export interface InstalledPackage {
  source: string;
  name: string;
  version?: string | undefined;
  scope: "global" | "project";
  resolvedPath?: string | undefined;
  description?: string | undefined;
  size?: number | undefined; // Package size in bytes
  /** Every resource is switched off by extmgr's whole-package disable. */
  disabled?: boolean | undefined;
}

export interface LocalUnifiedItem {
  type: "local";
  id: string;
  displayName: string;
  summary: string;
  scope: Scope;
  state: State;
  activePath: string;
  disabledPath: string;
  originalState: State;
  linkTarget?: string | undefined;
  settingsDisabled?: boolean | undefined;
}

export interface PackageUnifiedItem {
  type: "package";
  id: string;
  displayName: string;
  scope: Scope;
  source: string;
  resolvedPath?: string | undefined;
  version?: string | undefined;
  description?: string | undefined;
  size?: number | undefined;
  disabled?: boolean | undefined;
}

export type UnifiedItem = LocalUnifiedItem | PackageUnifiedItem;

export type UnifiedAction =
  | { type: "cancel" }
  | { type: "apply" }
  | { type: "help" }
  | { type: "menu" }
  | { type: "quick"; action: "install" | "update-all" }
  | {
      type: "action";
      itemId: string;
      action?: "menu" | "update" | "remove" | "details" | "toggle";
    };
