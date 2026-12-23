/**
 * Every command in one table: what it takes, what each flag means, and how it is
 * shown. The argument check, the overview (`help`) and each command's own help
 * all read it, so a flag cannot exist without being documented or the reverse
 * (`test/cli/commands.test.ts` compares the usage lines with the flags).
 */

export interface FlagSpec {
  /** What the flag's value is called; absent for a flag without one. */
  value?: string;
  help: string;
}

export interface CommandSpec {
  /** Everything after `cc-analyzer`, one entry per form. */
  usage: string[];
  /** One or two sentences: all the overview says about the command. */
  summary: string;
  flags?: Record<string, FlagSpec>;
  /** How many positional arguments it takes. Absent: it checks its own operands. */
  maxPositionals?: number;
  /** Further paragraphs and examples, only in the command's own help. */
  notes?: string[];
  /** Reads session files itself, so the global `--claude-dir=` works with it. */
  claudeDirFlag?: boolean;
}

const PROJECT_NOTE = "<project> is an id from `cc-analyzer projects`, its path, or its alias.";
const SESSION_NOTE =
  "<id> is a session id, as `cc-analyzer sessions <project>` lists them, searched across all " +
  "projects. A path to a .jsonl file works too.";
const JSON_FLAG: FlagSpec = { help: "Print JSON for scripts instead of the report" };
const REDACT_HELP =
  "Hide text for sharing: costs, counts, dates, times, session ids, cost ranks, public model and " +
  "built-in tool names stay; other names are numbered";

export const COMMANDS: Record<string, CommandSpec> = {
  projects: {
    usage: ["projects [--json]"],
    summary: "List all projects, with their ids.",
    flags: { "--json": JSON_FLAG },
    maxPositionals: 0,
    claudeDirFlag: true,
    notes: [
      "Projects that share an alias are one row, as in `stats`; --json keeps one entry per " +
        "project directory and names the alias on each.",
    ],
  },
  sessions: {
    usage: ["sessions <project> [--json]"],
    summary: "List the sessions of a project, the last active first.",
    flags: { "--json": JSON_FLAG },
    maxPositionals: 1,
    claudeDirFlag: true,
    notes: [
      PROJECT_NOTE,
      "Titles and costs come from the index. Without one the list still works.",
    ],
  },
  analyze: {
    usage: [
      "analyze <id|path> [--json|--md|--html] [--out <file>] [--force] [--redact] " +
        "[--include-transcript]",
      "analyze <id|path> --with-claude [--model <id>]",
    ],
    summary: "Analyze one session: cost, turns, tools, and what went wrong.",
    flags: {
      "--json": { help: "Print the full analysis as JSON" },
      "--md": { help: "Export as Markdown" },
      "--html": { help: "Export as one HTML file" },
      "--out": {
        value: "file",
        help: "Write the export there; a directory gets cc-analyzer-<id>[-redacted].<ext>",
      },
      "--force": { help: "Replace an earlier report at --out; any other file is left alone" },
      "--redact": { help: REDACT_HELP },
      "--include-transcript": { help: "Append the transcript to the export (off by default)" },
      "--with-claude": {
        help: "Ask your local Claude Code for a retrospective instead. It is a real, billable run",
      },
      "--model": { value: "id", help: "Model for --with-claude, overriding the saved default" },
    },
    maxPositionals: 1,
    claudeDirFlag: true,
    notes: [SESSION_NOTE],
  },
  doctor: {
    usage: ["doctor <id|path> [--json]"],
    summary: "Check a session file for damage and whether it can be resumed.",
    flags: { "--json": JSON_FLAG },
    maxPositionals: 1,
    claudeDirFlag: true,
    notes: [SESSION_NOTE, "Exit code: 0 healthy, 1 warning or damaged, 2 usage error."],
  },
  index: {
    usage: ["index [--rebuild|--check]"],
    summary: "Build or refresh the session index that the reports read.",
    flags: {
      "--rebuild": { help: "Read every session again, and re-price all of them" },
      "--check": { help: "Only say whether the index is up to date (exit 1 when it is not)" },
    },
    maxPositionals: 0,
  },
  archive: {
    usage: [
      "archive [show|set <path>|unset|run [--new]|index on|off]",
      "archive machine [set <label>|adopt <id> [--force]|keep [--force]]",
      "archive alias <list|set <path> <name>|current <name>|remove <path>>",
    ],
    summary:
      "Keep raw session files in a local Git repository, name this computer in it, and group " +
      "project paths under a shared alias.",
    flags: {
      "--new": { help: "With `run`: start a new archive where an earlier one is missing" },
      "--force": { help: "With `machine adopt|keep`: go ahead despite the host name check" },
    },
    notes: ["Archived sessions are raw and not encrypted. Nothing is ever pushed for you."],
  },
  stats: {
    usage: ["stats [--current] [--json]"],
    summary: "Cost, models, tools and trends across all projects, or the current one.",
    flags: {
      "--current": { help: "Only the project of the working directory" },
      "--json": JSON_FLAG,
    },
    maxPositionals: 0,
  },
  audit: {
    usage: ["audit [--json]"],
    summary: "Compare your installed skills, agents, plugins and MCP servers with what you use.",
    flags: { "--json": JSON_FLAG },
    maxPositionals: 0,
  },
  insights: {
    usage: ["insights [--json]"],
    summary: "Ranked findings across all projects, each with a next step.",
    flags: { "--json": JSON_FLAG },
    maxPositionals: 0,
  },
  report: {
    usage: ["report [--week <YYYY-MM-DD>] [--md|--json] [--redact]"],
    summary: "Weekly digest: the last complete week against the week before.",
    flags: {
      "--week": { value: "YYYY-MM-DD", help: "The week holding this day instead" },
      "--md": { help: "Print Markdown, ready to paste" },
      "--json": JSON_FLAG,
      "--redact": {
        help:
          "Replace the project, path, skill and other names in it; dollar figures, counts, dates, public " +
          "model and built-in tool names stay",
      },
    },
    maxPositionals: 0,
  },
  export: {
    usage: [
      "export [--project <id|path>|--session <id|path>] [--format <list>] [--out <dir>] " +
        "[--redact|--split] [--include-transcript] [--zip] [--force]",
    ],
    summary: "Export everything, one project, or one session as files.",
    flags: {
      "--project": { value: "id|path", help: "Only this project" },
      "--session": { value: "id|path", help: "Only this session" },
      "--format": {
        value: "list",
        help: "Any of json, csv, md, html separated by commas, or all (default: json)",
      },
      "--out": { value: "dir", help: "Where to write; default is a new dated folder here" },
      "--redact": { help: REDACT_HELP },
      "--split": { help: "Write both: a private/ and a shareable/ folder" },
      "--include-transcript": { help: "Include the transcripts (off by default)" },
      "--zip": { help: "Write one .zip instead of a folder" },
      "--force": {
        help: "Replace an earlier export at --out; stops if other files are in the way",
      },
    },
  },
  serve: {
    usage: [
      "serve [--port <n>] [--host <address>] [--allow-host <name>] [--read-only] [--refresh] [--open]",
    ],
    summary: "Start the web app on this computer.",
    flags: {
      "--port": { value: "n", help: "Port to listen on (default: 4317)" },
      "--host": {
        value: "address",
        help: "Address to listen on (default: 127.0.0.1; 0.0.0.0 is every network interface)",
      },
      "--allow-host": {
        value: "name",
        help: "Accept this host name too, such as a reverse proxy's (repeatable)",
      },
      "--read-only": {
        help:
          "Turn off saving settings, Claude runs and ZIP export; transcripts and single-session " +
          "reports stay readable. Use it behind any proxy",
      },
      "--refresh": { help: "Refresh the index first" },
      "--open": { help: "Open the page in the browser" },
    },
    maxPositionals: 0,
  },
  pricing: {
    usage: ["pricing update"],
    summary: "Fetch the current model prices.",
    maxPositionals: 1,
  },
  update: {
    usage: ["update [--check]"],
    summary: "Update to the latest release.",
    flags: { "--check": { help: "Only say whether there is a newer one" } },
    maxPositionals: 0,
  },
  version: { usage: ["version"], summary: "Print the version.", maxPositionals: 0 },
  telemetry: {
    usage: ["telemetry <on|off|status>"],
    summary: "View or change anonymous usage telemetry.",
    maxPositionals: 1,
    notes: [
      "It sends no session content, paths or personal data. CC_ANALYZER_TELEMETRY=0 and " +
        "DO_NOT_TRACK=1 turn it off whatever is set here.",
    ],
  },
  "cost-basis": {
    usage: ["cost-basis [api|subscription]"],
    summary: "View or change how dollar figures are worded.",
    maxPositionals: 1,
    notes: [
      'Dollar figures are always tokens × API rates. "api" (default) reads that as a bill; ' +
        '"subscription" is for flat plans (Pro, Max) and calls the same numbers API-equivalent value.',
    ],
  },
  "claude-dir": {
    usage: ["claude-dir [show|set <path>|add <path>|remove <path>|reset]"],
    summary: "View or change which Claude data directories are read.",
    notes: ["Run `cc-analyzer index` after a change."],
  },
};

/** How many characters of a line the help texts use. */
const WIDTH = 80;
const SUMMARY_COLUMN = 39;

/** Word-wrap `text` into lines of `width`, each after the first indented by `indent`. */
function wrap(text: string, width: number, indent = 0, words = text.split(" ")): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line !== "" && line.length + 1 + word.length > width) {
      lines.push(line);
      line = " ".repeat(indent) + word;
    } else line = line === "" ? word : `${line} ${word}`;
  }
  return [...lines, line];
}

/** The words of a usage line; a bracketed group stays in one piece. */
function usageWords(usage: string): string[] {
  const words = [""];
  let depth = 0;
  for (const ch of usage) {
    if ("[<".includes(ch)) depth++;
    if ("]>".includes(ch)) depth--;
    if (ch === " " && depth === 0) words.push("");
    else words[words.length - 1] += ch;
  }
  return words;
}

function usageLines(usage: string): string[] {
  const line = `cc-analyzer ${usage}`;
  return wrap(line, WIDTH - 2, 4, usageWords(line)).map((l) => `  ${l}`);
}

/** The commands part of the overview: how each is written, and what it is for. */
export function commandOverview(): string {
  return Object.values(COMMANDS)
    .flatMap(({ usage, summary }) => {
      const head = usage.flatMap(usageLines);
      const text = wrap(summary, WIDTH - SUMMARY_COLUMN);
      const last = head.at(-1) as string;
      // On the same line when the usage leaves room for it.
      if (last.length < SUMMARY_COLUMN - 1) {
        head[head.length - 1] = last.padEnd(SUMMARY_COLUMN) + text.shift();
      }
      return [...head, ...text.map((l) => " ".repeat(SUMMARY_COLUMN) + l)];
    })
    .join("\n");
}

/** What `<command> --help` and `help <command>` print, or undefined for no such command. */
export function commandHelp(name: string): string | undefined {
  const spec = specOf(name);
  if (!spec) return undefined;
  const lines = ["Usage:", ...spec.usage.flatMap(usageLines), "", ...wrap(spec.summary, WIDTH)];
  const flags = Object.entries(spec.flags ?? {}).map(([flag, { value, help }]) => ({
    head: value ? `${flag} <${value}>` : flag,
    help,
  }));
  if (spec.claudeDirFlag) {
    flags.push({
      head: "--claude-dir=<path>",
      help: "Read this Claude data directory for this run only (repeatable)",
    });
  }
  if (flags.length > 0) {
    const column = Math.max(...flags.map((f) => f.head.length)) + 4;
    lines.push("", "Options:");
    for (const { head, help } of flags) {
      const [first, ...more] = wrap(help, WIDTH - column);
      lines.push(`  ${head}`.padEnd(column) + first);
      for (const l of more) lines.push(" ".repeat(column) + l);
    }
  }
  for (const note of spec.notes ?? []) lines.push("", ...wrap(note, WIDTH));
  return lines.join("\n");
}

/** Own keys only: `constructor` is not a command. */
export const specOf = (name: string | undefined): CommandSpec | undefined =>
  name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;

/**
 * What is wrong with a command's arguments, or undefined. An argument that is
 * not understood is refused rather than ignored: dropping it runs something
 * other than what was asked for, with a success exit code.
 */
export function argumentError(command: string | undefined, rest: string[]): string | undefined {
  const spec = specOf(command);
  if (!spec) return undefined;
  const flags = spec.flags ?? {};
  let positionals = 0;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] as string;
    if (arg.startsWith("--")) {
      const name = arg.split("=")[0] as string;
      if (!Object.hasOwn(flags, name)) return `unknown flag '${arg}' for ${command}`;
      if (flags[name]?.value !== undefined) {
        // The value may start with one "-": an encoded project id does.
        const next = rest[i + 1];
        if (arg === name && next !== undefined && !next.startsWith("--")) i++;
      } else if (arg !== name) return `${name} does not take a value`;
      continue;
    }
    if (spec.maxPositionals === undefined) continue;
    // Only `sessions` takes a value that can start with "-" (a project id).
    if (arg.startsWith("-") && command !== "sessions")
      return `unknown flag '${arg}' for ${command}`;
    if (++positionals > spec.maxPositionals) return `unexpected argument '${arg}' for ${command}`;
  }
  return undefined;
}

/** Edits (insert, delete, replace, swap two neighbours) that turn `a` into `b`. */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  const at = (i: number, j: number) => d[i]?.[j] ?? 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const same = a[i - 1] === b[j - 1];
      let best = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (same ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, at(i - 2, j - 2) + 1);
      }
      (d[i] as number[])[j] = best;
    }
  }
  return at(a.length, b.length);
}

/** The command a mistyped one most likely meant, or undefined when none is close. */
export function suggestCommand(typed: string): string | undefined {
  const word = typed.toLowerCase().replace(/^-+/, "").slice(0, 40);
  if (word.length < 2) return undefined;
  const names = [...Object.keys(COMMANDS), "help"];
  const begins = names.filter((n) => n.startsWith(word));
  if (begins.length === 1) return begins[0];
  const [best] = names
    .map((name) => ({ name, distance: editDistance(word, name) }))
    .sort((a, b) => a.distance - b.distance);
  // Two typos, or one in a short word: beyond that it is a guess.
  return best && best.distance <= (word.length > 4 ? 2 : 1) ? best.name : undefined;
}
