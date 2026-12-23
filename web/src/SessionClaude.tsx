import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "./api.ts";
import { copyText } from "./clipboard.ts";
import { shellArg } from "./export-options.ts";
import { usd } from "./format.ts";
import { ReadOnlyNote } from "./ReadOnlyNote.tsx";
import { useAsync } from "./useAsync.ts";

/** One-click model choices for "Analyze with Claude Code". Mirrors
 *  `ANALYSIS_MODELS` in `src/core/claude-handoff.ts` (bun-side, not importable
 *  here); a persisted custom default is added to this list at render time. */
const MODEL_OPTIONS = ["sonnet", "opus", "haiku", "fable"];

export interface ClaudeRun {
  status: "idle" | "running" | "done" | "stopped" | "failed";
  output: string;
  cost?: number;
  error?: string;
  start: (model: string) => void;
  stop: () => void;
}

/**
 * One "Analyze with Claude Code" run, owned by the session page rather than by
 * its Claude tab: a finished run was paid for, so reading another tab must not
 * throw it away, and a running one carries on meanwhile. Leaving the page (or
 * Stop) aborts it, so a run never streams into (and bills for) nothing.
 */
export function useClaudeRun(id: string): ClaudeRun {
  const [status, setStatus] = useState<ClaudeRun["status"]>("idle");
  const [output, setOutput] = useState("");
  const [cost, setCost] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);

  const start = useCallback(
    async (model: string) => {
      controller.current?.abort();
      const ctl = new AbortController();
      controller.current = ctl;
      setStatus("running");
      setOutput("");
      setCost(undefined);
      setError(undefined);
      let streamed = false;
      let ended = false; // saw a terminal `result` or `error` event
      let failure: string | undefined;
      try {
        await api.analyze(
          id,
          model,
          (event) => {
            if (event.type === "text") {
              streamed = true;
              setOutput((prev) => prev + event.delta);
            } else if (event.type === "result") {
              ended = true;
              if (!streamed && event.text) setOutput(event.text);
              setCost(event.costUsd);
            } else {
              ended = true;
              failure = event.message;
              setCost(event.costUsd);
            }
          },
          ctl.signal,
        );
        if (!ended) {
          failure =
            "The analysis stream ended without a result. The run may have been interrupted.";
        }
      } catch (err) {
        failure = errorText(err);
      }
      // Stopped, superseded by another run, or the page is gone.
      if (ctl.signal.aborted) return;
      setError(failure);
      setStatus(failure === undefined ? "done" : "failed");
    },
    [id],
  );
  const stop = useCallback(() => {
    controller.current?.abort();
    setStatus((prev) => (prev === "running" ? "stopped" : prev));
  }, []);
  return { status, output, cost, error, start, stop };
}

const STATUS_TEXT: Record<ClaudeRun["status"], string> = {
  idle: "",
  running: "Analysis running",
  done: "Analysis finished",
  stopped: "Analysis stopped",
  failed: "",
};

/** The line the other tabs show while a run is going: it costs money, so it
 *  must stay visible and stoppable wherever the reader is. */
export function ClaudeRunNotice({ run, onOpen }: { run: ClaudeRun; onOpen: () => void }) {
  if (run.status !== "running") return null;
  return (
    <div className="claude-running">
      <span>Claude Code is still analyzing this session.</span>
      <button type="button" className="row-button" onClick={onOpen}>
        Show
      </button>
      <button type="button" className="row-button" onClick={run.stop}>
        Stop
      </button>
    </div>
  );
}

/**
 * "Analyze with Claude Code": spawns a local `claude` headless (server-side) and
 * streams a read-only retrospective of this session, grounded in cc-analyzer's
 * own metrics. Explicitly opt-in — nothing runs until Analyze is clicked, since
 * the run is a real (billable) Claude Code session.
 */
export function SessionClaude({ run, id }: { run: ClaudeRun; id: string }) {
  const prefs = useAsync(() => api.prefs(), []);
  const [model, setModel] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  // Adopt the persisted default once prefs load, before the user picks.
  const readOnly = prefs.data?.readOnly;
  const defaultModel = prefs.data?.analysisModel ?? "sonnet";
  const selected = model ?? defaultModel;
  const options = MODEL_OPTIONS.includes(selected) ? MODEL_OPTIONS : [selected, ...MODEL_OPTIONS];
  const running = run.status === "running";

  const onModelChange = (next: string) => {
    setModel(next);
    // Persist as the new default; best-effort, never blocks the run.
    api.setAnalysisModel(next).catch(() => {});
  };
  const copy = async () =>
    setCopied((await copyText(run.output)) ? "Copied." : "Couldn’t reach the clipboard.");

  return (
    <div className="claude-analyze">
      <p className="muted">
        Runs the Claude Code CLI on the computer that runs cc-analyzer over this session
        (read-only), grounded in the metrics above. It’s a real Claude Code run and costs tokens, so
        it only starts when you click Analyze. It keeps going while you read the other tabs; leaving
        this session stops it and clears the result.
      </p>
      <div className="digest-actions">
        <label>
          Model{" "}
          <select
            value={selected}
            onChange={(event) => onModelChange(event.target.value)}
            disabled={running || readOnly !== undefined}
          >
            {options.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </label>
        {running ? (
          <button type="button" onClick={run.stop}>
            Stop
          </button>
        ) : (
          <button
            type="button"
            disabled={readOnly !== undefined}
            onClick={() => {
              setCopied(null);
              run.start(selected);
            }}
          >
            {run.status === "idle" ? "Analyze with Claude Code" : "Analyze again"}
          </button>
        )}
        {run.output && !running && (
          <button type="button" onClick={copy}>
            Copy result
          </button>
        )}
        {run.cost !== undefined && <span className="muted">Run cost: {usd(run.cost)}</span>}
        <span className="status" role="status">
          {copied}
        </span>
      </div>
      {readOnly && (
        <ReadOnlyNote
          access={{ reason: readOnly, port: prefs.data?.port }}
          what="Analyze with Claude Code"
          command={`cc-analyzer analyze ${shellArg(id)} --with-claude`}
        />
      )}
      {run.error && (
        <p className="muted" role="alert">
          {run.error}
        </p>
      )}
      {run.status === "stopped" && (
        <p className="muted">
          Stopped. Tokens Claude Code used before that still count toward your usage.
        </p>
      )}
      {/* Announce only the run's state — a streaming <pre> with aria-live would
          re-read every delta. */}
      <span className="sr-only" role="status">
        {STATUS_TEXT[run.status]}
      </span>
      {run.output && <pre className="claude-output">{run.output}</pre>}
      {running && !run.output && <p className="muted">Waiting for Claude Code…</p>}
    </div>
  );
}
