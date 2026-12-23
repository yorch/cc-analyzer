import { describe, expect, test } from "bun:test";
import { SECTION_LABEL } from "../../src/core/session-signals.ts";
import {
  callDaysHref,
  evidenceHref,
  SCOPE_PARAMS,
  scopeFilters,
  signalHref,
  signalUrl,
} from "../../web/src/evidence-link.ts";
import { resolveHashParam } from "../../web/src/hash-param.ts";

describe("evidence links", () => {
  test("a scoped target survives the trip through the hash", () => {
    const scope = {
      projectId: "alias~a&b=c?d",
      tool: "mcp__x__y z",
      version: "2.1.9",
      idle: "75%+ idle",
      from: "2026-01-05",
      to: "2026-02-01",
      activeFrom: "2026-01-06",
      activeTo: "2026-01-12",
    };
    const href = evidenceHref({ kind: "sessions", signal: "retries", ...scope, top: [] });
    expect(href.startsWith("#/sessions?by=retries&")).toBe(true);
    for (const [field, param] of Object.entries(SCOPE_PARAMS)) {
      expect(resolveHashParam<string>(href, param, "")).toBe(scope[field as keyof typeof scope]);
    }
    expect(new URL(signalUrl("retries", scope), "http://x").searchParams.get("idle")).toBe(
      "75%+ idle",
    );
  });

  test("an unscoped list carries no empty params", () => {
    expect(signalHref("cost", { projectId: undefined, tool: "" })).toBe("#/sessions?by=cost");
  });

  test("each part of a scope is a filter that can be taken off, also a malformed one", () => {
    expect(scopeFilters({ from: "garbage", tool: "Bash", to: "" }, "")).toEqual([
      ["tool", "Bash"],
      ["from", "started garbage or later"],
    ]);
    expect(scopeFilters({ projectId: "p" }, "~/app")).toEqual([["projectId", "~/app"]]);
    expect(scopeFilters(undefined, "")).toEqual([]);
  });

  test("a range of call days is one filter, named apart from a start-day range", () => {
    expect(callDaysHref({ start: "2026-01-05", end: "2026-01-11" }, "p")).toBe(
      "#/sessions?by=cost&project=p&active-from=2026-01-05&active-to=2026-01-11",
    );
    expect(scopeFilters({ activeFrom: "2026-01-05", activeTo: "2026-01-11" }, "")).toEqual([
      ["activeFrom", "API calls 2026-01-05 to 2026-01-11"],
    ]);
    expect(scopeFilters({ activeFrom: "2026-01-05", activeTo: "2026-01-05" }, "")).toEqual([
      ["activeFrom", "API calls on 2026-01-05"],
    ]);
    expect(scopeFilters({ activeTo: "2026-01-11" }, "")).toEqual([
      ["activeTo", "API calls 2026-01-11 or earlier"],
    ]);
  });

  test("every section has a page", () => {
    for (const section of Object.keys(SECTION_LABEL) as (keyof typeof SECTION_LABEL)[]) {
      expect(evidenceHref({ kind: "section", section })).toMatch(/^#\/(insights|trends|tools)\?/);
    }
  });
});
