import { describe, expect, test } from "bun:test";
import {
  downloadName,
  exportCommand,
  exportNotes,
  normalizeChoice,
  PRIVACY_LABELS,
} from "../../web/src/export-options.ts";

const full = { privacy: "full", transcript: false } as const;

describe("exportCommand", () => {
  test("follows the format, privacy and transcript choice", () => {
    expect(exportCommand({}, { format: "all", ...full })).toBe(
      "cc-analyzer export --format all --out ./export",
    );
    expect(
      exportCommand(
        { projectId: "ab12~-home-me" },
        { format: "json,csv", privacy: "both", transcript: true },
      ),
    ).toBe(
      "cc-analyzer export --project ab12~-home-me --format json,csv --out ./export --split --include-transcript",
    );
  });
  test("a session's single file is an analyze command", () => {
    expect(
      exportCommand(
        { sessionId: "s1" },
        { format: "file:md", privacy: "redacted", transcript: false },
      ),
    ).toBe("cc-analyzer analyze s1 --md --out . --redact");
  });
  test("quotes an id the shell would split", () => {
    expect(exportCommand({ projectId: "a b'c" }, { format: "csv", ...full })).toContain(
      `--project 'a b'\\''c'`,
    );
  });
});

test("a single file cannot hold both variants", () => {
  expect(normalizeChoice({ format: "file:html", privacy: "both", transcript: false }).privacy).toBe(
    "full",
  );
  expect(normalizeChoice({ format: "all", privacy: "both", transcript: false }).privacy).toBe(
    "both",
  );
});

test("the default says what it exposes", () => {
  expect(PRIVACY_LABELS.full).toContain("prompts and paths");
});

test("every choice says what it holds before the download", () => {
  const notes = (privacy: "full" | "redacted" | "both") =>
    exportNotes({ format: "all", privacy, transcript: false }).join(" ");
  expect(notes("full")).toContain("contains prompts");
  expect(notes("redacted")).toMatch(/dates and times.*are kept\..*are hidden/);
  expect(notes("both")).toContain("send only the shareable/ folder");
});

test("a download is called what the server calls it", () => {
  expect(downloadName('attachment; filename="cc-analyzer-export-portfolio-both.zip"')).toBe(
    "cc-analyzer-export-portfolio-both.zip",
  );
  expect(downloadName(null)).toBe("cc-analyzer-export");
});
