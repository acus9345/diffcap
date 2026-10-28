import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_EXCLUDES, envConfig, loadFileConfig, resolveConfig, type Config } from "./config.js";
import { gitDir, headSha, repoRoot, workingChanges, type FileChange } from "./git.js";
import { globToRegExp, isAbsoluteAny, matchesAny, normalize, relativeTo } from "./paths.js";
import { pendingChange, type PendingChange } from "./pending.js";

export interface Size {
  lines: number;
  files: number;
}

export interface Measurement extends Size {
  root: string;
  base: string;
  changes: FileChange[];
  /** Changed paths that were not counted (lockfiles, build output, your exclude globs). */
  excluded: string[];
}

export function excludeMatchers(c: Config): RegExp[] {
  return [...(c.defaultExcludes ? DEFAULT_EXCLUDES : []), ...c.exclude].map(globToRegExp);
}

export function lineCount(ch: { added: number; deleted: number }, c: Config): number {
  return ch.added + (c.countDeletions ? ch.deleted : 0);
}

/** Size of the current work tree change. */
export function measure(root: string, c: Config): Measurement {
  const globs = excludeMatchers(c);
  const all = workingChanges(root, { base: c.base, untracked: c.untracked });
  const changes: FileChange[] = [];
  const excluded: string[] = [];
  for (const ch of all) {
    if (matchesAny(ch.path, globs)) excluded.push(ch.path);
    else changes.push(ch);
  }
  const lines = changes.reduce((a, ch) => a + lineCount(ch, c), 0);
  return { root, base: c.base, changes, excluded, lines, files: changes.length };
}

export type Action = "allow" | "ask" | "deny" | "warn";

export interface Verdict {
  action: Action;
  reason?: string;
  current?: Size;
  projected?: Size;
  limits?: Size;
  pending?: PendingChange & { path: string };
  /** Why diffcap did not look (not a git repo, unsupported tool, file outside repo, excluded, disabled...). */
  skipped?: string;
}

export interface HookInput {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  cwd?: string;
  hook_event_name?: string;
}

export interface EvaluateOptions {
  /** Highest-precedence overrides (CLI flags). */
  overrides?: Partial<Config>;
  env?: NodeJS.ProcessEnv;
  /** Remember confirmed overruns in .git/diffcap.json (ask mode). Default true. */
  state?: boolean;
}

export const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

interface State {
  head: string;
  /** Projected size we asked about. */
  lines: number;
  files: number;
  /** Work-tree size at the moment we asked. */
  beforeLines: number;
  beforeFiles: number;
}

function statePath(root: string): string {
  return join(gitDir(root), "diffcap.json");
}

export function readState(root: string): State | undefined {
  try {
    const p = statePath(root);
    if (!existsSync(p)) return undefined;
    const s = JSON.parse(readFileSync(p, "utf8")) as Partial<State>;
    const num = (x: unknown) => typeof x === "number" && Number.isFinite(x);
    return typeof s.head === "string" && num(s.lines) && num(s.files) && num(s.beforeLines) && num(s.beforeFiles) ? (s as State) : undefined;
  } catch {
    return undefined;
  }
}

function writeState(root: string, s: State): void {
  try {
    writeFileSync(statePath(root), JSON.stringify(s) + "\n");
  } catch {
    // read-only git dir: just ask every time
  }
}

/** Did the edit we asked about land? (tree grew by at least half of the asked-about lines, or gained the asked-about files) */
export function askLanded(st: State, current: Size): boolean {
  const askedLines = st.lines - st.beforeLines;
  const grewLines = current.lines - st.beforeLines;
  if (askedLines > 0 && grewLines > 0 && grewLines >= Math.ceil(askedLines / 2)) return true;
  return st.files > st.beforeFiles && current.files >= st.files;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Decide what to do about one PreToolUse call. Never throws for git problems: fails open with `skipped`. */
export function evaluate(input: HookInput, o: EvaluateOptions = {}): Verdict {
  const env = o.env ?? process.env;
  if (env.DIFFCAP_DISABLE === "1" || env.DIFFCAP_DISABLE === "true") return { action: "allow", skipped: "DIFFCAP_DISABLE is set" };
  const tool = input.tool_name ?? "";
  if (!EDIT_TOOLS.has(tool)) return { action: "allow", skipped: `${tool || "unknown tool"} does not edit files` };
  const cwd = input.cwd ?? process.cwd();
  const root = repoRoot(cwd);
  if (!root) return { action: "allow", skipped: "not inside a git work tree" };
  const c = resolveConfig(loadFileConfig(root).config, envConfig(env), o.overrides ?? {});
  const ti = input.tool_input ?? {};
  const abs = (p: string) => (isAbsoluteAny(p) ? p : join(cwd, p));
  const pend = pendingChange(tool, ti, abs);
  if (!pend) return { action: "allow", skipped: "no file path in tool input" };
  const rel = relativeTo(root, pend.file, cwd);
  if (rel === undefined) return { action: "allow", skipped: `${pend.file} is outside the repository` };
  if (matchesAny(rel, excludeMatchers(c))) return { action: "allow", skipped: `${rel} is excluded` };

  const m = measure(root, c);
  const win = /^[a-z]:\//.test(root);
  const same = (a: string) => (win ? a.toLowerCase() === rel.toLowerCase() : a === rel);
  const already = m.changes.some((ch) => same(normalize(ch.path)));
  const current: Size = { lines: m.lines, files: m.files };
  const projected: Size = { lines: m.lines + lineCount(pend, c), files: m.files + (already ? 0 : 1) };
  let limits: Size = { lines: c.maxLines, files: c.maxFiles };
  const base = { current, projected, pending: { ...pend, path: rel } };

  const head = headSha(root) ?? "unborn";
  const useState = o.state !== false && c.mode === "ask";
  if (useState) {
    const st = readState(root);
    // Only an edit that actually landed counts as a "yes": the tree must have grown from its size at ask
    // time by a real share of what we asked about. A "no" leaves the tree as it was, so the same call asks again.
    if (st && st.head === head && askLanded(st, current)) {
      const step = c.step ?? Math.max(1, Math.round(c.maxLines / 2));
      limits = { lines: Math.max(limits.lines, st.lines + step), files: Math.max(limits.files, st.files + Math.max(1, Math.round(c.maxFiles / 3))) };
    }
  }
  const overLines = projected.lines > limits.lines && lineCount(pend, c) > 0;
  const overFiles = projected.files > limits.files && !already;
  if (!overLines && !overFiles) return { action: "allow", ...base, limits };

  const what = [overLines ? `${plural(projected.lines, "changed line")} (cap ${limits.lines})` : "", overFiles ? `${plural(projected.files, "changed file")} (cap ${limits.files})` : ""].filter(Boolean).join(" and ");
  const vs = c.base === "HEAD" ? "since the last commit" : `vs ${c.base}`;
  let reason: string;
  if (c.mode === "deny") {
    reason = `diffcap: this edit to ${rel} would bring the work tree to ${what} ${vs}. Stop here: summarize the change so far so the user can review and commit it, or split the work into smaller steps.`;
  } else if (c.mode === "ask") {
    reason = `diffcap: the work tree would reach ${what} ${vs}. Allow this edit to ${rel} anyway?`;
  } else {
    reason = `diffcap: the work tree is at ${what} ${vs}. Keep the remaining change small and suggest a checkpoint commit to the user.`;
  }
  if (useState) writeState(root, { head, lines: projected.lines, files: projected.files, beforeLines: current.lines, beforeFiles: current.files });
  return { action: c.mode, reason, ...base, limits };
}

/** Claude Code PreToolUse hook JSON for a verdict, or undefined for "say nothing". */
export function hookOutput(v: Verdict): Record<string, unknown> | undefined {
  if (v.action === "allow" || !v.reason) return undefined;
  if (v.action === "warn") return { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: v.reason } };
  return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: v.action, permissionDecisionReason: v.reason } };
}
