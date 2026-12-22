import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { Text } from "../../src/tui/components/Text.tsx";
import { wrapText } from "../../src/tui/text.ts";

const CLIPBOARD = "\x1b]52;c;ZXZpbA==\x07";

test("control sequences in any string child never reach the terminal", () => {
  const { lastFrame, unmount } = render(
    <Text>
      before{` ${CLIPBOARD}title\x1b[2J`} <Text>{`nested\x9b31m \x08tool`}</Text>
      {3}
    </Text>,
  );
  expect(lastFrame()).toBe("before title nested tool3");
  unmount();
});

test("wrapped bodies are measured and shown without control sequences", () => {
  expect(wrapText(`${CLIPBOARD}one\r\x1b[2Jtwo`, 20)).toEqual(["one", "two"]);
});

test("the TUI prints only through the sanitizing Text", () => {
  const root = join(import.meta.dir, "../../src/tui");
  const offenders = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f) && !/components.Text\.tsx$/.test(f))
    .filter((f) =>
      /import \{[^}]*\bText\b[^}]*\} from "ink"/.test(readFileSync(join(root, f), "utf8")),
    );
  expect(offenders).toEqual([]);
});
