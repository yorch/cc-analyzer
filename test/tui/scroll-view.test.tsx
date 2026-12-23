import { describe, expect, test } from "bun:test";
import { Box, Text } from "ink";
import { ScrollView } from "../../src/tui/components/ScrollView.tsx";
import { renderTerminal } from "../helpers/terminal.ts";
import { waitForFrame, writeUntil } from "../helpers/tui.ts";

// Long paragraphs, one source line each: what a Claude retrospective looks like.
const paragraphs = (n: number) =>
  Array.from({ length: n }, (_, i) => `P${i + 1} ${"word ".repeat(30)}E${i + 1}`).join("\n");

const view = (text: string, follow = false) => (
  <Box flexDirection="column" height={10} overflow="hidden">
    <ScrollView height={8} isActive follow={follow}>
      <Text>{text}</Text>
    </ScrollView>
    <Text>BELOW</Text>
  </Box>
);

describe("ScrollView", () => {
  test("windows by wrapped lines, so every line can be reached", async () => {
    const t = renderTerminal(view(paragraphs(6)), 40, 12);
    await waitForFrame(t.lastFrame, "1–7 /");
    const seen = new Set<string>();
    const collect = () => {
      for (const m of t.lastFrame().matchAll(/\b[PE]\d\b/g)) seen.add(m[0]);
      expect(t.lastFrame()).toContain("BELOW");
    };
    collect();
    const total = Number(/\/ (\d+)/.exec(t.lastFrame())?.[1]);
    expect(total).toBeGreaterThan(20); // wrapped lines, not 6 source lines
    for (let at = 2; at <= total - 6; at++) {
      await writeUntil(t.stdin, "j", t.lastFrame, `${at}–${at + 6} /`);
      collect();
    }
    expect([...seen].sort()).toEqual([1, 2, 3, 4, 5, 6].flatMap((n) => [`E${n}`, `P${n}`]).sort());
    t.unmount();
  });

  test("shows no range line when everything fits", async () => {
    const t = renderTerminal(view("short"), 40, 12);
    await waitForFrame(t.lastFrame, "short");
    expect(t.lastFrame()).not.toContain("/");
    t.unmount();
  });

  test("follow stays at the end until scrolled up", async () => {
    const t = renderTerminal(view(paragraphs(4), true), 40, 12);
    await waitForFrame(t.lastFrame, "E4");
    await writeUntil(t.stdin, "g", t.lastFrame, "P1");
    expect(t.lastFrame()).not.toContain("E4");
    await writeUntil(t.stdin, "G", t.lastFrame, "E4");
    t.unmount();
  });

  test("G means the end, also of lines that were not measured yet", async () => {
    const t = renderTerminal(view(paragraphs(3)), 40, 12);
    await writeUntil(t.stdin, "G", t.lastFrame, "E3");
    t.rerender(view(paragraphs(5)));
    await waitForFrame(t.lastFrame, "E5");
    const total = Number(/\/ (\d+)/.exec(t.lastFrame())?.[1]);
    expect(t.lastFrame()).toContain(`${total - 6}–${total} / ${total}`);
    t.stdin.write("k"); // still steps from there
    await waitForFrame(t.lastFrame, `${total - 7}–${total - 1} / ${total}`);
    t.unmount();
  });
});
