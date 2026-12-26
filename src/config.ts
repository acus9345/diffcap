import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type Mode = "ask" | "deny" | "warn";

export interface Config {
  /** Changed lines (added + deleted) allowed in the work tree before diffcap steps in. */
  maxLines: number;
  /** Changed files allowed. */
  maxFiles: number;
  /** ask: the user confirms in Claude Code · deny: the agent is told to stop and split · warn: allow, but tell the agent. */
  mode: Mode;
  /** Compare against this ref (default HEAD). E.g. "origin/main" to cap a whole branch. */
  base: string;
  /** Count untracked (new) files. */
  untracked: boolean;
  /** Count deleted lines too (default true). */
  countDeletions: boolean;
  /** Globs never counted (added to the defaults unless defaultExcludes is false). */
  exclude: string[];
  defaultExcludes: boolean;
  /** In ask mode: after a confirmed overrun, ask again only after this many more lines (default maxLines / 2). Resets on commit. */
  step: number | undefined;
}

export const DEFAULT_EXCLUDES = [
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock", "Cargo.lock", "poetry.lock",
  "uv.lock", "Pipfile.lock", "composer.lock", "Gemfile.lock", "go.sum", "flake.lock", "*.min.js", "*.min.css", "*.map", "*.snap",
  "**/__snapshots__/**", "dist/**", "build/**", "coverage/**", "node_modules/**", "target/**", ".next/**", "vendor/**",
];

export const DEFAULTS: Config = {
  maxLines: 400, maxFiles: 15, mode: "ask", base: "HEAD", untracked: true, countDeletions: true, exclude: [], defaultExcludes: true, step: undefined,
};

export class ConfigError extends Error {
  override name = "ConfigError";
}

const MODES = new Set(["ask", "deny", "warn"]);

function posInt(v: unknown, what: string): number {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) throw new ConfigError(`${what} must be a non-negative integer, got ${JSON.stringify(v)}`);
  return n;
}

/** Validate a partial config object (from a file, env or flags). */
export function validate(raw: unknown, where: string): Partial<Config> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(`${where}: expected an object`);
  const r = raw as Record<string, unknown>;
  const out: Partial<Config> = {};
  for (const [k, v] of Object.entries(r)) {
    switch (k) {
      case "maxLines": out.maxLines = posInt(v, `${where}: maxLines`); break;
      case "maxFiles": out.maxFiles = posInt(v, `${where}: maxFiles`); break;
      case "step": out.step = posInt(v, `${where}: step`); break;
      case "mode":
        if (typeof v !== "string" || !MODES.has(v)) throw new ConfigError(`${where}: mode must be "ask", "deny" or "warn"`);
        out.mode = v as Mode;
        break;
      case "base":
        if (typeof v !== "string" || !v.trim() || v.startsWith("-")) throw new ConfigError(`${where}: base must be a git ref`);
        out.base = v;
        break;
      case "untracked": case "countDeletions": case "defaultExcludes":
        if (typeof v !== "boolean") throw new ConfigError(`${where}: ${k} must be true or false`);
        out[k] = v;
        break;
      case "exclude":
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ConfigError(`${where}: exclude must be an array of globs`);
        out.exclude = v as string[];
        break;
      case "$schema": break;
      default: throw new ConfigError(`${where}: unknown option "${k}"`);
    }
  }
  return out;
}

/** Config from `.diffcap.json` or the "diffcap" key in package.json at the repo root. */
export function loadFileConfig(root: string): { config: Partial<Config>; file?: string } {
  const f = join(root, ".diffcap.json");
  const read = (p: string): unknown => {
    try {
      return JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      throw new ConfigError(`${p}: ${(e as Error).message}`);
    }
  };
  if (existsSync(f)) return { config: validate(read(f), f), file: f };
  const pkg = join(root, "package.json");
  if (existsSync(pkg)) {
    const j = read(pkg) as Record<string, unknown> | null;
    if (j && typeof j === "object" && "diffcap" in j) return { config: validate(j.diffcap, `${pkg} "diffcap"`), file: pkg };
  }
  return { config: {} };
}

export function envConfig(env: NodeJS.ProcessEnv = process.env): Partial<Config> {
  const r: Record<string, unknown> = {};
  if (env.DIFFCAP_MAX_LINES) r.maxLines = env.DIFFCAP_MAX_LINES;
  if (env.DIFFCAP_MAX_FILES) r.maxFiles = env.DIFFCAP_MAX_FILES;
  if (env.DIFFCAP_MODE) r.mode = env.DIFFCAP_MODE;
  if (env.DIFFCAP_BASE) r.base = env.DIFFCAP_BASE;
  return validate(r, "environment");
}

/** defaults < file < env < flags */
export function resolveConfig(...layers: Partial<Config>[]): Config {
  const c: Config = { ...DEFAULTS };
  for (const l of layers) Object.assign(c, l);
  return c;
}
