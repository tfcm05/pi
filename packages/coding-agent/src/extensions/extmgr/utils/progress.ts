import { type ProgressEvent } from "../../../packages/package-manager.ts";

export function getProgressMessage(event: ProgressEvent, fallback: string): string {
  return event.message?.trim() || fallback;
}
