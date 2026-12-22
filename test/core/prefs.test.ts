import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prefsConfigPath } from "../../src/core/paths.ts";
import {
  getAnalysisModel,
  getCostBasis,
  prefsProblem,
  setAnalysisModel,
  setCostBasis,
} from "../../src/core/prefs.ts";

let tmpDir: string;
let prevStateDir: string | undefined;

beforeEach(() => {
  prevStateDir = process.env.CC_ANALYZER_STATE_DIR;
  tmpDir = join("/tmp", `cc-analyzer-prefs-${process.pid}-${Date.now()}-${Math.random()}`);
  mkdirSync(tmpDir, { recursive: true });
  process.env.CC_ANALYZER_STATE_DIR = tmpDir;
});

afterEach(() => {
  if (prevStateDir === undefined) delete process.env.CC_ANALYZER_STATE_DIR;
  else process.env.CC_ANALYZER_STATE_DIR = prevStateDir;
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("getCostBasis", () => {
  test('defaults to "api" when prefs.json is missing', () => {
    expect(getCostBasis()).toBe("api");
  });

  test('defaults to "api" when prefs.json is corrupt', () => {
    writeFileSync(prefsConfigPath(), "{ not json");
    expect(getCostBasis()).toBe("api");
  });

  test('defaults to "api" for an unrecognized value', () => {
    writeFileSync(prefsConfigPath(), JSON.stringify({ costBasis: "yolo" }));
    expect(getCostBasis()).toBe("api");
  });
});

describe("setCostBasis / getCostBasis round-trip", () => {
  test("subscription persists and reads back", () => {
    setCostBasis("subscription");
    expect(getCostBasis()).toBe("subscription");
    const onDisk = JSON.parse(readFileSync(prefsConfigPath(), "utf8"));
    expect(onDisk.costBasis).toBe("subscription");
  });

  test("api persists and reads back", () => {
    setCostBasis("subscription");
    setCostBasis("api");
    expect(getCostBasis()).toBe("api");
  });
});

describe("prefs.json merge-tolerance", () => {
  test("setCostBasis preserves unknown existing keys", () => {
    writeFileSync(prefsConfigPath(), JSON.stringify({ someFuturePref: 42 }));
    setCostBasis("subscription");
    const onDisk = JSON.parse(readFileSync(prefsConfigPath(), "utf8"));
    expect(onDisk).toEqual({ someFuturePref: 42, costBasis: "subscription" });
  });
});

describe("getAnalysisModel / setAnalysisModel", () => {
  test("defaults to sonnet when unset", () => {
    expect(getAnalysisModel()).toBe("sonnet");
  });

  test("round-trips a valid model and preserves other keys", () => {
    setCostBasis("subscription");
    setAnalysisModel("opus");
    expect(getAnalysisModel()).toBe("opus");
    expect(getCostBasis()).toBe("subscription");
  });

  test("ignores a stored value that fails validation", () => {
    writeFileSync(prefsConfigPath(), JSON.stringify({ analysisModel: "bad model!" }));
    expect(getAnalysisModel()).toBe("sonnet");
  });
});

describe("a damaged prefs.json", () => {
  test.each(["{ not json", "null", "[]", '"x"', ""])("%p reads as defaults", (content) => {
    writeFileSync(prefsConfigPath(), content);
    expect(getCostBasis()).toBe("api");
    expect(prefsProblem()).toContain("not a valid JSON object");
  });

  test("a missing file is no problem", () => {
    expect(prefsProblem()).toBeUndefined();
  });

  test("the next setter keeps the old content aside", () => {
    writeFileSync(prefsConfigPath(), '{"claudeDirs": ["/work');
    setCostBasis("subscription");
    expect(getCostBasis()).toBe("subscription");
    expect(readFileSync(`${prefsConfigPath()}.corrupt`, "utf8")).toBe('{"claudeDirs": ["/work');
    expect(prefsProblem()).toBeUndefined();
  });

  test("a setting that cannot be saved throws instead of reporting success", () => {
    // A directory in the file's place: neither readable nor replaceable.
    mkdirSync(prefsConfigPath());
    expect(() => setCostBasis("subscription")).toThrow("Could not save the setting");
    expect(existsSync(prefsConfigPath())).toBe(true);
  });
});
