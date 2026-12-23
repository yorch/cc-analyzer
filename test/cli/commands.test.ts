import { describe, expect, test } from "bun:test";
import {
  argumentError,
  COMMANDS,
  commandHelp,
  commandOverview,
  suggestCommand,
} from "../../src/cli/commands.ts";

describe("the command table", () => {
  test("usage lines and accepted flags name the same flags", () => {
    for (const [name, spec] of Object.entries(COMMANDS)) {
      const used = new Set(spec.usage.join(" ").match(/--[a-z-]+/g) ?? []);
      expect([...used].sort(), name).toEqual(Object.keys(spec.flags ?? {}).sort());
    }
  });

  test("every command is in the overview and has its own help", () => {
    for (const [name, spec] of Object.entries(COMMANDS)) {
      expect(commandOverview()).toContain(`cc-analyzer ${name}`);
      const help = commandHelp(name) as string;
      for (const flag of Object.keys(spec.flags ?? {})) expect(help).toContain(`  ${flag}`);
      for (const line of `${help}\n${commandOverview()}`.split("\n")) {
        expect(line.length, line).toBeLessThanOrEqual(80);
      }
    }
    expect(commandHelp("nope")).toBeUndefined();
    expect(commandHelp("constructor")).toBeUndefined();
  });

  test("arguments are checked against it", () => {
    expect(argumentError("stats", ["--current", "--json"])).toBeUndefined();
    expect(argumentError("stats", ["--curent"])).toContain("--curent");
    expect(argumentError("report", ["--md=x"])).toContain("does not take a value");
    expect(argumentError("report", ["--week", "2026-07-01"])).toBeUndefined();
    expect(argumentError("stats", ["extra"])).toContain("extra");
  });

  test("a typo gets the likely command, nonsense gets none", () => {
    expect(suggestCommand("sesions")).toBe("sessions");
    expect(suggestCommand("indx")).toBe("index");
    expect(suggestCommand("STATS")).toBe("stats");
    expect(suggestCommand("frobnicate")).toBeUndefined();
    expect(suggestCommand("")).toBeUndefined();
  });
});
