import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { lines, repo, write } from "./helpers.js";

const root = join(__dirname, "..");
const cli = join(root, "dist", "cli.js");
const run = (args: string[], cwd: string, input?: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8", input: input ?? "", env: { ...process.env, ...env } });

beforeAll(() => {
  execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], { cwd: root, stdio: "inherit" });
});

describe("diffcap status", () => {
  it("reports size and exits 1 over the cap", () => {
    const d = repo({ "a.ts": "a\n" });
    write(d, { "a.ts": lines(5), "yarn.lock": lines(100) });
    const ok = run([], d);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/^diffcap: 6\/400 lines, 1\/15 files changed since HEAD/);
    expect(ok.stdout).toMatch(/\+5 -1\s+a\.ts/);
    expect(ok.stdout).toMatch(/not counted: yarn\.lock/);
    const over = run(["status", "-l", "3"], d);
    expect(over.status).toBe(1);
    expect(over.stdout).toMatch(/6\/3 ✗ lines.*over the cap/);
    const j = JSON.parse(run(["--json", "--max-files=0"], d).stdout) as { lines: number; files: number; over: boolean };
    expect(j).toMatchObject({ lines: 6, files: 1, over: true });
  });
  it("errors outside a repo", () => {
    const r = run([], mkdtempSync(join(tmpdir(), "nogit-")));
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not inside a git work tree/);
  });
});

describe("diffcap hook", () => {
  const payload = (cwd: string, file: string, content: string) => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", cwd, tool_input: { file_path: file, content } });
  it("prints a PreToolUse decision when over the cap, nothing otherwise", () => {
    const d = repo({ "a.ts": "a\n" });
    const small = run(["hook", "-l", "10"], d, payload(d, join(d, "b.ts"), lines(3)));
    expect(small.status).toBe(0);
    expect(small.stdout).toBe("");
    const big = run(["hook", "-l", "10", "--mode", "deny"], d, payload(d, join(d, "b.ts"), lines(30)));
    expect(big.status).toBe(0);
    const out = JSON.parse(big.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } };
    expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/30 changed lines \(cap 10\)/);
  });
  it("fails open on garbage stdin, non-repos and DIFFCAP_DISABLE", () => {
    const d = repo({ "a.ts": "a\n" });
    const g = run(["hook"], d, "not json");
    expect(g.status).toBe(0);
    expect(g.stderr).toMatch(/allowing/);
    const n = mkdtempSync(join(tmpdir(), "nogit-"));
    expect(run(["hook", "-l", "0"], n, payload(n, join(n, "x.ts"), "x")).stdout).toBe("");
    expect(run(["hook", "-l", "0"], d, payload(d, "x.ts", "x"), { DIFFCAP_DISABLE: "1" }).stdout).toBe("");
  });
  it("uses the hook's cwd when the process cwd differs, and resolves relative paths", () => {
    const d = repo({ "a.ts": "a\n" });
    const r = run(["hook", "-l", "1"], tmpdir(), payload(join(d), "sub/new.ts", lines(5)));
    expect(JSON.parse(r.stdout)).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
  });
  it("a broken config is reported on stderr but fails open (exit 0)", () => {
    const d = repo({ ".diffcap.json": JSON.stringify({ maxLine: 5 }) });
    const r = run(["hook"], d, payload(d, "x.ts", "x"));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/unknown option "maxLine".*allowing/);
  });
  it.each([[["hook", "--mode", "bogus"]], [["hook", "-l", "lots"]], [["hook", "--wat"]], [["hook", "init"]], [["hook", "-b", "--evil"]], [["--mode", "bogus", "hook"]]])(
    "regression: usage error %j in hook mode fails open: exit 0, no decision, warning on stderr",
    (args) => {
      const d = repo();
      const r = run(args, d, payload(d, "x.ts", lines(500)));
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toMatch(/^diffcap: .*allowing/);
    },
  );
  it("regression: a bad DIFFCAP_MODE env in hook mode fails open", () => {
    const d = repo();
    const r = run(["hook"], d, payload(d, "x.ts", lines(500)), { DIFFCAP_MODE: "bogus" });
    expect(r.status).toBe(0);
    expect(r.stderr).toMatch(/allowing/);
  });
});

describe("diffcap init", () => {
  it("prints the snippet with flags carried over", () => {
    const d = repo();
    const r = run(["init", "-l", "200", "--mode", "deny", "-x", "docs/**"], d);
    const j = JSON.parse(r.stdout) as { hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] } };
    expect(j.hooks.PreToolUse[0]!.matcher).toBe("Edit|MultiEdit|Write|NotebookEdit");
    expect(j.hooks.PreToolUse[0]!.hooks[0]!.command).toBe("diffcap hook -l 200 --mode deny -x 'docs/**'");
  });
  it("merges into existing settings once", () => {
    const d = repo();
    mkdirSync(join(d, ".claude"));
    writeFileSync(join(d, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls)"] }, hooks: { Stop: [] } }));
    expect(run(["init", "--write"], d).stdout).toMatch(/added a PreToolUse hook/);
    expect(run(["init", "--write"], d).stdout).toMatch(/already configured/);
    const s = JSON.parse(readFileSync(join(d, ".claude", "settings.json"), "utf8")) as { permissions: unknown; hooks: { PreToolUse: unknown[]; Stop: unknown[] } };
    expect(s.permissions).toEqual({ allow: ["Bash(ls)"] });
    expect(s.hooks.PreToolUse).toHaveLength(1);
    run(["init", "--write", "--local"], d);
    expect(readFileSync(join(d, ".claude", "settings.local.json"), "utf8")).toMatch(/diffcap hook/);
  });
  it("refuses to touch invalid JSON", () => {
    const d = repo();
    mkdirSync(join(d, ".claude"));
    writeFileSync(join(d, ".claude", "settings.json"), "{ // comment\n}");
    const r = run(["init", "--write"], d);
    expect(r.status).toBe(2);
    expect(readFileSync(join(d, ".claude", "settings.json"), "utf8")).toBe("{ // comment\n}");
  });
  it.each(["null", "[]", JSON.stringify({ hooks: [] }), JSON.stringify({ hooks: { PreToolUse: {} } })])(
    "refuses to touch malformed settings shape %s",
    (raw) => {
      const d = repo();
      mkdirSync(join(d, ".claude"));
      writeFileSync(join(d, ".claude", "settings.json"), raw);
      const r = run(["init", "--write"], d);
      expect(r.status).toBe(2);
      expect(r.stderr).toMatch(/not touching it/);
      expect(readFileSync(join(d, ".claude", "settings.json"), "utf8")).toBe(raw);
    },
  );
});

describe("usage", () => {
  it.each([[["-l", "lots"]], [["--mode", "block"]], [["--wat"]], [["frob"]], [["-b", "--evil"]]])("%j exits 2", (args) => {
    const r = run(args, repo());
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^diffcap: /);
  });
  it("help / version", () => {
    expect(run(["-h"], root).stdout).toMatch(/diffcap hook/);
    expect(run(["--version"], root).stdout.trim()).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
