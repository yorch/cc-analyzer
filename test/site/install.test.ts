import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The installers run for real; only the network is replaced (a stub `curl` on
// PATH, a stub `Invoke-WebRequest` function). Both must behave the same way.

const SITE = join(import.meta.dir, "../../site/public");
const BINARY = "the release binary";
const HASH = new Bun.CryptoHasher("sha256").update(BINARY).digest("hex");
const manifest = (asset: string, hash = HASH) => `${"0".repeat(64)}  other\n${hash}  ${asset}\n`;

interface Scenario {
  version?: string;
  /** HTTP status of the SHA256SUMS request; 0 = no answer. */
  status: number;
  sums?: string;
  /** install.sh only: the hashing tools on PATH (default: whatever is there). */
  hashTools?: string[];
}
interface Outcome {
  code: number;
  output: string;
  installed: string | undefined;
  leftovers: string[];
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cc-analyzer-install-"));
  for (const d of ["bin", "out", "tmp"]) mkdirSync(join(dir, d));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function finish(cmd: string[], env: Record<string, string>, bin: string): Promise<Outcome> {
  const proc = Bun.spawn(cmd, {
    env: {
      ...process.env,
      CC_ANALYZER_INSTALL_DIR: join(dir, "out"),
      TMPDIR: join(dir, "tmp"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const target = join(dir, "out", bin);
  return {
    code,
    // PowerShell wraps and colors error text to the console width.
    output: Bun.stripANSI(`${out}${err}`).replace(/\s*\n\s*(\|\s*)?/g, " "),
    installed: existsSync(target) ? readFileSync(target, "utf8") : undefined,
    leftovers: [
      ...readdirSync(join(dir, "tmp")).filter((f) => f.startsWith("tmp.")),
      ...readdirSync(join(dir, "out")).filter((f) => f !== bin),
    ],
  };
}

async function runSh(s: Scenario): Promise<Outcome> {
  const asset = `cc-analyzer-${process.platform}-${process.arch}`;
  writeFileSync(join(dir, "sums"), s.sums ?? manifest(asset));
  writeFileSync(join(dir, "asset"), BINARY);
  const curl = join(dir, "bin", "curl");
  writeFileSync(
    curl,
    `#!/bin/sh
out=""; url=""; fail=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift ;;
    -w) shift ;;
    -*f*) case "$1" in --*) ;; *) fail=1 ;; esac ;;
    https:*) url=$1 ;;
  esac
  shift
done
case "$url" in
  */releases/latest) printf 'https://github.com/yorch/cc-analyzer/releases/tag/v9.9.9' ;;
  */SHA256SUMS)
    [ ${s.status} = 0 ] && { printf 000; echo "curl: (7) no route" >&2; exit 7; }
    [ ${s.status} != 200 ] && [ $fail = 1 ] && exit 22
    if [ -n "$out" ]; then cat "${dir}/sums" > "$out"; printf ${s.status}; else cat "${dir}/sums"; fi ;;
  *) cat "${dir}/asset" > "$out" ;;
esac
`,
  );
  chmodSync(curl, 0o755);
  let path = process.env.PATH as string;
  if (s.hashTools) {
    // The same PATH, folder by folder, holding only these commands.
    const needed = ["uname", "sed", "mktemp", "awk", "head", "rm", "mkdir", "chmod", "mv", "cat"];
    path = path
      .split(":")
      .map((folder, i) => {
        const mirror = join(dir, `path-${i}`);
        mkdirSync(mirror, { recursive: true });
        for (const tool of [...needed, ...(s.hashTools ?? [])])
          if (existsSync(join(folder, tool)) && !existsSync(join(mirror, tool)))
            symlinkSync(join(folder, tool), join(mirror, tool));
        return mirror;
      })
      .join(":");
  }
  return finish(
    [Bun.which("sh") as string, join(SITE, "install.sh")],
    {
      PATH: `${join(dir, "bin")}:${path}`,
      CC_ANALYZER_VERSION: s.version ?? "latest",
    },
    "cc-analyzer",
  );
}

const pwsh = process.env.CC_ANALYZER_TEST_PWSH ?? Bun.which("pwsh");

async function runPs1(s: Scenario): Promise<Outcome> {
  writeFileSync(join(dir, "sums"), s.sums ?? manifest("cc-analyzer-windows-x64.exe"));
  writeFileSync(join(dir, "asset"), BINARY);
  const script = `
function Invoke-WebRequest {
  param($Uri, $OutFile, [switch]$UseBasicParsing)
  if ($Uri -notlike '*/SHA256SUMS') { Copy-Item '${dir}/asset' $OutFile; return }
  if (${s.status} -eq 0) { throw [System.Net.Http.HttpRequestException]::new('no route') }
  if (${s.status} -ne 200) {
    $r = [System.Net.Http.HttpResponseMessage]::new([System.Net.HttpStatusCode]${s.status})
    throw [Microsoft.PowerShell.Commands.HttpResponseException]::new('HTTP ${s.status}', $r)
  }
  # What GitHub's application/octet-stream really yields: bytes, not a string.
  [pscustomobject]@{ Content = [IO.File]::ReadAllBytes('${dir}/sums') }
}
. '${join(SITE, "install.ps1")}'
`;
  const file = join(dir, "run.ps1");
  writeFileSync(file, script);
  return finish(
    [pwsh as string, "-NoProfile", "-NonInteractive", "-File", file],
    { CC_ANALYZER_VERSION: s.version ?? "latest", POWERSHELL_TELEMETRY_OPTOUT: "1" },
    "cc-analyzer.exe",
  );
}

for (const [name, run, available] of [
  ["install.sh", runSh, process.platform !== "win32"],
  // GitHub's runners ship pwsh; elsewhere this half is skipped.
  ["install.ps1", runPs1, pwsh !== null],
] as const) {
  describe.skipIf(!available)(name, () => {
    const refused = (r: Outcome, reason: RegExp) => {
      expect(r.output).toMatch(reason);
      expect(r.code).not.toBe(0);
      expect(r.installed).toBeUndefined();
      expect(r.leftovers).toEqual([]);
    };

    test("installs a download that matches the manifest", async () => {
      const r = await run({ status: 200 });
      expect(r.output).toContain("checksum verified");
      expect(r.code).toBe(0);
      expect(r.installed).toBe(BINARY);
      expect(r.leftovers).toEqual([]);
    }, 30_000);

    test("refuses a mismatch and an unlisted asset", async () => {
      const asset = name === "install.sh" ? process.platform : "windows";
      const arch = name === "install.sh" ? process.arch : "x64.exe";
      refused(
        await run({ status: 200, sums: manifest(`cc-analyzer-${asset}-${arch}`, "f".repeat(64)) }),
        /checksum mismatch/,
      );
      refused(await run({ status: 200, sums: manifest("something-else") }), /does not list/);
    }, 30_000);

    test("refuses when the manifest cannot be fetched", async () => {
      refused(await run({ status: 0 }), /could not fetch SHA256SUMS/);
      refused(await run({ status: 503 }), /could not fetch SHA256SUMS/);
      refused(await run({ status: 404 }), /could not fetch SHA256SUMS/);
      refused(await run({ status: 404, version: "v0.27.0" }), /could not fetch SHA256SUMS/);
      // An old release is exempt for a real 404 only, not for an outage.
      refused(await run({ status: 503, version: "v0.2.0" }), /could not fetch SHA256SUMS/);
    }, 60_000);

    test("still installs a pinned release from before the manifest existed", async () => {
      const r = await run({ status: 404, version: "v0.2.0" });
      expect(r.output).toContain("predates SHA256SUMS");
      expect(r.code).toBe(0);
      expect(r.installed).toBe(BINARY);
    }, 30_000);
  });
}

describe.skipIf(process.platform === "win32")("install.sh without a sha256 command", () => {
  const asset = `cc-analyzer-${process.platform}-${process.arch}`;

  test("installs nothing when no tool can verify the download", async () => {
    for (const hash of [HASH, "0".repeat(64)]) {
      const r = await runSh({ status: 200, hashTools: [], sums: manifest(asset, hash) });
      expect(r.output).toMatch(/no sha256sum, shasum or openssl.*nothing was installed/);
      expect(r.code).not.toBe(0);
      expect(r.installed).toBeUndefined();
      expect(r.leftovers).toEqual([]);
    }
  }, 30_000);

  test("a release from before the manifest needs no tool", async () => {
    const r = await runSh({ status: 404, version: "v0.2.0", hashTools: [] });
    expect(r.code).toBe(0);
    expect(r.installed).toBe(BINARY);
  }, 30_000);

  test.skipIf(!Bun.which("openssl"))(
    "falls back to openssl",
    async () => {
      const bad = await runSh({
        status: 200,
        hashTools: ["openssl"],
        sums: manifest(asset, "f".repeat(64)),
      });
      expect(bad.output).toContain("checksum mismatch");
      expect(bad.installed).toBeUndefined();
      const good = await runSh({ status: 200, hashTools: ["openssl"] });
      expect(good.output).toContain("checksum verified");
      expect(good.installed).toBe(BINARY);
    },
    30_000,
  );
});
