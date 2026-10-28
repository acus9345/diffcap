import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export function repo(files: Record<string, string> = {}, commit = true): string {
  const d = mkdtempSync(join(tmpdir(), "diffcap-"));
  const g = (...a: string[]) => execFileSync("git", a, { cwd: d, stdio: "pipe" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  g("config", "core.autocrlf", "false");
  write(d, files);
  if (commit && Object.keys(files).length) {
    g("add", "-A");
    g("commit", "-qm", "init");
  }
  return d;
}

export function write(root: string, files: Record<string, string | Buffer>): void {
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
}

export function gitIn(root: string, ...a: string[]): string {
  return execFileSync("git", a, { cwd: root, encoding: "utf8" });
}

export const lines = (n: number, prefix = "line") => Array.from({ length: n }, (_, i) => `${prefix} ${i}`).join("\n") + "\n";
