/**
 * Bulk export — portfolio / project / session × json / csv / md / html
 *
 * Bun-free except for filesystem + DB access. Shared by CLI `export` and
 * web `GET /api/export` so the two can't drift.
 *
 * Output is a folder (CLI default). With `--zip` / web streaming the same
 * folder is zipped via the `zip` CLI (available on macOS/Linux); asking for a
 * zip where that command is missing is an error, never a silent folder. Web
 * callers always get a zip stream.
 *
 * An export never lands on top of something else: a redacted bundle merged into
 * the folder (or zip) of an earlier private one would still ship the private
 * files. See `prepareTarget`.
 */

import type { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { analyzeSession, type SessionAnalysis } from "./analyze.ts";
import { claudeRoots, expandPath } from "./claude-roots.ts";
import { sessionSourceAt, sessionTree } from "./discover.ts";
import { type ParseResult, parseSessionTree } from "./parser.ts";
import { getCostBasis } from "./prefs.ts";
import type { PricingTable } from "./pricing.ts";
import { sessionRowById } from "./queries.ts";
import { REDACTED, redactAggregate, redactAnalysis } from "./redact.ts";
import { sessionExporter } from "./session-export.ts";
import { sanitizeFilename } from "./session-markdown.ts";
import { analyticsRollup, buildPortfolioStats, localDayOfMs, sessionCostRank } from "./stats.ts";
import type { SessionCostRank } from "./stats-types.ts";
import { VERSION } from "./version.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ExportFormat = "json" | "csv" | "md" | "html";

export type ExportScope =
  | { kind: "portfolio" }
  | { kind: "project"; projectId: string }
  | { kind: "session"; idOrPath: string };

export interface ExportOptions {
  scope: ExportScope;
  formats: Set<ExportFormat>;
  /** Base output directory (CLI) or temp dir (web). */
  outDir: string;
  redact: boolean;
  /** When true emit both private/ and shareable/ trees. */
  split: boolean;
  includeTranscript: boolean;
  /** Zip the output after writing (CLI --zip). */
  zip?: boolean;
  /** Replace an earlier export at the same place instead of refusing. */
  force?: boolean;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

// Exports hold prompts, paths and transcripts, which Claude Code itself keeps
// owner-only: a copy must not be more readable than its source.
function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Write an export file readable by its owner only (the mode applies when the
 *  file is created; an existing file keeps its own). */
export function writePrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf-8", mode: 0o600 });
}

const PLAIN_NUMBER = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;

/** RFC 4180 quoting plus spreadsheet formula-injection protection. */
export function csvEscape(v: unknown): string {
  let s = String(v ?? "");
  // Excel formula injection protection: prefix cells that start with a formula
  // trigger. Plain numbers (a negative delta) are data, not formulas.
  if (/^[=+\-@\t\r]/.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`;
  if (/[",\r\n']/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

export function writeCsv(path: string, headers: string[], rows: string[][]): void {
  const lines = [headers.map(csvEscape).join(","), ...rows.map((r) => r.map(csvEscape).join(","))];
  writePrivateFile(path, `${lines.join("\n")}\n`);
}

// redact helper for CSV fields
const redactVal = (v: string, redact: boolean, placeholder = REDACTED): string =>
  redact ? placeholder : v;

// ---------------------------------------------------------------------------
// Security helpers
// ---------------------------------------------------------------------------

/** Whether a session reference was typed as a file path rather than an id. */
function isSessionPath(ref: string): boolean {
  return ref.includes("/") || ref.endsWith(".jsonl") || isAbsolute(ref);
}

function isPathUnderRoots(p: string): boolean {
  const abs = expandPath(p);
  for (const r of claudeRoots()) {
    const rel = relative(r.path, abs);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return true;
  }
  return false;
}

function validateOutDir(outDir: string): void {
  if (outDir.split("/").includes("..") || outDir.split("\\").includes("..")) {
    throw new Error("--out must not contain '..' traversal");
  }
  // Reject absolute sensitive locations like /etc, /bin, /usr, /System
  const abs = resolve(outDir);
  const sensitive = ["/etc", "/bin", "/usr", "/System", "/var/db"];
  for (const s of sensitive) {
    if (abs === s || abs.startsWith(`${s}/`)) {
      throw new Error(`--out must not be inside sensitive directory '${s}'`);
    }
  }
}

/** Everything an export writes at the top of its folder. */
const BUNDLE_ENTRIES = [
  "manifest.json",
  "portfolio.json",
  "project.json",
  "session.json",
  "sessions.json",
  "sessions",
  "markdown",
  "html",
  "csv",
  "private",
  "shareable",
] as const;

/** Whether `dir` holds an earlier export, judged by its manifest. */
function holdsExport(dir: string): boolean {
  try {
    const m = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf-8"));
    return typeof m.generatedAt === "string" && typeof m.privacy === "string";
  } catch {
    return false;
  }
}

/** Whether anything (a dangling symlink included) already sits at `path`. */
function taken(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

/**
 * Make sure this export is the only thing at its destination.
 *
 * Writing into a used folder, or `zip`ping into an existing archive, keeps the
 * files already there: a `--redact` run over an earlier private one shipped the
 * prompts it was meant to hide. So a non-empty folder or an existing zip is
 * refused. `force` replaces an earlier export: only a folder that carries our
 * manifest qualifies, and only the entries an export writes are removed.
 */
function prepareTarget(outDir: string, zipPath: string | undefined, force: boolean): void {
  if (zipPath && taken(zipPath)) {
    if (!lstatSync(zipPath).isFile()) throw new Error(`${zipPath} exists and is not a file`);
    if (!force) throw new Error(`${zipPath} already exists. Choose another --out, or pass --force`);
  }
  if (!existsSync(outDir)) return;
  let entries: string[];
  try {
    entries = readdirSync(outDir);
  } catch {
    throw new Error(`${outDir} exists and is not a readable folder`);
  }
  if (entries.length === 0) return;
  if (!force) {
    throw new Error(
      `${outDir} is not empty, and files already in it would end up in this export. ` +
        "Choose another --out, or pass --force to replace an earlier export",
    );
  }
  if (!holdsExport(outDir)) {
    throw new Error(
      `${outDir} is not empty and was not written by cc-analyzer export; --force only replaces ` +
        "an earlier export. Choose another --out",
    );
  }
  for (const name of BUNDLE_ENTRIES) rmSync(join(outDir, name), { recursive: true, force: true });
}

/** `base`, or `base-2`, `base-3`… when a folder or zip of that name exists. */
export function freeExportName(base: string): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!taken(name) && !taken(`${name}.zip`)) return name;
  }
}

/**
 * Zip an export folder's own entries (never a stray file a user keeps beside
 * them) under the folder's name. The archive is built in a private staging
 * folder and renamed into place, so it is always complete and never an update
 * of an older one. Throws when no zip could be made.
 */
export async function zipExport(outDir: string, zipPath: string): Promise<void> {
  const abs = resolve(outDir);
  const parent = dirname(abs);
  const target = resolve(zipPath);
  const staging = mkdtempSync(join(dirname(target), ".cc-analyzer-zip-"));
  try {
    const staged = join(staging, "export.zip");
    const members = BUNDLE_ENTRIES.filter((e) => existsSync(join(abs, e))).map(
      (e) => `./${basename(abs)}/${e}`,
    );
    const proc = Bun.spawn(["zip", "-r", "-q", staged, ...members], {
      stdout: "ignore",
      stderr: "pipe",
      cwd: parent,
    });
    const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`zip failed (exit ${code}): ${err.trim()}`);
    chmodSync(staged, 0o600);
    renameSync(staged, target);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const LARGE_PORTFOLIO_GUARD = 2000;

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

interface SessionRow {
  path: string;
  project_id: string;
  project_path: string | null;
  session_id: string | null;
  title: string | null;
  start_time: string | null;
  end_time: string | null;
  day: string | null;
  duration_ms: number | null;
  turns: number | null;
  api_calls: number | null;
  tool_calls: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_write_5m: number | null;
  cache_write_1h: number | null;
  cache_read: number | null;
  cost_total: number | null;
  cost_estimated: number | null;
  active_ms: number | null;
  sidechain_calls: number | null;
  sidechain_cost: number | null;
  web_searches: number | null;
  web_fetches: number | null;
  compactions: number | null;
  test_fail_streak: number | null;
  redundant_reads: number | null;
  correction_turns: number | null;
  interruption_turns: number | null;
  models_json: string | null;
  tools_json: string | null;
}

function queryRows(db: Database, scope: ExportScope): SessionRow[] {
  if (scope.kind === "portfolio") {
    return db.query("SELECT * FROM sessions ORDER BY start_time DESC, path").all() as SessionRow[];
  }
  if (scope.kind === "project") {
    return db
      .query("SELECT * FROM sessions WHERE project_id = ? ORDER BY start_time DESC, path")
      .all(scope.projectId) as SessionRow[];
  }
  // session scope: a path names its row directly; an id goes through the one
  // resolution rule the session page and `analyze` rank use, so with archive
  // copies in the index every surface exports the same one.
  const path = isSessionPath(scope.idOrPath)
    ? expandPath(scope.idOrPath)
    : sessionRowById(db, scope.idOrPath)?.path;
  const row =
    path !== undefined &&
    (db.query("SELECT * FROM sessions WHERE path = ?").get(path) as SessionRow | null);
  if (row) return [row];
  // Not indexed — attempt direct file parse (caller will handle)
  return [];
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

function buildManifest(
  scope: ExportScope,
  formats: Set<ExportFormat>,
  rows: SessionRow[],
  opts: { redact: boolean; split: boolean; includeTranscript: boolean },
): Record<string, unknown> {
  return {
    version: VERSION,
    generatedAt: new Date().toISOString(),
    // A session scope may be a file path: the shareable tree names only the kind.
    scope: opts.redact ? { kind: scope.kind } : scope,
    formats: [...formats],
    privacy: opts.split ? "split" : opts.redact ? "redacted" : "private",
    includeTranscript: opts.includeTranscript,
    sessions: rows.length,
    costBasis: getCostBasis(),
  };
}

// ---------------------------------------------------------------------------
// Portfolio / project JSON
// ---------------------------------------------------------------------------

function writePortfolioJson(
  db: Database,
  outPath: string,
  scope: ExportScope,
  redact: boolean,
): void {
  const today = localDayOfMs(Date.now());
  const projectId = scope.kind === "project" ? scope.projectId : undefined;
  const analytics = analyticsRollup(db, projectId);
  // Project scope passes the id through, so every section is that project's own:
  // other projects' spend does not belong in a one-project bundle.
  const portfolio = buildPortfolioStats(db, today, { projectId, projectLimit: 100, topLimit: 50 });
  // A project's own totals are its `summary`, not a portfolio's.
  const statsKey = projectId === undefined ? "portfolio" : "stats";
  if (redact) {
    // Shareable: aggregates only. Per-project rows, top sessions (titles), shell
    // command heads, skill names and branches are dropped by selection, and the
    // allowlist walk blanks any other string that slipped into what remains.
    const payload = redactAggregate({
      scope: { kind: scope.kind },
      [statsKey]: {
        summary: portfolio.summary,
        byMonth: portfolio.byMonth,
        byModel: portfolio.byModel,
        duration: portfolio.duration,
        distribution: portfolio.distribution,
        streaks: portfolio.streaks,
        runRate: portfolio.runRate,
        sidechain: portfolio.sidechain,
      },
      analytics: {
        tests: analytics.tests,
        corrections: analytics.corrections,
        turnDepth: analytics.turnDepth,
        permissionModes: analytics.permissionModes,
        stopReasons: analytics.stopReasons,
      },
    });
    writePrivateFile(outPath, JSON.stringify(payload, null, 2));
    return;
  }
  writePrivateFile(outPath, JSON.stringify({ scope, [statsKey]: portfolio, analytics }, null, 2));
}

// ---------------------------------------------------------------------------
// Sessions CSV
// ---------------------------------------------------------------------------

function writeSessionsCsv(rows: SessionRow[], outPath: string, redact: boolean): void {
  const headers = [
    "session_id",
    "project_id",
    "project_path",
    "title",
    "start_time",
    "end_time",
    "day",
    "duration_ms",
    "active_ms",
    "turns",
    "api_calls",
    "tool_calls",
    "input_tokens",
    "output_tokens",
    "cache_read",
    "cache_write_5m",
    "cache_write_1h",
    "cost_total",
    "cost_estimated",
    "sidechain_calls",
    "sidechain_cost",
    "web_searches",
    "web_fetches",
    "compactions",
    "test_fail_streak",
    "redundant_reads",
    "correction_turns",
    "interruption_turns",
    "models",
    "tools",
  ];
  const outRows = rows.map((r) => [
    r.session_id ?? "",
    redactVal(r.project_id, redact),
    redactVal(r.project_path ?? "", redact),
    redactVal(r.title ?? "", redact),
    r.start_time ?? "",
    r.end_time ?? "",
    r.day ?? "",
    String(r.duration_ms ?? ""),
    String(r.active_ms ?? ""),
    String(r.turns ?? ""),
    String(r.api_calls ?? ""),
    String(r.tool_calls ?? ""),
    String(r.input_tokens ?? ""),
    String(r.output_tokens ?? ""),
    String(r.cache_read ?? ""),
    String(r.cache_write_5m ?? ""),
    String(r.cache_write_1h ?? ""),
    String(r.cost_total ?? ""),
    String(r.cost_estimated ?? ""),
    String(r.sidechain_calls ?? ""),
    String(r.sidechain_cost ?? ""),
    String(r.web_searches ?? ""),
    String(r.web_fetches ?? ""),
    String(r.compactions ?? ""),
    String(r.test_fail_streak ?? ""),
    String(r.redundant_reads ?? ""),
    String(r.correction_turns ?? ""),
    String(r.interruption_turns ?? ""),
    redact ? "[redacted]" : (r.models_json ?? ""),
    redact ? "[redacted]" : (r.tools_json ?? ""),
  ]);
  writeCsv(outPath, headers, outRows);
}

// ---------------------------------------------------------------------------
// Per-session detailed generation (for json / md / html / turns.csv / models.csv)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Per-session detail (for json / md / html / turns.csv / models.csv)
// ---------------------------------------------------------------------------

interface SessionDetail {
  analysis: SessionAnalysis;
  path: string;
  parsed: ParseResult;
  pricing: PricingTable;
  rank: SessionCostRank | null;
}

/** Parse + analyze one session once and gather everything every format needs. */
async function loadSessionDetail(
  path: string,
  pricing: PricingTable,
  db: Database,
): Promise<SessionDetail | null> {
  try {
    const source = await sessionSourceAt(path);
    if (!source.parentExists && source.subagentPaths.length === 0) return null;
    const parsed = await parseSessionTree(sessionTree(source));
    const analysis = analyzeSession(parsed.events, pricing, {
      coverage: parsed.coverage,
      agentMeta: source.agentMeta,
    });
    // By path: a session id can name several rows.
    const rank = sessionCostRank(db, source.path) ?? null;
    return { analysis, path: source.path, parsed, pricing, rank };
  } catch {
    return null;
  }
}

async function loadDetailByPath(
  idOrPath: string,
  pricing: PricingTable,
  db: Database,
): Promise<SessionDetail | null> {
  // An id that is not in the index names no file.
  if (!isSessionPath(idOrPath)) return null;
  // Guard: only allow file paths under configured claudeRoots()
  if (!isPathUnderRoots(idOrPath)) {
    throw new Error(`--session path '${idOrPath}' is not under a configured Claude root`);
  }
  return loadSessionDetail(expandPath(idOrPath), pricing, db);
}

const TURN_CSV_HEADERS = [
  "session_id",
  "turn_index",
  "prompt",
  "cost",
  "api_calls",
  "tool_calls",
  "input_tokens",
  "output_tokens",
];
const MODEL_CSV_HEADERS = [
  "session_id",
  "model",
  "api_calls",
  "cost",
  "input_tokens",
  "output_tokens",
  "cache_read",
  "cache_write_5m",
  "cache_write_1h",
];

function turnCsvRows(a: SessionAnalysis, idHint: string, redact: boolean): string[][] {
  const view = redact ? redactAnalysis(a) : a;
  return view.turns.map((t) => [
    a.sessionId ?? idHint,
    String(t.index),
    redactVal(t.prompt.slice(0, 500), redact),
    String(t.cost.total),
    String(t.apiCalls.length),
    String(Object.values(t.toolCounts).reduce((s, n) => s + n, 0)),
    String(t.tokens.inputTokens),
    String(t.tokens.outputTokens),
  ]);
}

function modelCsvRows(a: SessionAnalysis, idHint: string): string[][] {
  return Object.entries(a.models).map(([model, usage]) => [
    a.sessionId ?? idHint,
    model,
    String(usage.apiCalls),
    String(usage.cost.total),
    String(usage.tokens.inputTokens),
    String(usage.tokens.outputTokens),
    String(usage.tokens.cacheReadTokens),
    String(usage.tokens.cacheWrite5mTokens),
    String(usage.tokens.cacheWrite1hTokens),
  ]);
}

/**
 * One file name per exported session, in row order. A session id can repeat (a
 * diverged archive copy, a continuation file) or be missing, and the later file
 * would silently replace the earlier one, so repeats get `-2`, `-3`. Compared
 * without case, as macOS and Windows file systems do.
 */
export function sessionFileNames(rows: readonly { session_id: string | null }[]): string[] {
  const used = new Set<string>();
  return rows.map((row) => {
    const base = sanitizeFilename(row.session_id ?? "session");
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base}-${n}`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** Write one session's json / md / html into `baseDir`'s per-format folders. */
function writeSessionFiles(
  baseDir: string,
  formats: Set<ExportFormat>,
  detail: SessionDetail,
  name: string,
  opts: { redact: boolean; includeTranscript: boolean },
): void {
  const render = sessionExporter({ ...detail, ...opts, costBasis: getCostBasis() });
  for (const [format, folder] of [
    ["json", "sessions"],
    ["md", "markdown"],
    ["html", "html"],
  ] as const) {
    if (!formats.has(format)) continue;
    const dir = join(baseDir, folder);
    ensureDir(dir);
    writePrivateFile(join(dir, `${name}.${format}`), render(format));
  }
}

async function writeDetailedArtifacts(
  items: Array<{ row: SessionRow; detail?: SessionDetail }>,
  baseDir: string,
  formats: Set<ExportFormat>,
  pricing: PricingTable,
  db: Database,
  opts: { redact: boolean; includeTranscript: boolean },
): Promise<{ written: number; skipped: number }> {
  if (!(formats.has("json") || formats.has("md") || formats.has("html") || formats.has("csv"))) {
    return { written: 0, skipped: 0 };
  }

  // Large portfolio guard: for >2k sessions, skip per-session detailed files unless scoped
  if (items.length > LARGE_PORTFOLIO_GUARD && formats.has("json")) {
    console.error(
      `warning: large export (${items.length} sessions) — per-session json/md/html will be heavy. Use --project or --format csv for a lightweight portfolio.`,
    );
  }

  const turnRows: string[][] = [];
  const modelRows: string[][] = [];
  let written = 0;
  let skipped = 0;

  const names = sessionFileNames(items.map((i) => i.row));
  const processItem = async (
    item: { row: SessionRow; detail?: SessionDetail },
    name: string,
  ): Promise<void> => {
    const idHint = item.row.session_id ?? "session";
    const detail = item.detail ?? (await loadSessionDetail(item.row.path, pricing, db));
    if (!detail) {
      skipped++;
      return;
    }
    writeSessionFiles(baseDir, formats, detail, name, opts);
    if (formats.has("csv")) {
      turnRows.push(...turnCsvRows(detail.analysis, idHint, opts.redact));
      modelRows.push(...modelCsvRows(detail.analysis, idHint));
    }
    written++;
  };

  // Concurrency pool (8)
  const CONCURRENCY = 8;
  const executing = new Set<Promise<void>>();
  for (const [i, item] of items.entries()) {
    const p = processItem(item, names[i] as string).finally(() => executing.delete(p));
    executing.add(p);
    if (executing.size >= CONCURRENCY) await Promise.race(executing);
  }
  await Promise.all(executing);

  if (formats.has("csv")) {
    const csvDir = join(baseDir, "csv");
    ensureDir(csvDir);
    writeCsv(join(csvDir, "turns.csv"), TURN_CSV_HEADERS, turnRows);
    writeCsv(join(csvDir, "models.csv"), MODEL_CSV_HEADERS, modelRows);
  }

  return { written, skipped };
}

export interface ExportResult {
  outDir: string;
  /** The archive written beside `outDir`, when one was asked for. */
  zipPath?: string;
  manifestPath: string;
  sessions: number;
  skipped: number;
  formats: ExportFormat[];
}

/** The folder and zip an export writes. `--zip --out x.zip` names the archive,
 *  so its folder is `x`, not `x.zip` beside an `x.zip.zip`. */
function targetPaths(opts: ExportOptions): { outDir: string; zipPath?: string } {
  const trimmed = opts.outDir.replace(/(?<=[^\\/])[\\/]+$/, "");
  if (!opts.zip) return { outDir: trimmed };
  const outDir = trimmed.replace(/(?<=[^\\/])\.zip$/i, "");
  const named = /^\.{0,2}$/.test(basename(outDir)) ? resolve(outDir) : outDir;
  return { outDir, zipPath: `${named}.zip` };
}

export async function exportBundle(
  db: Database,
  pricing: PricingTable,
  opts: ExportOptions,
): Promise<ExportResult> {
  const { outDir, zipPath } = targetPaths(opts);
  validateOutDir(outDir);
  // Before any work: a missing zip command would otherwise surface only after a
  // whole portfolio was written.
  if (zipPath && !Bun.which("zip")) {
    throw new Error("the `zip` command was not found; install it, or export without --zip");
  }
  const rows = queryRows(db, opts.scope);

  // Session scope fallback: not indexed but the file exists
  let effectiveRows = rows;
  let fallback: SessionDetail | null = null;
  if (opts.scope.kind === "session" && rows.length === 0) {
    fallback = await loadDetailByPath(opts.scope.idOrPath, pricing, db);
    if (!fallback) {
      throw new Error(
        `session '${opts.scope.idOrPath}' not found (not indexed and no file at that path)`,
      );
    }
    const a = fallback.analysis;
    // Synthesize a row for manifest counts
    effectiveRows = [
      {
        path: fallback.path,
        project_id: a.projectPath ?? "unknown",
        project_path: a.projectPath ?? null,
        session_id: a.sessionId ?? null,
        title: a.title ?? null,
        start_time: a.startTime ?? null,
        end_time: a.endTime ?? null,
        day: null,
        duration_ms: a.durationMs ?? null,
        turns: a.totals.turns,
        api_calls: a.totals.apiCalls,
        tool_calls: a.totals.toolCalls,
        input_tokens: a.totals.tokens.inputTokens,
        output_tokens: a.totals.tokens.outputTokens,
        cache_write_5m: a.totals.tokens.cacheWrite5mTokens,
        cache_write_1h: a.totals.tokens.cacheWrite1hTokens,
        cache_read: a.totals.tokens.cacheReadTokens,
        cost_total: a.totals.cost.total,
        cost_estimated: a.totals.cost.estimated ? 1 : 0,
        active_ms: a.totals.activeMs,
        sidechain_calls: a.totals.sidechainApiCalls,
        sidechain_cost: a.totals.sidechainCost,
        web_searches: a.totals.webSearches,
        web_fetches: a.totals.webFetches,
        compactions: a.compactions.length,
        test_fail_streak: a.testFailStreak,
        redundant_reads: a.redundantReads,
        correction_turns: a.correctionTurns,
        interruption_turns: a.interruptionTurns,
        models_json: JSON.stringify(a.models),
        tools_json: JSON.stringify(a.tools),
      },
    ];
  }

  prepareTarget(outDir, zipPath, opts.force === true);
  ensureDir(outDir);

  // Helper to write one privacy tree
  const writeTree = async (
    base: string,
    redact: boolean,
  ): Promise<{ written: number; skipped: number }> => {
    ensureDir(base);
    const manifest = buildManifest(opts.scope, opts.formats, effectiveRows, {
      redact,
      split: opts.split,
      includeTranscript: opts.includeTranscript,
    });
    writePrivateFile(join(base, "manifest.json"), JSON.stringify(manifest, null, 2));

    if (opts.formats.has("json") && effectiveRows.length > 0) {
      if (fallback) {
        const wrapper = {
          scope: redact ? { kind: opts.scope.kind } : opts.scope,
          analysis: redact ? redactAnalysis(fallback.analysis) : fallback.analysis,
          costBasis: getCostBasis(),
        };
        writePrivateFile(join(base, "session.json"), JSON.stringify(wrapper, null, 2));
      } else {
        // A session-scoped export is that session only — never the whole portfolio's stats.
        if (opts.scope.kind !== "session") {
          const fileName = opts.scope.kind === "project" ? "project.json" : "portfolio.json";
          writePortfolioJson(db, join(base, fileName), opts.scope, redact);
        }
        // sessions.json — dump of indexed rows
        // `SELECT *` rows carry many text columns (paths, titles, branches, JSON
        // blobs): the shareable dump walks them through the allowlist redactor
        // instead of naming the columns to blank.
        const sessionsDump = redact ? effectiveRows.map((r) => redactAggregate(r)) : effectiveRows;
        writePrivateFile(join(base, "sessions.json"), JSON.stringify(sessionsDump, null, 2));
      }
    }

    // sessions.csv
    if (opts.formats.has("csv")) {
      const csvDir = join(base, "csv");
      ensureDir(csvDir);
      writeSessionsCsv(effectiveRows, join(csvDir, "sessions.csv"), redact);
    }

    // detailed artifacts (per-session json/md/html + turns/models csv)
    return writeDetailedArtifacts(
      effectiveRows.map((row) => ({ row, detail: fallback ?? undefined })),
      base,
      opts.formats,
      pricing,
      db,
      { redact, includeTranscript: opts.includeTranscript },
    );
  };

  let totalSkipped = 0;

  if (opts.split) {
    // The top-level manifest goes first, as in each tree: an interrupted export
    // is then still recognizable (and replaceable) as one.
    const topManifest = buildManifest(opts.scope, opts.formats, effectiveRows, {
      redact: false,
      split: true,
      includeTranscript: opts.includeTranscript,
    });
    writePrivateFile(
      join(outDir, "manifest.json"),
      JSON.stringify({ ...topManifest, note: "split into private/ and shareable/" }, null, 2),
    );
    const priv = await writeTree(join(outDir, "private"), false);
    const shar = await writeTree(join(outDir, "shareable"), true);
    totalSkipped = priv.skipped + shar.skipped;
  } else {
    const res = await writeTree(outDir, opts.redact);
    totalSkipped = res.skipped;
  }

  if (zipPath) {
    try {
      await zipExport(outDir, zipPath);
    } catch (e) {
      throw new Error(`${(e as Error).message} (the folder ${outDir} was written, but no zip)`);
    }
  }

  return {
    outDir,
    zipPath,
    manifestPath: join(outDir, "manifest.json"),
    sessions: effectiveRows.length,
    skipped: totalSkipped,
    formats: [...opts.formats],
  };
}

/**
 * Resolve a scope from CLI args. Anything not understood is an error: this
 * command's fallback is the whole private portfolio, so a typo must never reach
 * it.
 */
export function parseScope(args: string[]): ExportScope {
  let project: string | undefined;
  let session: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    const flag = a.split("=")[0] as string;
    if (flag === "--project" || flag === "--session") {
      let v = a === flag ? args[++i] : a.slice(flag.length + 1);
      // An encoded project id legitimately starts with one "-"; a following flag
      // must fail as valueless rather than become the value.
      if (a === flag && v?.startsWith(flag === "--project" ? "--" : "-")) v = undefined;
      if (!v) throw new Error(`${flag} needs a value`);
      if (flag === "--project") project = v;
      else session = v;
    } else if (a === "--format" || a === "--out") {
      i++;
    } else if (a.startsWith("-")) {
      if (!a.startsWith("--")) throw new Error(`unknown flag '${a}'`);
    } else {
      positional.push(a);
    }
  }
  if (project !== undefined && session !== undefined)
    throw new Error("--project and --session are mutually exclusive");
  if (positional.length > 0) {
    if (positional.length > 1 || project !== undefined || session !== undefined)
      throw new Error(`unexpected argument '${positional.at(-1)}'`);
    return { kind: "session", idOrPath: positional[0] as string };
  }
  if (project !== undefined) return { kind: "project", projectId: project };
  if (session !== undefined) return { kind: "session", idOrPath: session };
  return { kind: "portfolio" };
}

export function parseFormats(raw?: string): Set<ExportFormat> {
  if (!raw) return new Set<ExportFormat>(["json"]);
  const parts = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parts.includes("all")) return new Set<ExportFormat>(["json", "csv", "md", "html"]);
  const out = new Set<ExportFormat>();
  for (const p of parts) {
    if (p === "json" || p === "csv" || p === "md" || p === "markdown" || p === "html") {
      out.add(p === "markdown" ? "md" : (p as ExportFormat));
    } else {
      throw new Error(`unknown format '${p}' (expected json, csv, md, html, or all)`);
    }
  }
  if (out.size === 0) throw new Error("--format needs a value");
  return out;
}
