import { useEffect, useRef, useState } from "react";
import { REDACTED_EXPORT_NOTE } from "../../src/core/stats-types.ts";
import { api, errorText } from "./api.ts";
import { copyText } from "./clipboard.ts";
import {
  type ExportChoice,
  type ExportPrivacy,
  type ExportScope,
  exportCommand,
  FILE_FORMATS,
  normalizeChoice,
  PRIVACY_LABELS,
  reportFormat,
  ZIP_FORMATS,
} from "./export-options.ts";
import { ReadOnlyNote, useReadOnly } from "./ReadOnlyNote.tsx";

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/**
 * The one export control of a page: a closed "Export" disclosure for its
 * header. Pass a `sessionId` or a `projectId`, or neither for the whole
 * portfolio. A session can also be saved as a single report file or copied as
 * Markdown; everything else downloads a ZIP bundle.
 */
export function ExportMenu({ projectId, sessionId }: ExportScope) {
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState<ExportChoice>({
    format: sessionId ? "file:html" : "all",
    privacy: "full",
    transcript: false,
  });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const root = useRef<HTMLDetailsElement | null>(null);
  const summary = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      summary.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const update = (patch: Partial<ExportChoice>) => {
    setMsg(null);
    setChoice((prev) => normalizeChoice({ ...prev, ...patch }));
  };
  const file = reportFormat(choice.format);
  const redact = choice.privacy === "redacted";
  // The server serves single-session reports to anyone who can read the session,
  // and ZIP bundles only with full access.
  const readOnly = useReadOnly();
  const refused = readOnly !== undefined && !file;
  // The buttons stay focusable while one works (`aria-disabled`): disabling the
  // one just pressed would drop the keyboard's focus to the top of the page.
  const run = async (action: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      setMsg(await action());
    } catch (err) {
      setMsg(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const download = () =>
    run(async () => {
      const suffix = redact ? "-redacted" : "";
      if (file && sessionId) {
        const report = api.sessionReport(sessionId, {
          format: file,
          redact,
          transcript: choice.transcript,
        });
        saveBlob(await report.fetch(), `cc-analyzer-${sessionId}${suffix}.${file}`);
      } else {
        const bundle = api.bulkExport({
          format: choice.format,
          ...(projectId ? { project: projectId } : {}),
          ...(sessionId ? { session: sessionId } : {}),
          redact,
          split: choice.privacy === "both",
          transcript: choice.transcript,
        });
        const day = new Date().toISOString().slice(0, 10);
        saveBlob(await bundle.fetch(), `cc-analyzer-export-${day}${suffix}.zip`);
      }
      return "Download started.";
    });
  const copyMarkdown = (id: string) =>
    run(async () => {
      const text = await api.sessionReportText(id, { redact, transcript: choice.transcript });
      return (await copyText(text)) ? "Copied." : "Couldn’t reach the clipboard.";
    });

  const scope = sessionId ? "session" : projectId ? "project" : "portfolio";
  return (
    <details
      className="export-menu"
      ref={root}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary ref={summary}>
        Export<span className="sr-only"> this {scope}</span>
      </summary>
      <div className="export-panel">
        <label className="export-field">
          <span className="kicker">Format</span>
          <select value={choice.format} onChange={(e) => update({ format: e.target.value })}>
            {sessionId && (
              <optgroup label="Single file">
                {FILE_FORMATS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </optgroup>
            )}
            <optgroup label="ZIP bundle" disabled={readOnly !== undefined && !!sessionId}>
              {ZIP_FORMATS.map((f) => (
                <option key={f.value} value={f.value}>
                  {f.label}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
        <label className="export-field">
          <span className="kicker">Content</span>
          <select
            value={choice.privacy}
            onChange={(e) => update({ privacy: e.target.value as ExportPrivacy })}
          >
            {(Object.keys(PRIVACY_LABELS) as ExportPrivacy[])
              .filter((p) => p !== "both" || !file)
              .map((p) => (
                <option key={p} value={p}>
                  {PRIVACY_LABELS[p]}
                </option>
              ))}
          </select>
        </label>
        {choice.privacy !== "full" && <p className="muted export-hint">{REDACTED_EXPORT_NOTE}</p>}
        <label className="export-check">
          <input
            type="checkbox"
            checked={choice.transcript}
            onChange={(e) => update({ transcript: e.target.checked })}
          />
          Include transcript{scope === "session" ? "" : "s"}
        </label>
        <div className="digest-actions">
          <button type="button" onClick={download} disabled={refused} aria-disabled={busy}>
            {busy ? "Working…" : "Download"}
          </button>
          {sessionId && (
            <button
              type="button"
              onClick={() => copyMarkdown(sessionId)}
              disabled={choice.privacy === "both"}
              aria-disabled={busy}
            >
              Copy as Markdown
            </button>
          )}
          <span className="status" role="status" aria-live="polite">
            {msg}
          </span>
        </div>
        {readOnly && (refused || sessionId) && <ReadOnlyNote access={readOnly} what="ZIP export" />}
        <p className="muted export-hint">
          Same thing in a terminal: <code>{exportCommand({ projectId, sessionId }, choice)}</code>
        </p>
      </div>
    </details>
  );
}
