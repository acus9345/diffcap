import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluate, hookOutput, measure } from "../src/core.js";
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
