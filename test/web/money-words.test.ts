import { expect, test } from "bun:test";
import { Glob } from "bun";
import { type CostBasis, costWords } from "../../src/core/cost-framing.ts";

/** Words that say money changed hands, which on a flat plan it did not. */
const MONEY = /\b(spen[dt]|spending|paid|real money|savings)\b/i;

/** Source with comments and the lookups in the shared vocabulary removed. */
const wording = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1")
    .replace(/\b(words|costWords\(\w+\))\.\w+/g, "");

test("pages take their money words from costWords(), so a flat plan never reads as a bill", async () => {
  const root = `${import.meta.dir}/../..`;
  const files = [
    ...[
      "Dashboard",
      "Insights",
      "Project",
      "Projects",
      "Session",
      "Sessions",
      "Tools",
      "Trends",
    ].map((view) => `web/src/views/${view}.tsx`),
    "web/src/trend-charts.tsx",
    "web/src/SessionCharts.tsx",
    "web/src/SessionTimeline.tsx",
    ...["session-diagnostics", "session-insights", "session-signals", "stats-types", "digest"].map(
      (name) => `src/core/${name}.ts`,
    ),
    ...["App.tsx", "components/*.tsx", "screens/*.tsx"].flatMap((pattern) => [
      ...new Glob(`src/tui/${pattern}`).scanSync(root),
    ]),
  ];
  expect(files.length).toBeGreaterThan(20);
  for (const file of files) {
    const found = wording(await Bun.file(`${root}/${file}`).text())
      .split("\n")
      .filter((line) => MONEY.test(line));
    expect({ file, found }).toEqual({ file, found: [] });
  }
});

test("both bases fill the same words", () => {
  const shape = (basis: CostBasis) =>
    Object.entries(costWords(basis)).map(([k, v]) => [k, typeof v]);
  expect(shape("subscription")).toEqual(shape("api"));
  expect(costWords("api").Spend).toBe("Spend");
  expect(costWords("subscription").Spend).toBe("Usage");
});
