import { readFileSync } from "node:fs";

export interface PendingChange {
  /** Absolute or cwd-relative path from the tool input, as given. */
  file: string;
  added: number;
  deleted: number;
}

export function splitLines(s: string): string[] {
  if (s === "") return [];
  const lines = s.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Line-level added/deleted between two texts, ignoring order (multiset diff; O(n), close to `git diff` for typical edits). */
export function lineDelta(before: string, after: string): { added: number; deleted: number } {
  const counts = new Map<string, number>();
  for (const l of splitLines(before)) counts.set(l, (counts.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of splitLines(after)) {
    const n = counts.get(l) ?? 0;
    if (n > 0) counts.set(l, n - 1);
    else added++;
  }
  let deleted = 0;
  for (const n of counts.values()) deleted += n;
  return { added, deleted };
}

/** Edit tools match on \n even when the file on disk has CRLF line endings. */
export const toLf = (s: string): string => s.replace(/\r\n/g, "\n");

/** A file's text with LF line endings, or undefined when it can't be read. */
export function readText(file: string): string | undefined {
  try {
    return toLf(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

export function countOccurrences(hay: string, needle: string): number {
  if (!needle) return 0;
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Estimate what a file-editing tool call is about to change.
 * Understands Claude Code's Edit / MultiEdit / Write / NotebookEdit inputs. `resolve` maps the tool's path to a readable path.
 */
export function pendingChange(tool: string, input: Record<string, unknown>, resolve: (p: string) => string = (p) => p): PendingChange | undefined {
  const file = str(input.file_path) || str(input.notebook_path) || str(input.path);
  if (!file) return undefined;
  switch (tool) {
    case "Write": {
      const before = readText(resolve(file)) ?? "";
      return { file, ...lineDelta(before, str(input.content)) };
    }
    case "Edit": {
      const d = lineDelta(str(input.old_string), str(input.new_string));
      let times = 1;
      if (input.replace_all === true) {
        const text = readText(resolve(file));
        times = text !== undefined ? Math.max(1, countOccurrences(text, toLf(str(input.old_string)))) : 1;
      }
      return { file, added: d.added * times, deleted: d.deleted * times };
    }
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [];
      let added = 0, deleted = 0;
      for (const e of edits) {
        if (!e || typeof e !== "object") continue;
        const d = lineDelta(str(e.old_string), str(e.new_string));
        added += d.added;
        deleted += d.deleted;
      }
      return { file, added, deleted };
    }
    case "NotebookEdit": {
      const lines = splitLines(str(input.new_source)).length;
      return { file, added: input.edit_mode === "delete" ? 0 : lines, deleted: 0 };
    }
    default:
      return undefined;
  }
}
