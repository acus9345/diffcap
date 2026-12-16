#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ConfigError, envConfig, loadFileConfig, resolveConfig, type Config, type Mode } from "./config.js";
import { evaluate, hookOutput, lineCount, measure, type HookInput } from "./core.js";
import { GitError, repoRoot } from "./git.js";

const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const HELP = `diffcap ${VERSION}: cap how much an AI agent changes before a human looks

Usage:
  diffcap [status]          show the work tree's change size vs the caps (exit 1 when over: CI / git hooks)
  diffcap hook              Claude Code PreToolUse hook: reads the tool call on stdin, asks/blocks past the cap
  diffcap init [--write]    print (or merge into .claude/settings.json) the hook config

Options:
  -l, --max-lines <n>   changed lines allowed (added + deleted; default 400)
  -f, --max-files <n>   changed files allowed (default 15)
  -m, --mode <m>        ask (user confirms) | deny (agent must stop and split) | warn (just tell the agent)
  -b, --base <ref>      compare against this ref instead of HEAD, e.g. origin/main
  -x, --exclude <glob>  never count matching paths (repeatable; lockfiles and build output are excluded by default)
      --added-only      count added lines only
      --no-untracked    ignore new files git does not track yet
  -C <dir>              run as if started in <dir>
      --local           init: write .claude/settings.local.json instead
      --json            machine-readable output (status)
  -h, --help / -v, --version

Config: .diffcap.json or "diffcap" in package.json at the repo root; env DIFFCAP_MAX_LINES,
DIFFCAP_MAX_FILES, DIFFCAP_MODE, DIFFCAP_BASE, DIFFCAP_DISABLE=1. Flags win over env over files.`;

class UsageError extends Error {}

interface Opts {
  cmd: "status" | "hook" | "init" | "help" | "version";
  dir: string;
  json: boolean;
  write: boolean;
  local: boolean;
  overrides: Partial<Config>;
  flags: string[];
}

function parseArgs(argv: string[]): Opts {
  const o: Opts = { cmd: "status", dir: process.cwd(), json: false, write: false, local: false, overrides: {}, flags: [] };
  const exclude: string[] = [];
  let cmdSet = false;
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i]!;
    let inline: string | undefined;
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 0) {
      inline = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    const val = () => {
      const v = inline ?? argv[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      return v;
    };
    const int = (what: string) => {
      const v = val();
      if (!/^\d+$/.test(v)) throw new UsageError(`${what} must be a non-negative integer`);
      o.flags.push(a, v);
      return Number(v);
    };
    switch (a) {
      case "-h": case "--help": o.cmd = "help"; break;
      case "-v": case "--version": o.cmd = "version"; break;
      case "-l": case "--max-lines": o.overrides.maxLines = int("--max-lines"); break;
      case "-f": case "--max-files": o.overrides.maxFiles = int("--max-files"); break;
      case "-m": case "--mode": {
        const v = val();
        if (v !== "ask" && v !== "deny" && v !== "warn") throw new UsageError(`--mode must be ask, deny or warn`);
        o.overrides.mode = v as Mode;
        o.flags.push(a, v);
        break;
      }
      case "-b": case "--base": {
        const v = val();
        if (v.startsWith("-")) throw new UsageError("--base must be a git ref");
        o.overrides.base = v;
        o.flags.push(a, v);
        break;
      }
      case "-x": case "--exclude": {
        const v = val();
        exclude.push(v);
        o.flags.push(a, v);
        break;
      }
      case "--added-only": o.overrides.countDeletions = false; o.flags.push(a); break;
      case "--no-untracked": o.overrides.untracked = false; o.flags.push(a); break;
      case "-C": o.dir = resolve(val()); break;
      case "--json": o.json = true; break;
      case "--write": o.write = true; break;
      case "--local": o.local = true; break;
      default:
        if (a.startsWith("-")) throw new UsageError(`unknown option ${a}`);
        if (cmdSet || !["status", "hook", "init"].includes(a)) throw new UsageError(`unknown command "${a}" (try: status, hook, init)`);
        if (o.cmd === "status") o.cmd = a as Opts["cmd"];
        cmdSet = true;
    }
  }
  if (exclude.length) o.overrides.exclude = exclude;
  return o;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function cmdHook(o: Opts): Promise<number> {
  const raw = await readStdin();
  let input: HookInput;
  try {
    input = JSON.parse(raw) as HookInput;
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("not an object");
  } catch {
    process.stderr.write("diffcap: hook expects the Claude Code PreToolUse JSON on stdin; allowing.\n");
    return 0; // fail open: never wedge the agent on our own bug
  }
  if (!input.cwd) input.cwd = o.dir;
  try {
    const v = evaluate(input, { overrides: o.overrides });
    const out = hookOutput(v);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  } catch (e) {
    if (e instanceof ConfigError) {
      // a broken config should be loud, but never block work (exit 2 would block the edit)
      process.stderr.write(`diffcap: ${e.message}; allowing.\n`);
      return 0;
    }
    process.stderr.write(`diffcap: ${(e as Error).message}; allowing.\n`);
    return 0;
  }
  return 0;
}

/** In Claude Code exit 2 from a PreToolUse hook blocks the tool call, so hook mode must fail open. */
const isHookMode = (argv: string[]) => argv.includes("hook");

function cmdStatus(o: Opts): number {
  const root = repoRoot(o.dir);
  if (!root) throw new UsageError(`not inside a git work tree: ${o.dir}`);
  const c = resolveConfig(loadFileConfig(root).config, envConfig(), o.overrides);
  const m = measure(root, c);
  const over = m.lines > c.maxLines || m.files > c.maxFiles;
  if (o.json) {
    console.log(JSON.stringify({ root, base: c.base, lines: m.lines, files: m.files, maxLines: c.maxLines, maxFiles: c.maxFiles, over, changes: m.changes, excluded: m.excluded }, null, 2));
    return over ? 1 : 0;
  }
  const mark = (n: number, cap: number) => `${n}/${cap}${n > cap ? " ✗" : ""}`;
  console.log(`diffcap: ${mark(m.lines, c.maxLines)} lines, ${mark(m.files, c.maxFiles)} files changed ${c.base === "HEAD" ? "since HEAD" : `vs ${c.base}`}${over ? "  over the cap" : ""}`);
  const top = [...m.changes].sort((a, b) => lineCount(b, c) - lineCount(a, c)).slice(0, 10);
  for (const ch of top) console.log(`  ${(ch.binary ? "bin" : `+${ch.added} -${ch.deleted}`).padStart(12)}  ${ch.path}${ch.untracked ? " (new)" : ""}`);
  if (m.changes.length > top.length) console.log(`  ... ${m.changes.length - top.length} more`);
  if (m.excluded.length) console.log(`  (not counted: ${m.excluded.slice(0, 5).join(", ")}${m.excluded.length > 5 ? `, +${m.excluded.length - 5} more` : ""})`);
  return over ? 1 : 0;
}

export const MATCHER = "Edit|MultiEdit|Write|NotebookEdit";

function cmdInit(o: Opts): number {
  const command = ["diffcap", "hook", ...o.flags.map((f) => (/^[\w./:@=-]+$/.test(f) ? f : `'${f.replace(/'/g, `'\\''`)}'`))].join(" ");
  const group = { matcher: MATCHER, hooks: [{ type: "command", command, timeout: 30 }] };
  if (!o.write) {
    console.log(JSON.stringify({ hooks: { PreToolUse: [group] } }, null, 2));
    console.error("\nAdd this to .claude/settings.json (or run `diffcap init --write`). Install diffcap globally (npm i -g diffcap) so the hook does not pay npx startup on every edit.");
    return 0;
  }
  const root = repoRoot(o.dir) ?? o.dir;
  const dir = join(root, ".claude");
  const file = join(dir, o.local ? "settings.local.json" : "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(file)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8"));
    } catch (e) {
      throw new UsageError(`${file} is not valid JSON (${(e as Error).message}); not touching it`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new UsageError(`${file} must contain a JSON object; not touching it`);
    }
    settings = parsed as Record<string, unknown>;
  }
  if (settings.hooks !== undefined && (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks))) {
    throw new UsageError(`${file} has a non-object "hooks" field; not touching it`);
  }
  const hooks = (settings.hooks ??= {}) as Record<string, unknown>;
  if (hooks.PreToolUse !== undefined && !Array.isArray(hooks.PreToolUse)) {
    throw new UsageError(`${file} has a non-array "hooks.PreToolUse" field; not touching it`);
  }
  const pre = (hooks.PreToolUse ??= []) as { hooks?: { command?: string }[] }[];
  const existing = pre.find((g) => g.hooks?.some((h) => /(^|\s|\/)diffcap(\.js)?\s+hook\b/.test(h.command ?? "")));
  if (existing) {
    console.log(`diffcap: already configured in ${file}`);
    return 0;
  }
  pre.push(group);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
  console.log(`diffcap: added a PreToolUse hook (${MATCHER}) to ${file}`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  try {
    const o = parseArgs(argv);
    switch (o.cmd) {
      case "help": console.log(HELP); return 0;
      case "version": console.log(VERSION); return 0;
      case "hook": return await cmdHook(o);
      case "init": return cmdInit(o);
      default: return cmdStatus(o);
    }
  } catch (e) {
    if (isHookMode(argv)) {
      console.error(`diffcap: ${(e as Error).message}; allowing (hook mode fails open).`);
      return 0;
    }
    if (e instanceof UsageError || e instanceof ConfigError || e instanceof GitError) {
      console.error(`diffcap: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

const argv = process.argv.slice(2);
main(argv).then(
  (c) => { process.exitCode = c; },
  (e: unknown) => { console.error(`diffcap: ${(e as Error).message}`); process.exitCode = isHookMode(argv) ? 0 : 2; },
);
