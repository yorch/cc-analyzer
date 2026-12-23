/**
 * Where an export may write, and which files at that place are its own.
 *
 * `--force` replaces an earlier export, and a folder can hold one *and* the
 * user's files: older versions wrote into any folder, and the names are generic
 * (`html/`, `csv/sessions.csv`). So a file is removed only when it is proven to
 * be an export's: its hash is the one the manifest recorded, or, for a manifest
 * from before hashes were recorded (or an interrupted run), both its name and its
 * content are what an export writes there. Anything else in the way is a refusal
 * that names the files, made before the first deletion.
 *
 * The manifest is untrusted. It is only ever *looked up* for files found by
 * walking the folder without following links, so a path in it (absolute, `..`,
 * through a symlink) can never point the deletion anywhere.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { sanitizeFilename } from "./session-markdown.ts";
import { singleLine } from "./terminal-text.ts";
import { zipEntries } from "./zip-read.ts";

export const MANIFEST = "manifest.json";

const TREE_FOLDERS = ["sessions", "markdown", "html", "csv"];
const SPLIT_FOLDERS = ["private", "shareable"];

/** Everything an export writes at the top of its folder. */
export const BUNDLE_ENTRIES = [
  MANIFEST,
  "portfolio.json",
  "project.json",
  "session.json",
  "sessions.json",
  ...TREE_FOLDERS,
  ...SPLIT_FOLDERS,
];

const EXPORT_FOLDERS = new Set([
  ...TREE_FOLDERS,
  ...SPLIT_FOLDERS,
  ...SPLIT_FOLDERS.flatMap((s) => TREE_FOLDERS.map((t) => `${s}/${t}`)),
]);

/** Dropped by macOS Finder into any folder it shows: never removed, never a
 *  reason to refuse, never zipped. */
export const FINDER_FILE = ".DS_Store";
const isFinderFile = (path: string): boolean => path.split("/").at(-1) === FINDER_FILE;

export const SESSION_CSV_HEADERS = [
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
  "model_names",
];
export const TURN_CSV_HEADERS = [
  "session_id",
  "turn_index",
  "prompt",
  "cost",
  "api_calls",
  "tool_calls",
  "input_tokens",
  "output_tokens",
  "turn",
  "start_time",
  "project_path",
];
export const MODEL_CSV_HEADERS = [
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

/** Columns added after 0.29, always at the end: a file without them is an earlier
 *  release's, and still ours to replace. */
const ADDED_COLUMNS = new Set(["model_names", "turn", "start_time", "project_path"]);

export const UTF8_BOM = "\uFEFF";

export const sha256 = (content: string | Buffer): string =>
  createHash("sha256").update(content).digest("hex");

// ---------------------------------------------------------------------------
// Which files are an export's own
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const hasScope = (v: Json): boolean => isRecord(v.scope) && typeof v.scope.kind === "string";

function isManifest(v: unknown): v is Json {
  return (
    isRecord(v) &&
    typeof v.version === "string" &&
    typeof v.generatedAt === "string" &&
    typeof v.privacy === "string" &&
    Array.isArray(v.formats) &&
    hasScope(v)
  );
}

// A session whose transcript holds no id is named after its row: the file's UUID.
const NAME_WITHOUT_ID = /^(?:session|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?:-\d+)?$/;

/** Whether `name` (without extension) is what an export calls session `id`. */
function namesSession(name: string, id: unknown): boolean {
  if (typeof id !== "string") return NAME_WITHOUT_ID.test(name);
  const base = sanitizeFilename(id);
  return (
    name === base || (name.startsWith(`${base}-`) && /^\d+$/.test(name.slice(base.length + 1)))
  );
}

const jsonIs =
  (check: (v: Json) => boolean) =>
  (text: string): boolean => {
    const v: unknown = JSON.parse(text);
    return isRecord(v) && check(v);
  };
const csvIs =
  (headers: string[]) =>
  (text: string): boolean => {
    const header = text.replace(UTF8_BOM, "").split("\n", 1)[0];
    // Never `filter`: the names are ordinary ones elsewhere in a header.
    const added = headers.findLastIndex((h) => !ADDED_COLUMNS.has(h)) + 1;
    return header === headers.join(",") || header === headers.slice(0, added).join(",");
  };
// Not `portfolio`/`stats`: 0.27 wrote a project's file without either.
const isStats = jsonIs(({ analytics, ...v }) => {
  const sections = ["tests", "corrections", "turnDepth", "permissionModes", "stopReasons"];
  return hasScope(v) && isRecord(analytics) && sections.every((k) => k in analytics);
});

/** The session a report is about, or undefined when the text is not such a report.
 *  A transcript may hold no id, so `id` itself can be missing. */
const REPORT_IDS: Record<"json" | "md" | "html", (text: string) => { id: unknown } | undefined> = {
  json: (text) => {
    const v: unknown = JSON.parse(text);
    return isRecord(v) &&
      isRecord(v.totals) &&
      isRecord(v.models) &&
      Array.isArray(v.turns) &&
      "costBasis" in v
      ? { id: v.sessionId }
      : undefined;
  },
  md: (text) => {
    const id = /^\*\*Session\*\* (?:`(.+?)`|\(no session id\)) · \*\*Project\*\* /m.exec(text);
    return id && /\nGenerated by `cc-analyzer analyze` — \d{4}-\d\d-\d\d\.\n$/.test(text)
      ? { id: id[1]?.replaceAll("\\", "") }
      : undefined;
  },
  html: (text) => {
    const id =
      /<div class="provenance">Generated \d{4}-\d\d-\d\d · cc-analyzer · Session (.+?) <\/div>/.exec(
        text,
      );
    return id ? { id: id[1] === "—" ? undefined : id[1] } : undefined;
  },
};
const isReportOf =
  (format: keyof typeof REPORT_IDS) =>
  (text: string, name: string): boolean => {
    const report = REPORT_IDS[format](text);
    return report !== undefined && namesSession(name, report.id);
  };

/**
 * Every file an export can write, by its path inside one privacy tree, with a
 * test that recognizes its content. They cover the exports of every release
 * since the command was added (0.20). A manifest without a list is judged by them,
 * so a change to what an export writes must not make them reject older files.
 */
const EXPORT_FILES: Array<[RegExp, (text: string, name: string) => boolean]> = [
  [/^manifest\.json$/, (text) => isManifest(JSON.parse(text))],
  [/^(?:portfolio|project)\.json$/, isStats],
  [/^session\.json$/, jsonIs((v) => hasScope(v) && isRecord(v.analysis) && "costBasis" in v)],
  [
    /^sessions\.json$/,
    (text) => {
      const rows: unknown = JSON.parse(text);
      const columns = ["session_id", "project_id", "cost_total", "cache_write_5m", "tools_json"];
      return (
        Array.isArray(rows) &&
        rows.length > 0 &&
        rows.every((r) => isRecord(r) && columns.every((c) => c in r))
      );
    },
  ],
  [/^csv\/sessions\.csv$/, csvIs(SESSION_CSV_HEADERS)],
  [/^csv\/turns\.csv$/, csvIs(TURN_CSV_HEADERS)],
  [/^csv\/models\.csv$/, csvIs(MODEL_CSV_HEADERS)],
  [/^sessions\/([\w-]+)\.json$/, isReportOf("json")],
  [/^markdown\/([\w-]+)\.md$/, isReportOf("md")],
  [/^html\/([\w-]+)\.html$/, isReportOf("html")],
];

const withoutTree = (path: string): string => path.replace(/^(?:private|shareable)\//, "");
const isExportName = (path: string): boolean =>
  EXPORT_FILES.some(([name]) => name.test(withoutTree(path)));

function looksExported(path: string, content: Buffer): boolean {
  const text = content.toString("utf-8");
  return EXPORT_FILES.some(([name, check]) => {
    const match = name.exec(withoutTree(path));
    return match !== null && check(text, match[1] ?? "");
  });
}

/**
 * The files among `paths` that cannot be shown to be an export's own, or
 * undefined when there is no export manifest at all.
 */
function foreignFiles(paths: string[], read: (path: string) => Buffer): string[] | undefined {
  let manifest: unknown;
  try {
    manifest = JSON.parse(read(MANIFEST).toString("utf-8"));
  } catch {
    return undefined;
  }
  if (!isManifest(manifest)) return undefined;
  const { files } = manifest;
  const recorded =
    files === undefined ? undefined : new Map(isRecord(files) ? Object.entries(files) : []);
  return paths.filter((path) => {
    if (path === MANIFEST) return false;
    try {
      return !(recorded
        ? isExportName(path) && recorded.get(path) === sha256(read(path))
        : looksExported(path, read(path)));
    } catch {
      return true;
    }
  });
}

/** What sits in the places an export writes to, found without following links. */
function scanFolder(outDir: string): { files: string[]; folders: string[]; foreign: string[] } {
  const found = { files: [] as string[], folders: [] as string[], foreign: [] as string[] };
  const visit = (path: string): void => {
    const stat = lstatSync(join(outDir, path), { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) {
      if (!EXPORT_FOLDERS.has(path)) {
        found.foreign.push(`${path}/`);
        return;
      }
      found.folders.push(path);
      for (const name of readdirSync(join(outDir, path))) visit(`${path}/${name}`);
    } else if (!stat.isFile()) found.foreign.push(path);
    else if (!isFinderFile(path)) found.files.push(path);
  };
  for (const name of BUNDLE_ENTRIES) visit(name);
  return found;
}

/** The files of `zipPath` that are not an export's, or undefined when it is not one. */
function foreignInZip(zipPath: string): string[] | undefined {
  const fd = openSync(zipPath, "r");
  try {
    const entries = zipEntries(fd, fstatSync(fd).size);
    const root = entries?.[0]?.name.split("/")[0];
    if (!entries || root === undefined) return undefined;
    const files = new Map<string, () => Buffer>();
    const foreign: string[] = [];
    for (const { name, read } of entries) {
      const path = name.slice(root.length + 1);
      if (name.endsWith("/") || isFinderFile(name)) continue;
      if (!name.startsWith(`${root}/`) || files.has(path)) foreign.push(name);
      else files.set(path, read);
    }
    const unproven = foreignFiles([...files.keys()], (path) => {
      const read = files.get(path);
      if (!read) throw new Error(`${path} is not in the zip`);
      return read();
    });
    return unproven && [...foreign, ...unproven];
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Whether a file holds a session report of any format, whatever it is called. */
export function isSessionReport(content: string): boolean {
  return Object.values(REPORT_IDS).some((read) => {
    try {
      return read(content) !== undefined;
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// Preparing the destination
// ---------------------------------------------------------------------------

/** Whether anything (a dangling symlink included) already sits at `path`. */
export function taken(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function refuseForeign(where: string, foreign: string[]): never {
  // Sorted: a folder lists its files in an order that differs between disks.
  const shown = foreign.toSorted().slice(0, 5).map(singleLine).join(", ");
  const more = foreign.length > 5 ? ` and ${foreign.length - 5} more` : "";
  throw new Error(
    `${where} holds files that are not an earlier export's, or were changed since: ${shown}${more}. ` +
      "Nothing was changed. Choose another --out, or move these files somewhere else first",
  );
}

/**
 * Make sure this export is the only thing at its destination.
 *
 * Writing into a used folder, or `zip`ping into an existing archive, keeps the
 * files already there: a `--redact` run over an earlier private one shipped the
 * prompts it was meant to hide. So a non-empty folder or an existing zip is
 * refused. `force` replaces an earlier export, and only that: see the top of this
 * file. Files beside the ones an export writes (a `notes.txt`) are left alone.
 */
export function prepareTarget(outDir: string, zipPath: string | undefined, force: boolean): void {
  if (zipPath && taken(zipPath)) {
    if (!lstatSync(zipPath).isFile()) throw new Error(`${zipPath} exists and is not a file`);
    if (!force) throw new Error(`${zipPath} already exists. Choose another --out, or pass --force`);
    const foreign = foreignInZip(zipPath);
    if (!foreign) {
      throw new Error(
        `${zipPath} is not an earlier cc-analyzer export, and --force only replaces one. ` +
          "Nothing was changed. Choose another --out, or move that file first",
      );
    }
    if (foreign.length > 0) refuseForeign(zipPath, foreign);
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
  const { files, folders, foreign } = scanFolder(outDir);
  const unproven = files.includes(MANIFEST)
    ? foreignFiles(files, (path) => readFileSync(join(outDir, path)))
    : undefined;
  if (!unproven) {
    throw new Error(
      `${outDir} is not empty and was not written by cc-analyzer export; --force only replaces ` +
        "an earlier export. Choose another --out",
    );
  }
  foreign.push(...unproven);
  if (foreign.length > 0) refuseForeign(outDir, foreign);

  for (const path of files) if (path !== MANIFEST) unlinkSync(join(outDir, path));
  for (const path of folders.reverse()) {
    try {
      rmdirSync(join(outDir, path));
    } catch {
      // Not empty: something that is not ours (a Finder file) stays, and so does its folder.
    }
  }
  // Last, so an interrupted replacement can be told for what it is and repeated.
  unlinkSync(join(outDir, MANIFEST));
}

/** `base`, or `base-2`, `base-3`… when a folder or zip of that name exists. */
export function freeExportName(base: string): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (!taken(name) && !taken(`${name}.zip`)) return name;
  }
}
