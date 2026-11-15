/**
 * Constants for pi-extmgr
 *
 * All time values are in milliseconds unless otherwise noted.
 */

/** File extension suffix used to disable extensions (e.g., `extension.ts.disabled`) */
export const DISABLED_SUFFIX = ".disabled";

/** Timeout values for various operations (in milliseconds) */
export const TIMEOUTS = {
  /** Full package installation timeout (3 minutes) */
  packageInstall: 180_000,
} as const;

/** UI Constants */
export const UI = {
  /** Default confirmation dialog timeout: 30 seconds */
  confirmTimeout: 30_000,
  /** Extended confirmation timeout for destructive operations: 1 minute */
  longConfirmTimeout: 60_000,
} as const;
