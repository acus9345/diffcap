import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { evaluate, hookOutput, measure, readState } from "../src/core.js";
import { applied, directions, fingerprint } from "../src/fingerprint.js";
import { resolveConfig } from "../src/config.js";
import { gitIn, lines, repo, write } from "./helpers.js";

const env = {} as NodeJS.ProcessEnv;
const edit = (cwd: string, file: string, oldS: string, newS: string) => ({ tool_name: "Edit", cwd, tool_input: { file_path: file, old_string: oldS, new_string: newS } });
const writeCall = (cwd: string, file: string, content: string) => ({ tool_name: "Write", cwd, tool_input: { file_path: file, content } });

describe("measure", () => {
  it("counts tracked, staged and untracked changes, excluding lockfiles", () => {
    const d = repo({ "a.ts": lines(10), "b.ts": "x\n" });
    write(d, { "a.ts": lines(10).replace("line 3", "LINE 3") + "extra\n", "new.ts": lines(5), "package-lock.json": lines(5000), "img.bin": Buffer.from([0, 1, 2]) });
    write(d, { "b.ts": "y\n" });
    gitIn(d, "add", "b.ts");
    const m = measure(d, resolveConfig({}));
    expect(m.changes.map((c) => c.path).sort()).toEqual(["a.ts", "b.ts", "img.bin", "new.ts"]);
    expect(m.lines).toBe(3 + 2 + 5 + 0);
    expect(m.files).toBe(4);
    expect(m.excluded).toEqual(["package-lock.json"]);
    expect(m.changes.find((c) => c.path === "img.bin")).toMatchObject({ binary: true, untracked: true });
  });
  it("supports added-only, no-untracked, custom excludes and an unborn branch", () => {
    const d = repo({}, false);
    write(d, { "a.ts": lines(3), "gen/x.ts": lines(100) });
    const m = measure(d, resolveConfig({ exclude: ["gen/**"] }));
    expect(m).toMatchObject({ lines: 3, files: 1 });
    expect(measure(d, resolveConfig({ untracked: false })).files).toBe(0);
    const d2 = repo({ "a.ts": lines(10) });
    write(d2, { "a.ts": lines(4) });
    expect(measure(d2, resolveConfig({})).lines).toBe(6);
    expect(measure(d2, resolveConfig({ countDeletions: false })).lines).toBe(0);
  });
  it("compares against another base", () => {
    const d = repo({ "a.ts": "1\n" });
    gitIn(d, "checkout", "-qb", "feat");
    write(d, { "a.ts": "1\n2\n3\n" });
    gitIn(d, "commit", "-qam", "more");
    expect(measure(d, resolveConfig({})).lines).toBe(0);
    expect(measure(d, resolveConfig({ base: "main" })).lines).toBe(2);
  });
  it("does not count what landed on the base branch after the branch point", () => {
    const d = repo({ "a.ts": "1\n" });
    gitIn(d, "checkout", "-qb", "feat");
    write(d, { "b.ts": lines(2) });
    gitIn(d, "add", "-A");
    gitIn(d, "commit", "-qm", "feat");
    gitIn(d, "checkout", "-q", "main");
    write(d, { "c.ts": lines(500) });
    gitIn(d, "add", "-A");
    gitIn(d, "commit", "-qm", "main moved on");
    gitIn(d, "checkout", "-q", "feat");
    expect(measure(d, resolveConfig({ base: "main" }))).toMatchObject({ lines: 2, files: 1 });
  });
});

describe("evaluate", () => {
  it("allows small edits and asks once the projected size passes the cap", () => {
    const d = repo({ "a.ts": lines(50) });
    write(d, { "a.ts": lines(50) + lines(8, "new") });
    const ok = evaluate(edit(d, join(d, "a.ts"), "line 1", "LINE 1"), { env, overrides: { maxLines: 10 } });
    expect(ok).toMatchObject({ action: "allow", current: { lines: 8, files: 1 }, projected: { lines: 10, files: 1 } });
    expect(hookOutput(ok)).toBeUndefined();
    const v = evaluate(edit(d, join(d, "a.ts"), "line 1\nline 2", "X"), { env, overrides: { maxLines: 10 }, state: false });
    expect(v.action).toBe("ask");
    expect(v.projected).toEqual({ lines: 11, files: 1 });
    expect(v.reason).toMatch(/11 changed lines \(cap 10\) since the last commit/);
    expect(hookOutput(v)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: v.reason } });
  });
  it("caps the number of files, but never for files already changed", () => {
    const d = repo({ "a.ts": "a\n", "b.ts": "b\n" });
    write(d, { "a.ts": "A\n" });
    const o = { env, overrides: { maxFiles: 1, mode: "deny" as const } };
    const v = evaluate(writeCall(d, "b.ts", "B\n"), o);
    expect(v).toMatchObject({ action: "deny", projected: { files: 2 } });
    expect(v.reason).toMatch(/2 changed files \(cap 1\)[\s\S]*split the work/);
    expect(evaluate(edit(d, "a.ts", "A", "AA"), o).action).toBe("allow");
  });
  it("warn mode adds context instead of a decision", () => {
    const d = repo({ "a.ts": "a\n" });
    const v = evaluate(writeCall(d, "c.ts", lines(20)), { env, overrides: { maxLines: 5, mode: "warn" } });
    expect(v.action).toBe("warn");
    expect(hookOutput(v)).toEqual({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: v.reason } });
  });
  it("Write over an existing file counts the line delta, not the whole file", () => {
    const d = repo({ "big.ts": lines(1000) });
    const v = evaluate(writeCall(d, join(d, "big.ts"), lines(1000).replace("line 5\n", "line five\n")), { env, overrides: { maxLines: 5 } });
    expect(v).toMatchObject({ action: "allow", projected: { lines: 2 } });
  });
  it("Edit with replace_all multiplies by the number of occurrences", () => {
    const d = repo({ "a.ts": "foo\nfoo\nfoo\nbar\n" });
    const v = evaluate({ tool_name: "Edit", cwd: d, tool_input: { file_path: "a.ts", old_string: "foo", new_string: "baz", replace_all: true } }, { env, overrides: { maxLines: 100 } });
    expect(v.projected?.lines).toBe(6);
  });
  it("skips non-edit tools, non-repos, excluded and outside files, and DIFFCAP_DISABLE", () => {
    const d = repo({ "a.ts": "a\n" });
    const big = lines(1000);
    expect(evaluate({ tool_name: "Bash", cwd: d, tool_input: { command: "rm -rf /" } }, { env }).skipped).toMatch(/does not edit/);
    expect(evaluate(writeCall("/", "/tmp/x.ts", big), { env }).skipped).toBeDefined();
    expect(evaluate(writeCall(d, "pnpm-lock.yaml", big), { env, overrides: { maxLines: 1 } }).skipped).toMatch(/excluded/);
    expect(evaluate(writeCall(d, "/elsewhere/x.ts", big), { env, overrides: { maxLines: 1 } }).skipped).toMatch(/outside/);
    expect(evaluate(writeCall(d, "x.ts", big), { env: { DIFFCAP_DISABLE: "1" }, overrides: { maxLines: 1 } }).skipped).toMatch(/DIFFCAP_DISABLE/);
    expect(evaluate({ tool_name: "Edit", cwd: d, tool_input: {} }, { env }).skipped).toMatch(/no file path/);
    expect(evaluate({}, { env }).action).toBe("allow");
  });
  it("never asks about files git does not count", () => {
    const d = repo({ ".gitignore": "tmp/\n", "a.ts": "a\n" });
    const o = { env, overrides: { maxLines: 5 } };
    expect(evaluate(writeCall(d, "tmp/notes.md", lines(50)), o).skipped).toMatch(/ignored by git/);
    expect(evaluate(writeCall(d, "new.ts", lines(50)), o).action).toBe("ask");
    const tracked = { env, overrides: { maxLines: 5, untracked: false } };
    expect(evaluate(writeCall(d, "new.ts", lines(50)), tracked).skipped).toMatch(/not tracked/);
    expect(evaluate(writeCall(d, "a.ts", lines(50)), tracked).action).toBe("ask");
  });
  it("reads config files that start with a byte order mark", () => {
    const d = repo({ "package.json": `\uFEFF${JSON.stringify({ name: "x", diffcap: { maxLines: 5 } })}` });
    expect(evaluate(writeCall(d, "new.ts", lines(50)), { env }).action).toBe("ask");
  });
  it("regression: a path through a symlink or junction to the repo still counts (git reports the real path)", () => {
    const d = repo({ "a.ts": "a\n" });
    const link = join(mkdtempSync(join(tmpdir(), "diffcap-link-")), "repo");
    symlinkSync(d, link, process.platform === "win32" ? "junction" : "dir");
    const v = evaluate(writeCall(link, join(link, "new.ts"), lines(50)), { env, overrides: { maxLines: 10 } });
    expect(v.skipped).toBeUndefined();
    expect(v.action).not.toBe("allow");
    expect(evaluate(writeCall(link, "pnpm-lock.yaml", lines(50)), { env, overrides: { maxLines: 1 } }).skipped).toMatch(/excluded/);
  });
  it("edits that only delete or keep size never trigger the line cap", () => {
    const d = repo({ "a.ts": lines(20) });
    write(d, { "a.ts": lines(20, "changed") });
    const v = evaluate(edit(d, "a.ts", "changed 1", "changed one"), { env, overrides: { maxLines: 10 } });
    expect(v.action).toBe("ask"); // 40 → 42
    const del = evaluate(edit(d, "a.ts", "changed 1\n", ""), { env, overrides: { maxLines: 10, countDeletions: false } });
    expect(del.action).toBe("allow"); // adds no lines
  });
  it("reads .diffcap.json / package.json and env, with flags winning", () => {
    const d = repo({ "a.ts": "a\n", ".diffcap.json": JSON.stringify({ maxLines: 2, mode: "deny" }) });
    expect(evaluate(writeCall(d, "b.ts", lines(3)), { env }).action).toBe("deny");
    expect(evaluate(writeCall(d, "b.ts", lines(3)), { env: { DIFFCAP_MAX_LINES: "100" } }).action).toBe("allow");
    expect(evaluate(writeCall(d, "b.ts", lines(3)), { env: { DIFFCAP_MAX_LINES: "100" }, overrides: { maxLines: 1 } }).action).toBe("deny");
    const p = repo({ "package.json": JSON.stringify({ name: "x", diffcap: { maxFiles: 0 } }) });
    expect(evaluate(writeCall(p, "b.ts", "x"), { env }).action).toBe("ask");
    const bad = repo({ ".diffcap.json": "{nope" });
    expect(() => evaluate(writeCall(bad, "b.ts", "x"), { env })).toThrow(/diffcap\.json/);
  });
  it("after a confirmed overrun, asks again only after another step; resets on commit", () => {
    const d = repo({ "a.ts": "a\n" });
    const o = { env, overrides: { maxLines: 10, step: 10 } };
    const first = evaluate(writeCall(d, "b.ts", lines(12)), o);
    expect(first.action).toBe("ask");
    expect(existsSync(join(d, ".git", "diffcap.json"))).toBe(true);
    write(d, { "b.ts": lines(12) }); // the user approved; the edit happened
    expect(evaluate(writeCall(d, "c.ts", lines(5)), o).action).toBe("allow"); // 17 < 12 + 10
    write(d, { "c.ts": lines(5) });
    expect(evaluate(writeCall(d, "d.ts", lines(6)), o).action).toBe("ask"); // 23 > 22
    gitIn(d, "add", "-A");
    gitIn(d, "commit", "-qm", "checkpoint");
    expect(evaluate(writeCall(d, "e.ts", lines(9)), o).action).toBe("allow");
    expect(evaluate(writeCall(d, "e.ts", lines(11)), o).action).toBe("ask");
  });
  it("a declined ask does not raise the cap", () => {
    const d = repo({ "a.ts": "a\n" });
    const o = { env, overrides: { maxLines: 10 } };
    expect(evaluate(writeCall(d, "b.ts", lines(30)), o).action).toBe("ask");
    // user said no: tree unchanged, so the next big edit asks again
    expect(evaluate(writeCall(d, "b.ts", lines(30)), o).action).toBe("ask");
    rmSync(join(d, ".git", "diffcap.json"));
  });
  it("regression: a declined ask near the cap is not mistaken for approval when the same call is resent", () => {
    // tree already at 19 changed lines, which is more than 90% of the 21 we will ask about; cap 20
    const d = repo({ "a.ts": "a\n" });
    write(d, { "b.ts": lines(19) });
    const o = { env, overrides: { maxLines: 20 } };
    const call = edit(d, join(d, "b.ts"), "line 0\n", "x\ny\nline 0\n"); // same file, +2 lines: projected 21
    expect(evaluate(call, o).action).toBe("ask");
    // user said No: nothing changed; the agent resends the identical call
    expect(evaluate(call, o).action).toBe("ask");
    expect(evaluate(call, o).action).toBe("ask");
    // now the user says Yes and the edit lands: the cap ratchets up
    write(d, { "b.ts": "x\ny\n" + lines(19) });
    expect(evaluate(writeCall(d, "d.ts", lines(2)), o).action).toBe("allow"); // 23 <= 21 + step 10
  });
  it("regression: a declined files-cap ask asks again; an old-format state file is ignored", () => {
    const d = repo({ "a.ts": "a\n" });
    write(d, { "b.ts": "b\n" });
    const o = { env, overrides: { maxFiles: 1 } };
    const call = writeCall(d, "c.ts", "c\n");
    expect(evaluate(call, o).action).toBe("ask");
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { ".git/diffcap.json": JSON.stringify({ head: gitIn(d, "rev-parse", "HEAD").trim(), lines: 1, files: 1 }) });
    expect(evaluate(call, o).action).toBe("ask");
  });
});

describe("approval fingerprint (second audit)", () => {
  // cap 20; tree starts at 15 changed lines in b.ts; the asked edit adds 8 lines to a.ts
  const setup = (step = 10) => {
    const d = repo({ "a.ts": lines(10), "other.ts": lines(5) });
    write(d, { "b.ts": lines(15, "b") });
    const o = { env, overrides: { maxLines: 20, step } };
    const call = edit(d, "a.ts", "line 3", "LINE 3\n" + lines(7, "added").trimEnd());
    expect(evaluate(call, o).action).toBe("ask");
    return { d, o, call };
  };
  const real = (d: string) => write(d, { "a.ts": lines(10).replace("line 3", "LINE 3\n" + lines(7, "added").trimEnd()) });
  // a 6-line new file: over the base cap from 15 changed lines, but within an approved step (24 + 10)
  const probe = (d: string) => writeCall(d, "probe.ts", lines(6, "p"));

  it("regression: +1 line in another file is not approval; the retry asks again", () => {
    const { d, o, call } = setup();
    write(d, { "other.ts": lines(5) + "one more\n" });
    expect(evaluate(call, o).action).toBe("ask");
    expect(evaluate(probe(d), o).action).toBe("ask");
  });
  it("regression: +15 lines elsewhere is not approval", () => {
    const { d, o, call } = setup(30); // with a big step, a mistaken "yes" would let the retry through (39 <= 24 + 30)
    write(d, { "b.ts": lines(30, "b") });
    expect(evaluate(call, o).action).toBe("ask");
  });
  it("regression: a different new file is not approval", () => {
    const { d, o, call } = setup();
    write(d, { "sneaky.ts": lines(8, "s") });
    expect(evaluate(call, o).action).toBe("ask");
  });
  it("regression: even the right file with different content is not approval", () => {
    const { d, o, call } = setup();
    write(d, { "a.ts": lines(10) + lines(8, "unrelated") });
    expect(evaluate(call, o).action).toBe("ask");
  });
  it("a genuinely applied edit is approval: the cap ratchets and stays raised until a commit", () => {
    const { d, o } = setup();
    real(d);
    expect(evaluate(probe(d), o).action).toBe("allow"); // 15 + 9 + 6 = 30 <= 24 + 10
    write(d, { "a.ts": lines(10) }); // later edits to the same file do not revoke the approval
    expect(readState(d)?.granted).toEqual({ lines: 34, files: 7 });
    gitIn(d, "add", "-A");
    gitIn(d, "commit", "-qm", "checkpoint");
    expect(readState(d)).toBeDefined();
    expect(evaluate(writeCall(d, "z.ts", lines(25)), o).action).toBe("ask"); // reset by the commit
  });
  it("regression: a pre-existing new_string plus an unrelated change is not approval", () => {
    // new_string "import x;" already appears in the file, so "file contains new_string" is trivially true
    const d = repo({ "a.ts": "import x;\n" + lines(5) });
    write(d, { "b.ts": lines(20, "b") });
    const o = { env, overrides: { maxLines: 20 } };
    const call = edit(d, "a.ts", "line 2", "import x;");
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "b.ts": lines(25, "b") }); // unrelated
    expect(evaluate(call, o).action).toBe("ask");
  });
  it("regression: old_string removed by an unrelated rewrite (new_string count unchanged) is not approval", () => {
    const d = repo({ "a.ts": "import x;\n" + lines(5) });
    write(d, { "b.ts": lines(20, "b") });
    const o = { env, overrides: { maxLines: 20 } };
    const call = edit(d, "a.ts", "line 2", "import x;");
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "a.ts": ("import x;\n" + lines(5)).replace("line 2", "something else") });
    expect(evaluate(call, o).action).toBe("ask");
  });
  it("a real application with a pre-existing new_string is approval (new count up AND old count down)", () => {
    const d = repo({ "a.ts": "import x;\n" + lines(5) });
    write(d, { "b.ts": lines(20, "b") });
    const o = { env, overrides: { maxLines: 20, step: 10 } };
    expect(evaluate(edit(d, "a.ts", "line 2", "import x;"), o).action).toBe("ask");
    write(d, { "a.ts": ("import x;\n" + lines(5)).replace("line 2", "import x;") });
    expect(evaluate(writeCall(d, "probe.ts", "p\n"), o).action).toBe("allow");
  });
  it("recognizes approved edits in files with CRLF line endings", () => {
    const crlf = (s: string) => s.replace(/\n/g, "\r\n");
    const d = repo({ "a.ts": crlf(lines(10)), "w.ts": crlf(lines(3)) });
    write(d, { "b.ts": lines(20, "b") });
    const o = { env, overrides: { maxLines: 20, step: 10 } };
    const next = () => writeCall(d, "p.ts", "p\n");
    expect(evaluate(edit(d, "a.ts", "line 3\nline 4", "x\ny"), o).action).toBe("ask");
    write(d, { "a.ts": crlf(lines(10).replace("line 3\nline 4", "x\ny")) });
    expect(evaluate(next(), o).action).toBe("allow");

    gitIn(d, "add", "-A");
    gitIn(d, "commit", "-qm", "checkpoint");
    write(d, { "c.ts": lines(20, "c") });
    expect(evaluate(writeCall(d, "w.ts", lines(5)), o).action).toBe("ask");
    write(d, { "w.ts": crlf(lines(5)) });
    expect(evaluate(next(), o).action).toBe("allow");

    write(d, { "r.ts": crlf("a\nb\n".repeat(4)) });
    const all = { tool_name: "Edit", cwd: d, tool_input: { file_path: "r.ts", old_string: "a\nb", new_string: "c\nd", replace_all: true } };
    expect(evaluate(all, { env, overrides: { maxLines: 1000 }, state: false }).pending).toMatchObject({ added: 8, deleted: 8 });
  });
  it("Write approval needs the exact requested content", () => {
    const d = repo({ "a.ts": "a\n" });
    const o = { env, overrides: { maxLines: 10, step: 10 } };
    const call = writeCall(d, "b.ts", lines(12));
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "b.ts": lines(12, "different") });
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "b.ts": lines(12) });
    expect(evaluate(writeCall(d, "c.ts", "c\n"), o).action).toBe("allow");
  });
  it("MultiEdit needs every edit applied", () => {
    const d = repo({ "a.ts": lines(10) });
    write(d, { "b.ts": lines(20, "b") });
    const o = { env, overrides: { maxLines: 20 } };
    const call = { tool_name: "MultiEdit", cwd: d, tool_input: { file_path: "a.ts", edits: [{ old_string: "line 1\n", new_string: "one\nuno\n" }, { old_string: "line 5\n", new_string: "five\ncinco\n" }] } };
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "a.ts": lines(10).replace("line 1\n", "one\nuno\n") }); // only the first edit
    const fp = readState(d)?.pending?.fp;
    expect(fp && applied(fp)).toBe(false);
    write(d, { "a.ts": lines(10).replace("line 1\n", "one\nuno\n").replace("line 5\n", "five\ncinco\n") });
    expect(evaluate(writeCall(d, "p.ts", "p\n"), o).action).toBe("allow");
  });
  it("NotebookEdit approval needs the new cell source in the notebook", () => {
    const nb = (cells: string[]) => JSON.stringify({ cells: cells.map((c) => ({ cell_type: "code", source: c.split(/(?<=\n)/) })), nbformat: 4, nbformat_minor: 5, metadata: {} });
    const d = repo({ "n.ipynb": nb(["print(1)\n"]) });
    write(d, { "b.ts": lines(20, "b") });
    const o = { env, overrides: { maxLines: 20 } };
    const call = { tool_name: "NotebookEdit", cwd: d, tool_input: { notebook_path: "n.ipynb", new_source: "a = 1\nb = 2\nprint(a + b)", edit_mode: "insert" } };
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "n.ipynb": nb(["print(1)\n", "x = 0\n"]) });
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "n.ipynb": nb(["print(1)\n", "a = 1\nb = 2\nprint(a + b)\n"]) });
    expect(evaluate(writeCall(d, "p.ts", "p\n"), o).action).toBe("allow");
  });
});

describe("regression: insert-only edits where new_string contains old_string", () => {
  const cases = [
    { name: "single line: foo() -> foo(); bar()", file: "foo()\n" + lines(5), oldS: "foo()", newS: "foo(); bar()" },
    { name: "multi-line: one line -> that line plus new lines", file: lines(6), oldS: "line 2\n", newS: "line 2\nadded a\nadded b\nadded c\n" },
  ];
  const setup = (c: (typeof cases)[number]) => {
    const d = repo({ "a.ts": c.file });
    write(d, { "b.ts": lines(20, "b") });
    const o = { env, overrides: { maxLines: 20, step: 10 } };
    const call = edit(d, "a.ts", c.oldS, c.newS);
    expect(evaluate(call, o).action).toBe("ask");
    return { d, o, call };
  };
  for (const c of cases) {
    it(`${c.name}: after a real application the retry is approved (no re-ask)`, () => {
      const { d, o, call } = setup(c);
      write(d, { "a.ts": c.file.replace(c.oldS, c.newS) });
      expect(evaluate(call, o).action).toBe("allow");
      expect(readState(d)?.granted).toBeDefined();
    });
    it(`${c.name}: an unrelated change still re-asks`, () => {
      const { d, o, call } = setup(c);
      write(d, { "b.ts": lines(24, "b") });
      expect(evaluate(call, o).action).toBe("ask");
      write(d, { "a.ts": c.file + "unrelated()\n" }); // same file, but not the requested insertion
      expect(evaluate(call, o).action).toBe("ask");
      expect(readState(d)?.granted).toBeUndefined();
    });
  }
});

describe("documented fail-safe cases (extra ask, never a pass)", () => {
  const o = { env, overrides: { maxLines: 20, step: 10 } };
  it("a formatter rewriting the file after an approved edit makes diffcap ask again", () => {
    const d = repo({ "a.ts": "const a=1\n" + lines(5) });
    write(d, { "b.ts": lines(20, "b") });
    const call = edit(d, "a.ts", "const a=1", "const a={b:1}");
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "a.ts": "const a = { b: 1 };\n" + lines(5) }); // edit applied, then formatted
    expect(evaluate(call, o).action).toBe("ask");
    expect(readState(d)?.granted).toBeUndefined();
  });
  it("an insert that repeats the text right next to it is not recognised, so diffcap asks again", () => {
    const d = repo({ "a.ts": "init();\nfoo();\nend();\n" });
    write(d, { "b.ts": lines(20, "b") });
    const call = edit(d, "a.ts", "init();\n", "init();\nfoo();\n");
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "a.ts": "init();\nfoo();\nfoo();\nend();\n" }); // really applied
    expect(evaluate(call, o).action).toBe("ask");
    expect(readState(d)?.granted).toBeUndefined();
  });
  it("...while duplicating text that sits elsewhere is recognised", () => {
    const d = repo({ "a.ts": "init();\nx();\nfoo();\n" });
    write(d, { "b.ts": lines(20, "b") });
    const call = edit(d, "a.ts", "init();\n", "init();\nfoo();\n");
    expect(evaluate(call, o).action).toBe("ask");
    write(d, { "a.ts": "init();\nfoo();\nx();\nfoo();\n" });
    expect(evaluate(call, o).action).toBe("allow");
  });
});

describe("fingerprint unit", () => {
  it("directions follow what a single replacement does to each count", () => {
    expect(directions("a", "b")).toEqual({ newDir: 1, oldDir: -1 });
    expect(directions("foo", "foo bar")).toEqual({ newDir: 1, oldDir: 0 }); // old survives inside new
    expect(directions("foo bar", "foo")).toEqual({ newDir: 0, oldDir: -1 }); // new was inside old
    expect(directions("x", "")).toEqual({ newDir: 0, oldDir: -1 });
    expect(directions("same", "same")).toEqual({ newDir: 0, oldDir: 0 });
  });
  it("a no-op Write or Edit is never approval", () => {
    const d = repo({ "a.ts": "a\n" });
    const f = join(d, "a.ts");
    const w = fingerprint("Write", { content: "a\n" }, f);
    expect(w && applied(w)).toBe(false);
    const e = fingerprint("Edit", { old_string: "a", new_string: "a" }, f);
    expect(e && applied(e)).toBe(false);
    const gone = fingerprint("Write", { content: "b\n" }, join(d, "missing.ts"));
    expect(gone && applied(gone)).toBe(false);
  });
});
