import {
  type ContentBlock,
  contentBlocks,
  isRealPrompt,
  isUsableAssistant,
  isUsableUser,
  machineRecordLabel,
  type SessionEvent,
  textOf,
} from "./events.ts";
import { resultToText } from "./steps.ts";

export type TranscriptRole = "user" | "assistant" | "system";
export type TranscriptKind = "prompt" | "text" | "thinking" | "tool_use" | "tool_result";

export interface TranscriptItem {
  index: number;
  turnIndex: number;
  role: TranscriptRole;
  kind: TranscriptKind;
  /** Short header label, e.g. "You", "Assistant", "thinking", "Bash". */
  label: string;
  /** Full text body (may be long; callers truncate for display). */
  body: string;
  isError?: boolean;
  timestamp?: string;
}

const isAssistant = isUsableAssistant;
const isUser = isUsableUser;

/**
 * Flatten a session's events into a linear, human-readable transcript. Shared by
 * the TUI and web transcript readers. Turn numbering follows genuine prompts.
 */
export function buildTranscript(events: SessionEvent[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let turnIndex = -1;
  let index = 0;

  const push = (item: Omit<TranscriptItem, "index" | "turnIndex">) => {
    items.push({ ...item, index: index++, turnIndex: Math.max(turnIndex, 0) });
  };

  for (const event of events) {
    if (isUser(event)) {
      const content = event.message.content;
      // Post-compaction summaries are machine-written, not prompts (see
      // isRealPrompt) — keep them readable but clearly labeled as system.
      // Same for local commands, their output, and task notifications.
      const machineLabel =
        event.isCompactSummary === true
          ? "Compaction summary"
          : event.isMeta === true || event.isSidechain === true
            ? undefined
            : machineRecordLabel(event);
      if (machineLabel !== undefined) {
        push({
          role: "system",
          kind: "text",
          label: machineLabel,
          body: resultToText(content),
          timestamp: event.timestamp,
        });
        continue;
      }
      if (isRealPrompt(event)) {
        turnIndex++;
        push({
          role: "user",
          kind: "prompt",
          label: "You",
          body: resultToText(content),
          timestamp: event.timestamp,
        });
        continue;
      }
      // tool_result carrier
      for (const block of contentBlocks(content)) {
        const b = block as ContentBlock & { content?: unknown; is_error?: boolean };
        if (b.type !== "tool_result") continue;
        push({
          role: "user",
          kind: "tool_result",
          label: b.is_error ? "result (error)" : "result",
          body: resultToText(b.content),
          isError: b.is_error === true,
          timestamp: event.timestamp,
        });
      }
      continue;
    }

    if (isAssistant(event)) {
      for (const block of contentBlocks(event.message.content)) {
        const b = block as {
          type: string;
          text?: unknown;
          thinking?: unknown;
          name?: unknown;
          input?: unknown;
        };
        if (b.type === "text") {
          push({
            role: "assistant",
            kind: "text",
            label: "Assistant",
            body: textOf(b.text),
            timestamp: event.timestamp,
          });
        } else if (b.type === "thinking") {
          push({
            role: "assistant",
            kind: "thinking",
            label: "thinking",
            body: textOf(b.thinking),
            timestamp: event.timestamp,
          });
        } else if (b.type === "tool_use") {
          push({
            role: "assistant",
            kind: "tool_use",
            label: textOf(b.name) || "tool",
            body: typeof b.input === "string" ? b.input : JSON.stringify(b.input ?? null, null, 2),
            timestamp: event.timestamp,
          });
        }
      }
    }
  }

  return items;
}
