import { describe, expect, it } from "vitest";
import { ConfigError, envConfig, resolveConfig, validate } from "../src/config.js";
import { countLines, parseNumstat } from "../src/git.js";
import { globToRegExp, isAbsoluteAny, normalize, relativeTo } from "../src/paths.js";
import { lineDelta, pendingChange, splitLines } from "../src/pending.js";

describe("paths (host-independent)", () => {
  it.each([
    ["C:\\Users\\me\\repo\\src\\a.ts", "c:/Users/me/repo/src/a.ts"],
    ["c:/x/./y/../z/", "c:/x/z"],
    ["/home/me/repo//src/", "/home/me/repo/src"],
    ["\\\\server\\share\\repo\\a", "//server/share/repo/a"],
    ["src\\..\\..\\a", "../a"],
    ["/../a", "/a"],
  ])("normalize %s", (a, b) => {
    expect(normalize(a)).toBe(b);
  });
  it("detects absolute paths of either OS", () => {
    expect(["/a", "C:\\a", "d:/a", "\\\\srv\\s"].map(isAbsoluteAny)).toEqual([true, true, true, true]);
    expect(["a", "./a", "C:a", "..\\a"].map(isAbsoluteAny)).toEqual([false, false, false, false]);
  });
  it("relativeTo handles Windows tool paths against git's C:/ root, case-insensitively", () => {
    expect(relativeTo("C:/Users/Me/repo", "c:\\users\\me\\REPO\\src\\App.tsx")).toBe("src/App.tsx");
    expect(relativeTo("C:/Users/Me/repo", "src\\a.ts", "C:\\Users\\Me\\repo\\pkg")).toBe("pkg/src/a.ts");
    expect(relativeTo("C:/Users/Me/repo", "C:\\Users\\Me\\repo2\\a.ts")).toBeUndefined();
    expect(relativeTo("C:/Users/Me/repo", "D:\\repo\\a.ts")).toBeUndefined();
  });
  it("relativeTo on POSIX is case-sensitive and rejects prefixes", () => {
    expect(relativeTo("/r/app", "/r/app/src/a.ts")).toBe("src/a.ts");
    expect(relativeTo("/r/app", "/r/App/src/a.ts")).toBeUndefined();
    expect(relativeTo("/r/app", "/r/app-old/a.ts")).toBeUndefined();
    expect(relativeTo("/r/app", "../b.ts", "/r/app/sub")).toBe("b.ts");
    expect(relativeTo("/r/app", "/r/app")).toBe("");
  });
  it("globs", () => {
    const t = (g: string, p: string) => globToRegExp(g).test(p);
    expect(t("package-lock.json", "packages/x/package-lock.json")).toBe(true);
    expect(t("*.min.js", "public/a.min.js")).toBe(true);
    expect(t("dist/**", "dist/a/b.js")).toBe(true);
    expect(t("dist/**", "src/dist/a.js")).toBe(false);
    expect(t("**/__snapshots__/**", "src/__snapshots__/a.snap")).toBe(true);
    expect(t("**/*.gen.ts", "a.gen.ts")).toBe(true);
    expect(t("src/*.ts", "src/a/b.ts")).toBe(false);
    expect(t("*.{png,jpg}", "img/a.jpg")).toBe(true);
    expect(t("docs/", "docs/x.md")).toBe(true);
    expect(t("{docs/**,gen?.ts}", "docs/a/b.md")).toBe(true);
    expect(t("{docs/**,gen?.ts}", "gen1.ts")).toBe(true);
    expect(t("{docs/**,gen?.ts}", "gen.ts")).toBe(false);
    expect(t("a?c.txt", "abc.txt")).toBe(true);
    expect(t("a.txt", "xa.txt")).toBe(false);
    expect(t("generated\\**", "generated/x.ts")).toBe(true);
  });
});

describe("numstat / countLines", () => {
  it("parses -z numstat including binaries, tabs and newlines in names", () => {
    const out = "3\t1\tsrc/a.ts\0-\t-\timg/logo.png\0" + "1\t0\tweird\tname\nx.txt\0";
    expect(parseNumstat(out)).toEqual([
      { path: "src/a.ts", added: 3, deleted: 1, binary: false, untracked: false },
      { path: "img/logo.png", added: 0, deleted: 0, binary: true, untracked: false },
      { path: "weird\tname\nx.txt", added: 1, deleted: 0, binary: false, untracked: false },
    ]);
    expect(parseNumstat("")).toEqual([]);
  });
  it("counts lines like git", () => {
    expect(countLines(Buffer.from(""))).toBe(0);
    expect(countLines(Buffer.from("a"))).toBe(1);
    expect(countLines(Buffer.from("a\nb\n"))).toBe(2);
    expect(countLines(Buffer.from("a\r\nb"))).toBe(2);
    expect(countLines(Buffer.from([1, 0, 2]))).toBeUndefined();
  });
});

describe("pending change estimate", () => {
  it("splitLines", () => {
    expect(splitLines("")).toEqual([]);
    expect(splitLines("a\r\nb\n")).toEqual(["a", "b"]);
  });
  it("lineDelta is a multiset diff", () => {
    expect(lineDelta("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual({ added: 2, deleted: 1 });
    expect(lineDelta("", "x\ny")).toEqual({ added: 2, deleted: 0 });
    expect(lineDelta("x\nx\n", "x\n")).toEqual({ added: 0, deleted: 1 });
    expect(lineDelta("same", "same")).toEqual({ added: 0, deleted: 0 });
  });
  it("Edit / MultiEdit / NotebookEdit / unknown", () => {
    expect(pendingChange("Edit", { file_path: "/x/a.ts", old_string: "a\nb", new_string: "a\nc\nd" })).toEqual({ file: "/x/a.ts", added: 2, deleted: 1 });
    expect(pendingChange("MultiEdit", { file_path: "a", edits: [{ old_string: "a", new_string: "b" }, null, { old_string: "", new_string: "c\nd" }] })).toEqual({ file: "a", added: 3, deleted: 1 });
    expect(pendingChange("NotebookEdit", { notebook_path: "n.ipynb", new_source: "x\ny" })).toMatchObject({ added: 2 });
    expect(pendingChange("NotebookEdit", { notebook_path: "n.ipynb", new_source: "x", edit_mode: "delete" })).toMatchObject({ added: 0 });
    expect(pendingChange("Edit", {})).toBeUndefined();
    expect(pendingChange("Bash", { file_path: "a" })).toBeUndefined();
  });
  it("Write of a missing file counts every line", () => {
    expect(pendingChange("Write", { file_path: "/definitely/missing.ts", content: "a\nb\nc\n" })).toMatchObject({ added: 3, deleted: 0 });
  });
});

describe("config", () => {
  it("validates", () => {
    expect(validate({ maxLines: 10, mode: "deny", exclude: ["*.gen.ts"], untracked: false, $schema: "x" }, "f")).toEqual({ maxLines: 10, mode: "deny", exclude: ["*.gen.ts"], untracked: false });
    expect(validate(undefined, "f")).toEqual({});
    expect(() => validate({ maxLines: -1 }, "f")).toThrow(ConfigError);
    expect(() => validate({ maxLines: 1.5 }, "f")).toThrow(/non-negative integer/);
    expect(() => validate({ mode: "block" }, "f")).toThrow(/mode/);
    expect(() => validate({ maxline: 3 }, "f")).toThrow(/unknown option "maxline"/);
    expect(() => validate({ base: "--output=x" }, "f")).toThrow(/git ref/);
    expect(() => validate({ exclude: "x" }, "f")).toThrow(/array/);
    expect(() => validate([], "f")).toThrow(/object/);
    expect(() => validate({ untracked: "no" }, "f")).toThrow(/true or false/);
  });
  it("reads env and layers", () => {
    expect(envConfig({ DIFFCAP_MAX_LINES: "50", DIFFCAP_MODE: "warn" })).toEqual({ maxLines: 50, mode: "warn" });
    expect(() => envConfig({ DIFFCAP_MAX_FILES: "many" })).toThrow(ConfigError);
    expect(resolveConfig({ maxLines: 1, maxFiles: 2 }, { maxLines: 3 })).toMatchObject({ maxLines: 3, maxFiles: 2, mode: "ask" });
  });
});
