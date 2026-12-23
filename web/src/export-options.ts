/**
 * The export choices behind `ExportMenu`, kept DOM-free so the equivalent CLI
 * command is unit-testable: a hint that ignores the selection teaches the wrong
 * command.
 */

import {
  FULL_EXPORT_NOTE,
  REDACTED_EXPORT_NOTE,
  SPLIT_EXPORT_NOTE,
} from "../../src/core/stats-types.ts";

export type ExportPrivacy = "full" | "redacted" | "both";

export interface ExportScope {
  projectId?: string;
  sessionId?: string;
}

export interface ExportChoice {
  /** `file:<md|html|json>` is one report file (sessions only); anything else is
   *  the `format` list of a ZIP bundle. */
  format: string;
  privacy: ExportPrivacy;
  transcript: boolean;
}

export type ReportFormat = "md" | "html" | "json";

export const FILE_FORMATS: { value: string; label: string }[] = [
  { value: "file:html", label: "HTML report" },
  { value: "file:md", label: "Markdown" },
  { value: "file:json", label: "JSON" },
];

export const ZIP_FORMATS: { value: string; label: string }[] = [
  { value: "all", label: "Everything (JSON, CSV, Markdown, HTML)" },
  { value: "csv", label: "CSV tables" },
  { value: "json", label: "JSON" },
  { value: "md", label: "Markdown" },
  { value: "html", label: "HTML" },
  { value: "json,csv", label: "JSON + CSV" },
  { value: "json,csv,md", label: "JSON + CSV + Markdown" },
];

export const PRIVACY_LABELS: Record<ExportPrivacy, string> = {
  full: "Full (includes prompts and paths)",
  redacted: "Redacted (for sharing)",
  both: "Both, in separate folders",
};

/** What the chosen export holds, said before it is downloaded. */
export function exportNotes(choice: ExportChoice): string[] {
  if (choice.privacy === "both") return [SPLIT_EXPORT_NOTE, REDACTED_EXPORT_NOTE];
  return [choice.privacy === "redacted" ? REDACTED_EXPORT_NOTE : FULL_EXPORT_NOTE];
}

/** The file name the server gave a download, the only place one is made up. */
export function downloadName(disposition: string | null): string {
  return /filename="([^"]+)"/.exec(disposition ?? "")?.[1] ?? "cc-analyzer-export";
}

/** The single-file format a choice asks for; undefined for a ZIP bundle. */
export function reportFormat(format: string): ReportFormat | undefined {
  return format.startsWith("file:") ? (format.slice(5) as ReportFormat) : undefined;
}

/** Two folders need a folder: a single file is either full or redacted. */
export function normalizeChoice(choice: ExportChoice): ExportChoice {
  return reportFormat(choice.format) && choice.privacy === "both"
    ? { ...choice, privacy: "full" }
    : choice;
}

export const shellArg = (value: string): string =>
  /^[\w@%+=:,./~-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

/** The `cc-analyzer` command that produces what the menu would download. */
export function exportCommand(scope: ExportScope, raw: ExportChoice): string {
  const choice = normalizeChoice(raw);
  const file = reportFormat(choice.format);
  const args =
    file && scope.sessionId
      ? ["analyze", shellArg(scope.sessionId), `--${file}`, "--out ."]
      : [
          "export",
          ...(scope.sessionId ? ["--session", shellArg(scope.sessionId)] : []),
          ...(scope.projectId ? ["--project", shellArg(scope.projectId)] : []),
          `--format ${choice.format}`,
          "--out ./export",
        ];
  if (choice.privacy === "redacted") args.push("--redact");
  if (choice.privacy === "both") args.push("--split");
  if (choice.transcript) args.push("--include-transcript");
  return `cc-analyzer ${args.join(" ")}`;
}
