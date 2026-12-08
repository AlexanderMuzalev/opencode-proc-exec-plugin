# opencode-proc-exec-plugin

OpenCode tool for launching processes with an **argument array** instead of a
command string. The built-in shell tool forces every argument through PowerShell
(5.1) and npm shims, which re-quote as they go: `\"`, `$`, backticks and
non-ASCII text (Cyrillic UI labels, CSS selectors with `$=`) get corrupted
silently, and the failure surfaces steps later as a misleading "element not
found"-style error. `proc_exec` removes the shell boundary: each `argv` element
is a JSON string field, delivered intact to `child_process.spawn` with
`shell: false`. Malformed input fails at parse time, loudly.

## Tool

`proc_exec` — launches a process and returns `key=value` report lines plus
`--- stdout ---` / `--- stderr ---` sections. Every response path uses this one
shape. The same fields are returned as structured `Tool.Result.metadata` **and**
`Tool.Result.output`, so a caller can read `exit` and friends without parsing
text. The tool declares their complete set as an `output` JSON Schema (`OUTPUT`,
exported from `tool.js`) on its tool definition, and repeats it in the tool
description — callers know the format before their first invocation. Field
values are escaped so an argument containing a newline cannot forge extra
report lines.

| Input | Contract |
| --- | --- |
| `argv` | Command name or executable path, then arguments, one element per argument. Elements pass through verbatim: no quoting, expansion or globbing. A **relative** `argv[0]` (e.g. `./bin/tool`) is resolved against `cwd`, not the server's working directory. |
| `cwd` | Working directory; relative paths resolve against the session directory; defaults to it. |
| `stdin_file` | Raw bytes become the process's stdin — for payloads too large or too quote-dense for argv. |
| `stdout_file` / `stderr_file` | Raw bytes, unencoded by any console codepage (byte-exact). The inline copy is truncated at 32 KiB per stream and decoded as UTF-8. |
| `timeout_ms` | Kill the process after this long (default 120000). Stopping the session also kills it. |

All file paths must resolve to **distinct** files: `createWriteStream`
truncates on open, so reusing a path for stdin and an output (or for both
outputs) would silently destroy data and is rejected with `duplicate-path`.
Output writes respect backpressure, so large payloads stream to disk instead
of buffering in memory.

There are no pipes, redirection, globs or variable expansion — by design. When
shell logic is needed, write it to a script file and launch the script
(e.g. `powershell -NoProfile -File <script>`).

## Permissions

Launches assert the `shell` permission, so deny rules, prompts and saved
approvals still apply. A few details matter:

- The permission resource is the **command line as you wrote it**, rendered
  unambiguously (unsafe elements are JSON-quoted), not the resolved executable
  path. A rule such as `playwright-cli *` therefore matches. The resolved
  target and exact `argv` are attached as permission `metadata`.
- "Allow always" saves only that exact command line. If the line contains `*`
  or `?` no pattern is saved, since those are wildcards in permission rules
  and would broaden the approval.
- Paths outside the session directory (`cwd`, `stdin_file`, `*_file`, and a
  **path-shaped `argv[0]`**) trigger an `external_directory` check first, like
  the built-in shell tool. Bare command names resolve to system locations and
  are not checked. The `allow *` base policy means this only prompts when you
  configured a rule.
- There is no shell scanner here: with `shell: false` there are no compound
  commands or subcommands to extract. Rules are matched against the single
  command line above.

## Name resolution

**Path-shaped `argv[0]`** (anything containing `/` or `\`) short-circuits: it
is used as written, with relative paths resolved against `cwd`. Pointing it at
a `.cmd`/`.bat`/`.ps1` shell shim fails with a clear error suggesting the bare
name or the real executable.

Bare names are resolved in this order:

1. **npm package bin** — mapped from the `bin` fields of packages under the
   npm prefix (`%APPDATA%\npm` by default; override with the plugin option
   `npmPrefix` in the config's object form). npm's Windows shim rule is
   followed: an `.exe` bin target launches directly, any other target launches
   through `node`. On POSIX, executable script targets keep their own shebang
   and launch directly; non-executable files are ignored on PATH. On a name
   collision the higher semver version wins (prereleases sort below releases),
   and a launchable bin always wins over one whose target is a shell script.
2. **PATH** — searched for a real executable (`.exe`/`.com` on Windows; the
   executable bit is checked on POSIX).

Bare names that already carry an extension (`node.exe`, `powershell.exe`,
`tool.cmd`) are probed verbatim on PATH rather than having a second extension
appended; quoted Windows `PATH` entries are handled too. A bare name ending in
`.cmd`/`.bat`/`.ps1` is rejected with an explicit `shell-shim` error, since it
cannot be launched without a shell — run it through its interpreter instead.

A name that resolves to nothing fails with an explicit error naming what was
checked (PATH and the npm prefix). The bin map is rebuilt on every call, so a
fresh global npm install is picked up immediately — no config save or restart
needed. On POSIX there is no default npm prefix; global npm bins are real
executables on PATH and resolve through step 2.

## Install

Same as any local plugin directory: add it to `plugins` in `opencode.json(c)`
(or drop it into a discovered plugins folder). Config changes reload live;
verify with `opencode plugin list`.

```jsonc
{
  "plugins": [
    { "package": "D:/path/to/plugins/proc-exec", "options": { "npmPrefix": "C:/optional/override" } }
  ]
}
```

A plain string entry works too; `options` is only needed for `npmPrefix`.

## Test

```sh
npm test
```

The tool logic lives in `tool.js` and does not import `@opencode/plugin`, so the
suite (`test/`) runs with plain `node --test` and no install step. It covers
name resolution (including version precedence, PATH extensions and quoted
entries), report escaping, stream flushing, permission gating, path aliasing and
end-to-end process launches (stdout/stderr, stdin files, truncation, timeout,
abort, grandchildren, process-tree kills and error paths). `createTool` takes
an optional `{ spawn, exitGraceMs, killTree }` third argument so the post-exit
safety net and the tree-kill paths can be driven deterministically without
relying on OS pipe-inheritance behaviour. `killTree` is also exported with
`{ platform, spawn, kill }` seams so both the POSIX and Windows branches are
testable on any host; the POSIX branch still needs a Linux/macOS runner for a
real end-to-end check.

## Limits

- On timeout/stop the tool kills the **whole process tree**: POSIX process
  groups (`detached: true` + `kill(-pid, SIGKILL)`) and, on Windows,
  `taskkill /T /F /PID` (best-effort — it is an external binary and walks the
  parent-PID chain). Processes that escape the group/job (`setsid()`, a job
  breakaway, or a reparented orphan) are not killed. **Normal completion does
  not kill descendants**, so a process the child deliberately left running is
  preserved. Any descendant still holding the stdio pipes open — including
  after a normal exit — is bounded by the 2 s exit grace: the tool tears down
  the pipes after `'exit'` and returns the real exit code/signal. Output
  produced after that point is not captured.
- `detached: true` on POSIX calls `setsid()`, so the child has no controlling
  terminal. Tools that read `/dev/tty` are affected (they already have piped
  stdio here).
- Output files pointing at directories are rejected before the process is
  launched; `stdin_file`, `stdout_file` and `stderr_file` must all name distinct
  files.
- Inline output is truncated (32 KiB per stream) and UTF-8-decoded best-effort;
  the `*_file` outputs are byte-exact.
- A bin target that is neither an `.exe` nor a Node-launchable script fails
  loudly at resolution instead of half-working.
- `external_directory` uses the session directory as its boundary; it does not
  enumerate project worktree roots the way the built-in shell scanner does.
