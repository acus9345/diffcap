import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { normalize } from "./paths.js";

export interface FileChange {
  /** Repo-relative path with forward slashes. */
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
  untracked: boolean;
}

export class GitError extends Error {
  override name = "GitError";
}

export function git(args: string[], cwd: string): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  if (r.error) throw new GitError(`git not available: ${r.error.message}`);
  if (r.status !== 0) throw new GitError(r.stderr.trim() || `git ${args.join(" ")} failed`);
  return r.stdout;
}

/** Repo root (forward slashes, as git prints it), or undefined outside a work tree. */
export function repoRoot(cwd: string): string | undefined {
  try {
    return normalize(git(["rev-parse", "--show-toplevel"], cwd).trim());
  } catch {
    return undefined;
  }
}

export function gitDir(cwd: string): string {
  return git(["rev-parse", "--absolute-git-dir"], cwd).trim();
}

export function headSha(cwd: string): string | undefined {
  try {
    return git(["rev-parse", "--verify", "-q", "HEAD"], cwd).trim() || undefined;
  } catch {
    return undefined; // unborn branch
  }
}

/** Parse `git diff --numstat -z --no-renames` output. */
export function parseNumstat(out: string): FileChange[] {
  const res: FileChange[] = [];
  for (const rec of out.split("\0")) {
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(rec);
    if (!m) continue;
    const binary = m[1] === "-" || m[2] === "-";
    res.push({ path: m[3]!, added: binary ? 0 : Number(m[1]), deleted: binary ? 0 : Number(m[2]), binary, untracked: false });
  }
  return res;
}

/** Number of lines a text file contributes when added, or undefined for binary. */
export function countLines(buf: Buffer): number | undefined {
  const head = buf.subarray(0, 8000);
  if (head.includes(0)) return undefined;
  if (buf.length === 0) return 0;
  let n = 0;
  for (const b of buf) if (b === 10) n++;
  return buf[buf.length - 1] === 10 ? n : n + 1;
}

const MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;

export interface DiffOptions {
  /** Compare the work tree (staged + unstaged) against this ref. Default HEAD (or the empty tree on an unborn branch). */
  base?: string;
  untracked?: boolean;
}

/** Where HEAD branched off from `ref`, so commits that landed on `ref` since then don't count. */
function mergeBase(root: string, ref: string): string {
  try {
    return git(["merge-base", ref, "HEAD"], root).trim() || ref;
  } catch {
    return ref; // unrelated histories, a shallow clone, or a tree
  }
}

/** Would `git diff` or the untracked file list ever show this path? */
export function isVisible(root: string, path: string, untracked: boolean): boolean {
  const matches = (args: string[]) => {
    try {
      return git([...args, "--", path], root) !== "";
    } catch {
      return false;
    }
  };
  if (matches(["--literal-pathspecs", "ls-files", "-z"])) return true;
  return untracked && !matches(["check-ignore"]);
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Everything changed in the work tree relative to `base`, including untracked files. */
export function workingChanges(root: string, o: DiffOptions = {}): FileChange[] {
  let base = o.base ?? "HEAD";
  if (base === "HEAD") {
    if (!headSha(root)) base = EMPTY_TREE;
  } else base = mergeBase(root, base);
  const tracked = parseNumstat(git(["-c", "core.quotepath=off", "diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--ignore-submodules", base, "--"], root));
  if (o.untracked === false) return tracked;
  const seen = new Set(tracked.map((c) => c.path));
  const others = git(["-c", "core.quotepath=off", "ls-files", "-z", "--others", "--exclude-standard"], root).split("\0").filter(Boolean);
  for (const p of others) {
    if (seen.has(p)) continue;
    let lines: number | undefined = 0;
    try {
      const full = join(root, p);
      const st = statSync(full);
      if (!st.isFile()) continue;
      lines = st.size > MAX_UNTRACKED_BYTES ? undefined : countLines(readFileSync(full));
    } catch {
      continue;
    }
    tracked.push({ path: p, added: lines ?? 0, deleted: 0, binary: lines === undefined, untracked: true });
  }
  return tracked;
}
