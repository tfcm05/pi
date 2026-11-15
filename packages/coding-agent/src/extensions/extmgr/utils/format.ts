/**
 * Text formatting helpers.
 */
import { homedir } from "node:os";
import { relative } from "node:path";
import { type InstalledPackage } from "../types/index.ts";

/**
 * Abbreviate home to `~` and cwd to `./`. One helper, because every path the UI
 * prints must read the same way.
 */
export function compactPath(path: string, cwd?: string): string {
  const normalized = path.replace(/\\/g, "/");
  const home = homedir().replace(/\\/g, "/");
  if (normalized === home) return "~";
  if (normalized.startsWith(`${home}/`)) return `~/${normalized.slice(home.length + 1)}`;
  if (!cwd) return normalized;

  const rel = relative(cwd, path).replace(/\\/g, "/");
  if (rel && rel !== ".." && !rel.startsWith("../") && !/^([a-zA-Z]:\/|\/|\\\\)/.test(rel)) {
    return `./${rel}`;
  }
  return normalized;
}

export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 3) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 3)}...`;
}

export function formatInstalledPackageLabel(pkg: InstalledPackage, index?: number): string {
  const base = `${pkg.name}${pkg.version ? ` @${pkg.version}` : ""} (${pkg.scope})`;
  return index !== undefined ? `[${index + 1}] ${base}` : base;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return "0 B";
  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / k ** i).toFixed(1))} ${sizes[i]}`;
}
