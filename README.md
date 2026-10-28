# diffcap

**Cap how much an AI coding agent changes before a human looks.** Unlike commit-time or after-edit diff-size checks (blog recipes, yurukusa's `diff-size-guard`), diffcap stops the edit *before* it lands.

Agents make reviewable changes right up until they don't. One "while I'm here" refactor later you are staring at 1,800 changed lines across 40 files. `diffcap` is a Claude Code `PreToolUse` hook that checks each edit before it happens. If the edit would push the work tree past *N changed lines or M files* since the last commit, the agent has to stop and ask you, or split the work:

```console
$ diffcap init --write        # adds the hook to .claude/settings.json
```

```
diffcap: the work tree would reach 438 changed lines (cap 400) since the last commit. Allow this edit to src/api/client.ts anyway?
  ❯ Yes   No
```

The same binary is a CI or git-hook check:

```console
$ diffcap --max-lines 400
diffcap: 612/400 ✗ lines, 9/15 files changed since HEAD  over the cap
     +401 -12  src/api/client.ts
      +88 -40  src/api/types.ts
      ...
  (not counted: package-lock.json)
$ echo $?
1
```

## Why it's new

Today the options are a line in CLAUDE.md ("keep changes small"), which the model may ignore, or a copy-paste bash recipe. Those recipes either check the staged diff when the agent runs `git commit`, which is after the damage is done, or they print an advisory after each write (PostToolUse). `diffcap` takes a different approach:

* **Projects the size before the write.** Work tree size (`git diff --numstat HEAD`, plus untracked files) **+** the estimated line delta of the pending `Edit` / `MultiEdit` / `Write` / `NotebookEdit`. The estimate reads the existing file, so a `Write` that rewrites a file counts changed lines, not file length, and `replace_all` is multiplied by the number of occurrences.
* **Three modes:**
  * `ask`: you confirm in Claude Code.
  * `deny`: the agent is told to stop, summarize and checkpoint.
  * `warn`: context is injected for the agent, nothing is blocked.
* **No ask-fatigue.** Once you approve an overrun, diffcap asks again only after another `step` lines (default: half the cap). A commit resets the count. Saying **No** never raises the cap: if the agent resends the same edit, you are asked again.
* **Counts what reviewers read.** Lockfiles, snapshots, minified files, source maps and `dist/`/`build/`/`target/`/`vendor/` are excluded by default, and you can add your own globs. Binary files count as files, not lines.
* **Cross-platform.** There is no bash or jq dependency. It handles Windows `C:\…` tool paths against git's `C:/…` root (case-insensitive), UNC paths, CRLF, and file names with spaces, tabs or newlines (`-z` parsing).
* **Fails open.** Not a repo, git missing, garbage on stdin, a broken config or a bad flag all mean the edit is allowed (exit 0, warning on stderr). `diffcap hook` never exits 2, which Claude Code would treat as "block". Your agent is never wedged by a guard bug.

## Install

```sh
npm i -g diffcap
diffcap init --write          # or --local for .claude/settings.local.json; or `diffcap init` to print the JSON
```

Install it globally rather than calling it through `npx`: a hook runs before every edit, and `npx` adds package resolution to each call.

The hook it adds:

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Edit|MultiEdit|Write|NotebookEdit", "hooks": [{ "type": "command", "command": "diffcap hook", "timeout": 30 }] }
    ]
  }
}
```

## Configuration

`.diffcap.json` at the repo root, or a `"diffcap"` key in `package.json`:

```json
{
  "maxLines": 400,
  "maxFiles": 15,
  "mode": "ask",
  "base": "HEAD",
  "exclude": ["docs/**", "*.gen.ts"],
  "untracked": true,
  "countDeletions": true,
  "defaultExcludes": true,
  "step": 200
}
```

| option | default | |
|---|---|---|
| `maxLines` | 400 | changed lines allowed, added + deleted (like GitHub's "changes") |
| `maxFiles` | 15 | changed files allowed (edits to already-changed files never trip it) |
| `mode` | `ask` | `ask` \| `deny` \| `warn` |
| `base` | `HEAD` | e.g. `origin/main` to cap the whole branch, not just uncommitted work |
| `exclude` | `[]` | extra globs (`**`, `*`, `?`, `{a,b}`; no `/` means match the basename) |
| `step` | maxLines / 2 | ask mode: lines allowed past an approved overrun before asking again |

Precedence: flags > env (`DIFFCAP_MAX_LINES`, `DIFFCAP_MAX_FILES`, `DIFFCAP_MODE`, `DIFFCAP_BASE`) > file > defaults. `DIFFCAP_DISABLE=1` turns it off for a session. Unknown keys are errors, so a typo like `maxLine` doesn't silently disable the cap. In hook mode the error is printed to stderr and the edit is allowed (exit 0): the hook fails open on any config, usage or internal error and never exits 2, which Claude Code would treat as "block".

## CLI

```
diffcap [status]   size vs caps, top files, exit 1 when over (--json)
diffcap hook       PreToolUse hook (reads the tool call JSON on stdin)
diffcap init       print or --write the hook config; flags are carried into the hook command

-l/--max-lines  -f/--max-files  -m/--mode  -b/--base  -x/--exclude (repeatable)
--added-only  --no-untracked  -C <dir>  --json
```

CI or pre-commit example: `diffcap --base origin/main --max-lines 800`.

### Library

```ts
import { evaluate, hookOutput, measure, resolveConfig } from "diffcap";
const verdict = evaluate({ tool_name: "Write", cwd: process.cwd(), tool_input: { file_path: "src/a.ts", content } });
```

## Compared to

| | |
|---|---|
| A CLAUDE.md rule | a request the model can forget. diffcap is enforced by the harness. |
| `diff-size-guard` style recipes ([yurukusa/claude-code-hooks](https://github.com/yurukusa/claude-code-hooks)) | check staged files on `git commit`, i.e. after the change is written. They need bash and jq. |
| "large diff detector" PostToolUse hooks | per-file, advisory, after the write. diffcap looks at the whole tree before the write and can ask or deny. |
| Danger.js / PR size bots | review time, on the PR. diffcap is edit time, on your machine, so a giant PR never gets written. |

## Limitations

* The pending-edit estimate is a line-multiset diff. It is exact for typical edits but can undercount moved lines. The work tree measurement itself is exact (`git diff --numstat`).
* Only file-editing tools are projected. Changes made through `Bash` (`sed -i`, codegen, `git apply`) are not predicted, but they show up in the work tree total on the next edit and in `diffcap status`.
* "Approval" is inferred: hooks are not told your answer, so diffcap counts an ask as approved only once the work tree has actually grown from its pre-ask size by at least half the asked-about lines (or gained the asked-about file). An unrelated edit you make by hand in that window can look like a "yes". State lives in `.git/diffcap.json`.
* Tested on Linux, with path handling unit-tested against Windows-style inputs. It has not yet been run on a real Windows machine.

## License

MIT © acus9345
