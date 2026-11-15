import type { SessionMessageEntry } from "../../../shared/schema/session-entry.ts";
import type { NormalizedBlock } from "./types.ts";
import { textOf } from "../../../shared/text-content.ts";

/** Strip terminal escapes and control bytes from text headed for a summary. */
const sanitize = (text: string): string =>
  text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, "");

const normalizeOne = (msg: SessionMessageEntry["message"], msgIndex: number | undefined): NormalizedBlock[] => {
  if (msg.role === "user") {
    const blocks: NormalizedBlock[] = [];
    const text = sanitize(textOf(msg.content));
    const injected = (msg as { injected?: boolean }).injected === true;
    if (text) blocks.push({ kind: "user", text, sourceIndex: msgIndex, ...(injected ? { injected } : {}) });
    if (msg.content && typeof msg.content !== "string") {
      for (const part of msg.content) {
        if (part.type === "image") {
          blocks.push({ kind: "user", text: `[image: ${part.mimeType}]`, sourceIndex: msgIndex });
        }
      }
    }
    return blocks.length > 0 ? blocks : [{ kind: "user", text: "", sourceIndex: msgIndex }];
  }

  if (msg.role === "bashExecution") {
    const cmd = msg.command ?? "";
    const out = msg.output ?? "";
    const exit = msg.exitCode;
    return [{ kind: "bash", command: cmd, output: out, exitCode: exit, sourceIndex: msgIndex }];
  }

  if (msg.role === "toolResult") {
    return [{
      kind: "tool_result",
      name: msg.toolName,
      text: sanitize(textOf(msg.content)),
      sourceIndex: msgIndex,
    }];
  }

  if (msg.role === "assistant") {
    if (!msg.content) return [];
    if (typeof msg.content === "string") {
      return [{ kind: "assistant", text: sanitize(msg.content), sourceIndex: msgIndex }];
    }

    const blocks: NormalizedBlock[] = [];
    for (const part of msg.content) {
      if (part.type === "text") {
        blocks.push({ kind: "assistant", text: sanitize(part.text), sourceIndex: msgIndex });
      } else if (part.type === "toolCall") {
        blocks.push({
          kind: "tool_call",
          name: part.name,
          args: part.arguments,
          sourceIndex: msgIndex,
        });
      }
    }
    return blocks;
  }

  return [];
};

/**
 * Normalize messages to blocks. `sourceIndices`, when provided, gives the
 * position in the session's entry array for each input message (see
 * ../global-indices.ts). A missing position yields `sourceIndex: undefined`,
 * which downstream renderers display as no reference — never as a number
 * counted inside this slice of messages. Omitted entirely, renderers fall back
 * to their own running count, for callers that have no entry array to map into.
 */
export const normalize = (
  messages: SessionMessageEntry["message"][],
  sourceIndices?: Array<number | undefined>,
): NormalizedBlock[] =>
  messages.flatMap((msg, i) => normalizeOne(msg, sourceIndices ? sourceIndices[i] : i));


