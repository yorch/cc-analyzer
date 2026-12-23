import { expect, test } from "bun:test";
import { listenErrorMessage, networkUrls } from "../../src/web/server.ts";

test("a port in use points at another port", () => {
  const text = listenErrorMessage({ code: "EADDRINUSE", message: "" }, "127.0.0.1", 4317);
  expect(text).toContain("port 4317 is already in use");
  expect(text).toContain("--port=4318");
  expect(listenErrorMessage({ code: "EADDRINUSE" }, "127.0.0.1", 65535)).toContain("--port=4317");
});

test("a host that is not this computer's is named", () => {
  const error = { code: "EADDRNOTAVAIL", message: "listen" };
  expect(listenErrorMessage(error, "203.0.113.9", 4317)).toContain("'203.0.113.9'");
});

test("0.0.0.0 prints the addresses other devices can open", () => {
  const address = (value: string, family: "IPv4" | "IPv6", internal = false) =>
    ({ address: value, family, internal }) as never;
  const interfaces = {
    lo: [address("127.0.0.1", "IPv4", true)],
    en0: [address("192.168.1.9", "IPv4"), address("fe80::1", "IPv6"), address("fd00::9", "IPv6")],
    en1: undefined,
  };
  expect(networkUrls("0.0.0.0", 4317, interfaces)).toEqual(["http://192.168.1.9:4317"]);
  expect(networkUrls("::", 1, interfaces)).toEqual(["http://192.168.1.9:1", "http://[fd00::9]:1"]);
  expect(networkUrls("127.0.0.1", 4317, interfaces)).toEqual([]);
});
