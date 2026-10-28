import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { countOccurrences } from "./pending.js";

/**
 * What an asked-about edit would leave behind in its file, recorded when diffcap asks.
 * On a later call diffcap checks whether that specific edit is now in the file; only then does the ask count as "yes".
 */
export type Fingerprint =
  | { kind: "write"; file: string; /** sha256 of the file before the ask, null if it did not exist */ before: string | null; /** sha256 of the requested content */ after: string }
  | { kind: "edit"; file: string; edits: EditPrint[] }
  | { kind: "notebook"; file: string; mode: "source"; source: string; /** cells whose source equals `source` before the ask */ before: number }
  | { kind: "notebook"; file: string; mode: "delete"; /** cell count before the ask */ before: number };

export interface EditPrint {
  oldString: string;
  newString: string;
  /** Occurrences in the file at ask time. */
  oldBefore: number;
  newBefore: number;
  /** Direction each count must move if this edit is applied: +1, -1, or 0 (no signal). */
  newDir: number;
  oldDir: number;
}

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Replacing one `oldS` with `newS` changes the number of `newS` in the file by 1 - (copies of newS inside oldS),
 * and the number of `oldS` by (copies of oldS inside newS) - 1. Only the sign matters.
 */
export function directions(oldS: string, newS: string): { newDir: number; oldDir: number } {
  if (oldS === newS) return { newDir: 0, oldDir: 0 };
  const newDir = newS ? Math.sign(1 - countOccurrences(oldS, newS)) : 0;
  const oldDir = oldS ? Math.sign(countOccurrences(newS, oldS) - 1) : 0;
  return { newDir, oldDir };
}

function notebookCells(text: string | undefined): string[] | undefined {
  if (text === undefined) return undefined;
  try {
    const nb = JSON.parse(text) as { cells?: { source?: unknown }[] };
    if (!Array.isArray(nb.cells)) return undefined;
    return nb.cells.map((c) => normCell(Array.isArray(c?.source) ? (c.source as unknown[]).map(str).join("") : str(c?.source)));
  } catch {
    return undefined;
  }
}

const normCell = (s: string): string => s.replace(/\r\n/g, "\n").replace(/\n+$/, "");

/** Record the asked-about edit. `file` is the resolved path. */
export function fingerprint(tool: string, input: Record<string, unknown>, file: string): Fingerprint | undefined {
  const text = readText(file);
  switch (tool) {
    case "Write":
      return { kind: "write", file, before: text === undefined ? null : sha256(text), after: sha256(str(input.content)) };
    case "Edit":
    case "MultiEdit": {
      const raw = tool === "Edit" ? [input] : Array.isArray(input.edits) ? (input.edits as unknown[]) : [];
      const edits: EditPrint[] = [];
      for (const e of raw) {
        if (!e || typeof e !== "object") continue;
        const r = e as Record<string, unknown>;
        const oldString = str(r.old_string), newString = str(r.new_string);
        const body = text ?? "";
        edits.push({ oldString, newString, oldBefore: countOccurrences(body, oldString), newBefore: countOccurrences(body, newString), ...directions(oldString, newString) });
      }
      return edits.length ? { kind: "edit", file, edits } : undefined;
    }
    case "NotebookEdit": {
      const cells = notebookCells(text) ?? [];
      if (input.edit_mode === "delete") return { kind: "notebook", file, mode: "delete", before: cells.length };
      const source = normCell(str(input.new_source));
      return { kind: "notebook", file, mode: "source", source, before: cells.filter((c) => c === source).length };
    }
    default:
      return undefined;
  }
}

/** Is the asked-about edit now in its file? Unrelated changes anywhere else never make this true. */
export function applied(fp: Fingerprint): boolean {
  const text = readText(fp.file);
  if (text === undefined) return false;
  switch (fp.kind) {
    case "write":
      return fp.before !== fp.after && sha256(text) === fp.after;
    case "edit":
      // Every edit must show its own signature: new_string count up AND old_string count down (where the edit implies a change).
      // One alone is not enough: an unrelated rewrite can remove old_string, and new_string may already have existed.
      return fp.edits.every((e) => {
        if (e.newDir === 0 && e.oldDir === 0) return false;
        const n = countOccurrences(text, e.newString), o = countOccurrences(text, e.oldString);
        const okNew = e.newDir === 0 || Math.sign(n - e.newBefore) === e.newDir;
        const okOld = e.oldDir === 0 || Math.sign(o - e.oldBefore) === e.oldDir;
        return okNew && okOld;
      });
    case "notebook": {
      const cells = notebookCells(text);
      if (!cells) return false;
      return fp.mode === "delete" ? cells.length < fp.before : cells.filter((c) => c === fp.source).length > fp.before;
    }
  }
}

export function isFingerprint(x: unknown): x is Fingerprint {
  if (!x || typeof x !== "object") return false;
  const f = x as Record<string, unknown>;
  if (typeof f.file !== "string") return false;
  if (f.kind === "write") return typeof f.after === "string" && (f.before === null || typeof f.before === "string");
  if (f.kind === "edit")
    return Array.isArray(f.edits) && f.edits.length > 0 && f.edits.every((e: unknown) => {
      const r = e as Record<string, unknown>;
      return !!r && typeof r.oldString === "string" && typeof r.newString === "string" && [r.oldBefore, r.newBefore, r.newDir, r.oldDir].every((n) => typeof n === "number");
    });
  if (f.kind === "notebook") return typeof f.before === "number" && (f.mode === "delete" || (f.mode === "source" && typeof f.source === "string"));
  return false;
}
