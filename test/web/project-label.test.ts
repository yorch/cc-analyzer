import { describe, expect, test } from "bun:test";
import {
  digestKnownLabels,
  findingLabeller,
  projectMatches,
  rootLabeller,
  rootText,
  shortRootLabeller,
} from "../../web/src/project-label.ts";

const row = (
  claudeDir: string,
  projectPath: string | null,
  projectAlias: string | null = null,
) => ({
  claudeDir,
  projectPath,
  projectAlias,
  projectId: "p",
});

describe("shortRootLabeller", () => {
  test("single root: labels equal the abbreviated display name", () => {
    const rows = [
      row("/a/.claude", "/home/u/code/app"),
      row("/a/.claude", "/x"),
      row("/a/.claude", null, "mine"),
    ];
    const label = shortRootLabeller(rows);
    expect(label(rows.at(0) as (typeof rows)[number])).toBe("…/code/app");
    expect(label(rows.at(1) as (typeof rows)[number])).toBe("/x");
    expect(label(rows.at(2) as (typeof rows)[number])).toBe("mine");
  });

  test("two roots, same project: colliding labels get a [root] tag", () => {
    const rows = [
      row("/home/u/.claude", "/home/u/code/app"),
      row("/mnt/work/.claude", "/home/u/code/app"),
      row("/home/u/.claude", "/home/u/code/solo"),
    ];
    const label = shortRootLabeller(rows);
    expect(label(rows.at(0) as (typeof rows)[number])).toBe("…/code/app [u/.claude]");
    expect(label(rows.at(1) as (typeof rows)[number])).toBe("…/code/app [work/.claude]");
    expect(label(rows.at(2) as (typeof rows)[number])).toBe("…/code/solo");
  });
});

describe("rootLabeller", () => {
  test("uses the full path and tags only collisions", () => {
    const rows = [row("/r1/.claude", "/p/app"), row("/r2/.claude", "/p/app")];
    const label = rootLabeller(rows);
    expect(label(rows.at(0) as (typeof rows)[number])).toContain("/p/app [");
  });
});

describe("findingLabeller", () => {
  const f = (claudeDir: string | undefined) => ({
    projectId: "p",
    projectPath: "/work/app",
    claudeDir,
  });

  test("same name under two roots gets [root] tags", () => {
    const a = f("/home/u/rootA");
    const b = f("/home/u/rootB");
    const label = findingLabeller([a, b]);
    expect(label(a)).toBe("/work/app [rootA]");
    expect(label(b)).toBe("/work/app [rootB]");
  });

  test("single root and unscoped findings stay bare", () => {
    const a = f("/home/u/rootA");
    const u = f(undefined);
    const label = findingLabeller([a, u]);
    expect(label(a)).toBe("/work/app");
    expect(label(u)).toBe("/work/app");
  });
});

describe("labellers with `known` (the full project list)", () => {
  const home = row("/home/u/.claude", "/home/u/code/app");
  const work = row("/mnt/work/.claude", "/home/u/code/app");

  test("a lone survivor still tags against a twin cut from the rendered list", () => {
    expect(shortRootLabeller([home])(home)).toBe("…/code/app");
    expect(shortRootLabeller([home], [home, work])(home)).toBe("…/code/app [u/.claude]");
    expect(rootLabeller([work], [home, work])(work)).toBe("/home/u/code/app [work/.claude]");
  });

  test("absent or null known (still loading) keeps rows-only behavior", () => {
    expect(rootLabeller([home], null)(home)).toBe("/home/u/code/app");
    expect(rootLabeller([home], undefined)(home)).toBe("/home/u/code/app");
  });

  test("findingLabeller tags a lone finding against known projects", () => {
    const f = { projectId: "p", projectPath: "/home/u/code/app", claudeDir: "/home/u/.claude" };
    expect(findingLabeller([f])(f)).toBe("/home/u/code/app");
    expect(findingLabeller([f], [home, work])(f)).toBe("/home/u/code/app [u/.claude]");
  });

  test("an alias group spanning roots ('') never gets a tag", () => {
    const group = row("", null, "shared");
    expect(rootLabeller([group], [home, work])(group)).toBe("shared");
  });
});

describe("shortRootLabeller raw-id fallback", () => {
  test("a NULL path decodes the id instead of leaking <slug>~<name>", () => {
    const r = { ...row("/a/.claude", null), projectId: "0123abcd~-p-app" };
    const label = shortRootLabeller([r])(r);
    expect(label).not.toContain("~");
    expect(label).toBe("/p/app");
  });
});

describe("projectMatches", () => {
  const home = {
    ...row("/home/u/.claude", "/home/u/code/app"),
    projectId: "3f2a9c1b~-home-u-code-app",
  };
  const work = {
    ...row("/mnt/work/.claude", "/home/u/code/app"),
    projectId: "0e4d7a55~-home-u-code-app",
  };
  const other = {
    ...row("/home/u/.claude", "/home/u/code/zed"),
    projectId: "3f2a9c1b~-home-u-code-zed",
  };
  const rows = [home, work, other];
  const label = rootLabeller(rows);
  const hits = (q: string) => rows.filter((r) => projectMatches(q, r, label(r)));

  test("typing 'claude' does not match every row — only rows whose visible label carries it", () => {
    // the untagged `zed` row is out even though its raw root path contains '.claude'
    expect(hits("claude")).toEqual([home, work]);
    const lone = row("/a/.claude", "/p/solo");
    expect(projectMatches("claude", lone, rootLabeller([lone])(lone))).toBe(false);
  });
  test("hex fragments of the id's root slug do not match", () => {
    expect(hits("3f")).toEqual([]);
    expect(hits("0e4d")).toEqual([]);
  });
  test("the visible root tag finds only the tagged row", () => {
    expect(label(work)).toBe("/home/u/code/app [work/.claude]");
    expect(hits("work")).toEqual([work]);
    // the bare same-named twin shows its tag too, and the untagged row stays out
    expect(hits("[u/.claude]")).toEqual([home]);
  });
  test("matches label, path and alias, case-insensitively; empty matches all", () => {
    expect(hits("CODE/ZED")).toEqual([other]);
    const aliased = row("/a/.claude", "/x/y", "My Alias");
    expect(projectMatches("my ali", aliased, "My Alias")).toBe(true);
    expect(projectMatches("/x/y", aliased, "My Alias")).toBe(true);
    expect(projectMatches("  ", home, "x")).toBe(true);
  });
});

describe("projectMatches as the Projects filter (lone untagged rows)", () => {
  // Projects.tsx filters with projectMatches over the label it displays. A lone
  // project carries no [root] tag, so its path and alias must still find it.
  const lone = {
    ...row("/home/u/.claude", "/home/u/code/solo", "Solo Alias"),
    projectId: "9a8b7c6d~-x",
  };
  const twinA = { ...row("/home/u/.claude", "/home/u/code/app"), projectId: "1a1a1a1a~-x" };
  const twinB = { ...row("/mnt/work/.claude", "/home/u/code/app"), projectId: "2b2b2b2b~-x" };
  const rows = [lone, twinA, twinB];
  const label = rootLabeller(rows);
  const hits = (q: string) => rows.filter((r) => projectMatches(q, r, label(r)));

  test("a lone untagged project is found by its path and by its alias", () => {
    expect(label(lone)).toBe("Solo Alias");
    expect(hits("code/solo")).toEqual([lone]);
    expect(hits("solo alias")).toEqual([lone]);
  });
  test("a [root] tag stays searchable through the label", () => {
    expect(hits("work")).toEqual([twinB]);
    expect(hits("[u/.claude]")).toEqual([twinA]);
  });
  test("the raw id and the root path of a lone row do not match", () => {
    expect(hits("9a8b")).toEqual([]);
    expect(projectMatches("/home/u/.claude", lone, label(lone))).toBe(false);
  });
});

describe("rootText", () => {
  test("an alias group spanning roots reads 'several roots', never blank", () => {
    expect(rootText({ claudeDir: "" })).toBe("several roots");
    expect(rootText({ claudeDir: "/mnt/work/.claude" })).toBe("/mnt/work/.claude");
    expect(rootText({ claudeDir: "/a/machines/x/roots/y", rootName: "desk" })).toBe("desk");
  });
});

describe("digest card labelling (top project + copied markdown share `known`)", () => {
  const a = row("/r/rootA/.claude", "/dev/api");
  const b = row("/r/work/.claude", "/dev/api");
  const solo = row("/r/rootA/.claude", "/dev/unique");
  test("digestKnownLabels maps to full (label, root) pairs; undefined while loading", () => {
    expect(digestKnownLabels(undefined)).toBeUndefined();
    expect(digestKnownLabels([a, solo])).toEqual([
      { label: "/dev/api", root: "/r/rootA/.claude" },
      { label: "/dev/unique", root: "/r/rootA/.claude" },
    ]);
  });
  test("a lone digest row is tagged when the whole portfolio holds a twin", () => {
    expect(shortRootLabeller([a], [a, b, solo])(a)).toContain("[");
    expect(shortRootLabeller([solo], [a, b, solo])(solo)).not.toContain("[");
  });
  test("single root output is unchanged", () => {
    expect(shortRootLabeller([a], [a, solo])(a)).toBe("/dev/api");
  });
});
