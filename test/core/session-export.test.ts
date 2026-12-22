import { describe, expect, test } from "bun:test";
import { analyzeSession } from "../../src/core/analyze.ts";
import type { SessionEvent } from "../../src/core/events.ts";
import { type SessionExportFormat, sessionExporter } from "../../src/core/session-export.ts";
import { assistantEvent, promptEvent } from "../helpers/events.ts";
import { samplePricing as pricing } from "../helpers/pricing.ts";

const PAIRS = 400;

function longSession(): SessionEvent[] {
  const events: SessionEvent[] = [];
  for (let i = 0; i < PAIRS; i++) {
    const ts = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
    events.push(promptEvent(`u${i}`, ts, `prompt ${i}`));
    events.push(
      assistantEvent({
        uuid: `a${i}`,
        timestamp: ts,
        content: [{ type: "tool_use", id: `t${i}`, name: "mcp__CANARYMCP__do", input: { i } }],
      }),
    );
  }
  return events;
}

const events = longSession();
const render = (format: SessionExportFormat, redact = false) =>
  sessionExporter({
    analysis: analyzeSession(events, pricing),
    parsed: { events, errors: [] },
    pricing,
    rank: null,
    costBasis: "api",
    redact,
    includeTranscript: true,
  })(format);

describe("sessionExporter", () => {
  test("a capped transcript says what was cut, in every format", () => {
    for (const format of ["md", "html"] as const) {
      expect(render(format)).toContain(`${PAIRS * 2 - 600} more items truncated`);
      expect(render(format)).not.toContain("see JSON export for full transcript");
    }
    const json = JSON.parse(render("json"));
    expect(json.transcript).toHaveLength(600);
    expect(json.transcriptTotal).toBe(PAIRS * 2);
    expect(json.transcriptTruncated).toBe(true);
  });

  test("a redacted transcript carries no MCP server or tool name, and matches the analysis aliases", () => {
    for (const format of ["md", "html", "json"] as const) {
      const text = render(format, true);
      expect(text).not.toContain("CANARYMCP");
      expect(text).not.toContain("__do");
      expect(text).toContain("mcp__mcp-server-1__tool-1");
    }
  });

  test("session text carries no live escape sequences into a report", () => {
    const hostile = [
      promptEvent("u", "2026-01-01T00:00:00Z", "hi\u001b]52;c;ZXZpbA==\u0007\u001b[2Jthere"),
    ];
    for (const format of ["md", "html"] as const) {
      const text = sessionExporter({
        analysis: analyzeSession(hostile, pricing),
        parsed: { events: hostile, errors: [] },
        pricing,
        rank: null,
        costBasis: "api",
        redact: false,
        includeTranscript: true,
      })(format);
      expect(text.includes("\u001b") || text.includes("\u0007")).toBe(false);
      expect(text).toContain("hithere");
    }
  });
});
