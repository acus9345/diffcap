/** Path helpers that behave the same on POSIX and Windows, whatever the host OS. */

const DRIVE = /^[A-Za-z]:[\\/]/;
const UNC = /^[\\/]{2}[^\\/]/;

export function isAbsoluteAny(p: string): boolean {
  return p.startsWith("/") || DRIVE.test(p) || UNC.test(p);
}

/** Forward slashes, no trailing slash, collapsed "." / "..", lower-case drive letter. */
export function normalize(p: string): string {
  let s = p.replace(/\\/g, "/");
  let prefix = "";
  const d = /^([A-Za-z]):(\/|$)/.exec(s);
  if (d) {
    prefix = `${d[1]!.toLowerCase()}:/`;
    s = s.slice(2);
  } else if (s.startsWith("//")) {
    prefix = "//";
    s = s.slice(2);
  } else if (s.startsWith("/")) {
    prefix = "/";
  }
  // MSYS / Git Bash style /c/Users/... is left alone: git itself reports C:/ on Windows
  const out: string[] = [];
  for (const part of s.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!prefix) out.push("..");
      continue;
    }
    out.push(part);
  }
  return prefix + out.join("/");
}

/** Windows paths compare case-insensitively. */
function key(p: string, win: boolean): string {
  return win ? p.toLowerCase() : p;
}

/**
 * `file` relative to `root` with forward slashes, or undefined when it is outside the root.
 * Relative `file`s are resolved against `cwd` (default: root).
 */
export function relativeTo(root: string, file: string, cwd: string = root): string | undefined {
  const r = normalize(root);
  const win = /^[a-z]:\//.test(r) || r.startsWith("//") || DRIVE.test(file) || file.includes("\\");
  const abs = normalize(isAbsoluteAny(file) ? file : `${normalize(cwd)}/${file}`);
  if (key(abs, win) === key(r, win)) return "";
  const base = r.endsWith("/") ? r : `${r}/`;
  if (!key(abs, win).startsWith(key(base, win))) return undefined;
  return abs.slice(base.length);
}

/** Minimal glob: `**` any depth, `*` and `?` within a segment, `{a,b}` alternatives. Patterns without "/" match the basename. */
export function globToRegExp(glob: string): RegExp {
  let g = glob.replace(/\\/g, "/");
  const anchored = g.includes("/");
  if (g.startsWith("/")) g = g.slice(1);
  if (g.endsWith("/")) g += "**";
  const re = globSource(g);
  return new RegExp(anchored ? `^${re}$` : `(?:^|/)${re}$`);
}

function globSource(g: string): string {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === "*") {
      if (g[i + 1] === "*") {
        const slash = g[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "{") {
      const end = g.indexOf("}", i);
      if (end > i) {
        re += `(?:${g.slice(i + 1, end).split(",").map(globSource).join("|")})`;
        i = end;
      } else re += "\\{";
    } else re += /[.+^$()|[\]\\}]/.test(c) ? `\\${c}` : c;
  }
  return re;
}

export function matchesAny(path: string, globs: RegExp[]): boolean {
  return globs.some((g) => g.test(path));
}
