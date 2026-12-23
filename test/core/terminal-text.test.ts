import { describe, expect, test } from "bun:test";
import {
  singleLine,
  stripControl,
  terminalJson,
  terminalSafe,
} from "../../src/core/terminal-text.ts";

const ESC = "\u001b";

describe("stripControl", () => {
  test("removes whole escape sequences, payload included", () => {
    expect(stripControl(`a${ESC}[31mred${ESC}[0m${ESC}[2J`)).toBe("ared");
    expect(stripControl(`a${ESC}]0;owned\u0007b`)).toBe("ab");
    expect(stripControl(`a${ESC}]52;c;ZXZpbA==${ESC}\\b`)).toBe("ab");
    expect(stripControl(`a${ESC}Pq#0${ESC}\\b${ESC}c`)).toBe("ab");
    expect(stripControl("a\u009b31mb\u009d0;x")).toBe("ab0;x");
  });
  test("a bare CR becomes a newline; tabs and newlines survive", () => {
    expect(stripControl("real\rfake\r\nx\ty\u0008\u007f\u0000")).toBe("real\nfake\nx\ty");
  });
  test("an unterminated sequence never swallows the following lines", () => {
    expect(stripControl(`${ESC}]0;x\nkept\u0007`)).toBe("0;x\nkept");
    expect(stripControl(`x${ESC}`)).toBe("x");
  });
  test("characters that reverse the text around them go; right-to-left text stays", () => {
    expect(stripControl("a\u202egpj.exe\u202c \u2066b\u2069")).toBe("agpj.exe b");
    expect(stripControl("שלום \u200f(1)")).toBe("שלום \u200f(1)");
    expect(terminalJson({ t: "a\u202eb" })).toContain("a\\u202eb");
    expect(JSON.parse(terminalJson({ t: "a\u202eb" }))).toEqual({ t: "a\u202eb" });
  });
  test("ordinary and wide text is untouched", () => {
    expect(stripControl("héllo 日本 🎉\n")).toBe("héllo 日本 🎉\n");
  });
});

test("singleLine cannot forge a second line", () => {
  expect(singleLine("a\r\nb\tc\nd")).toBe("a b c d");
});

test("terminalSafe walks strings, arrays and record keys, leaving other values alone", () => {
  const at = new Date(0);
  const input = {
    title: `x${ESC}[2J`,
    tools: { [`Ba${ESC}[1msh`]: 2 },
    list: [`y${ESC}c`, 1, null],
    none: undefined,
    at,
  };
  expect(terminalSafe<unknown>(input)).toEqual({
    title: "x",
    tools: { Bash: 2 },
    list: ["y", 1, null],
    none: undefined,
    at,
  });
  expect(input.title).toContain(ESC);
});

test("terminalJson escapes DEL and C1 and still round-trips", () => {
  const v = { a: `\u009b2J\u007f${ESC}` };
  const text = terminalJson(v);
  expect(text).toMatch(/^[\n -~]*$/);
  expect(JSON.parse(text)).toEqual(v);
});
