/**
 * The one persistence primitive: JSON files in extmgr's cache dir.
 *
 * Writes are serialized and land through a temporary file, so a reader never
 * sees a half-written file and two callers never interleave.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

let queue: Promise<void> = Promise.resolve();

/** Parsed contents, or undefined when the file is missing or not valid JSON. */
export async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function writeJson(file: string, value: unknown, mode = 0o600): Promise<void> {
  const write = queue.then(async () => {
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode, flag: "wx" });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  });
  // A failed write must not poison the queue for every later write.
  queue = write.catch(() => undefined);
  return write;
}
