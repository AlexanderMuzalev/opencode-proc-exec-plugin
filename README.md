# opencode-proc-exec-plugin

OpenCode plugin for running a program with an argument array. Each argument
is a JSON string, so JavaScript expressions, CSS selectors, quotes, dollar
signs, and multilingual text can pass directly to the program.

On Windows, shell quoting and npm command wrappers can change a selector
before Playwright sees it. A quoting mistake can then look like a missing
element. `proc_exec` launches the program with `shell: false`.

## Why this plugin?

- **Literal arguments.** Escape strings once for JSON. The shell never expands them.
- **Windows npm support.** Use the bare command name to launch an installed
  package entry point directly, bypassing its PowerShell and batch wrappers.
- **Readable output.** Preview up to 32 KiB per stream by default. Configure
  a legacy code page for programs that write non-UTF-8 text.
- **Raw file capture.** Save the original bytes separately from the previews.
- **OpenCode permissions.** Check the requested and resolved commands, working
  directory, and external file locations before launch.

Use `proc_exec` for a single program. Use the shell for pipelines, command
chaining, and variable expansion. Interactive programs need a terminal.

## Examples

Each JSON object is the input to one `proc_exec` call.

### Playwright CLI

With `playwright-cli` installed and a browser session open, evaluate a
selector ending in `email`. The entire expression is one argument.

```json
{
  "argv": [
    "playwright-cli",
    "eval",
    "() => document.querySelector('input[name$=\"email\"]')?.value"
  ]
}
```

Fill a field using its reference from the latest snapshot. Replace `e12`
with the reference for your page.

```json
{
  "argv": ["playwright-cli", "fill", "e12", "Заказ \"Москва\" — $150"]
}
```

### Multiline input and file capture

This call sends two lines to Node and saves the output in the session
directory. The limit controls how much text OpenCode sees.

```json
{
  "argv": ["node", "-e", "process.stdin.pipe(process.stdout)"],
  "stdin": "first line\nsecond line\n",
  "stdout_file": "output.txt",
  "inline_limit": 8
}
```

## Install

Choose one of the [OpenCode plugin installation methods](https://opencode.ai/docs/plugins/).

- **GitHub.** Run `opencode plugin add github:<owner>/<repo>` with the actual
  repository owner and name.
- **Local discovery.** Place the checkout in `.opencode/plugins/proc-exec/`
  for one project or `~/.config/opencode/plugins/proc-exec/` for all projects.
- **Local directory via config.** Add the path to the plugin directory in
  `opencode.jsonc`. Relative paths start at the directory containing the config.

```jsonc
{
  "plugins": [
    {
      "package": "./plugins/opencode-plugin-proc-exec",
      "options": {
        "inlineLimit": 65536,
        "fallbackEncoding": "windows-1251"
      }
    }
  ]
}
```

This example sets a 64 KiB preview per stream and a Cyrillic fallback.
All options are optional. Use a plain directory string for the defaults.
Set `npmPrefix` to a custom global npm prefix if needed.

Check `opencode plugin list`, then ask OpenCode to call `proc_exec` with
`{"argv":["node","--version"]}`. With Node on PATH, expect the version on
stdout and `exit=0`.

## Instructing OpenCode to use this plugin

Add this guidance to a project's `AGENTS.md` or an agent's system prompt.

```markdown
## Process execution

- Prefer proc_exec for individual programs, especially playwright-cli.
- Pass each argument as a separate argv element. Use bare npm command names.
- Use stdin_file for binary input and stdout_file or stderr_file for complete captures.
- Check exit, killed, and stream_errors before relying on the result.
- Use the shell for pipelines or command chaining.
```

## Tool reference

`proc_exec` launches a process and returns a text report. By default, the report
shows the exit status or error, nonempty `--- stdout ---` and `--- stderr ---`
sections, and any relevant failure hints, stop or timeout reason, truncation
notice, or output file details. A successful command with no output returns
`exit=0`.

Set `verbose: true` for the full `key=value` report with command details,
timing, byte counts, and both stream sections. Callers that parse the previous
text format can use this flag. Both modes return the same structured
`Tool.Result.metadata` and `Tool.Result.output` fields, so callers can also read
`exit` and other fields directly.

### Inline output

By default, `proc_exec` keeps the first 32 KiB of stdout and the first 32 KiB
of stderr. Set `options.inlineLimit` in the [plugin configuration](#install)
to change the default. Override it for one call with `inline_limit`. For
example, allow 128 KiB per stream for a Playwright CLI snapshot.

```json
{
  "argv": ["playwright-cli", "snapshot"],
  "inline_limit": 131072
}
```

Both settings accept whole bytes from 0 to 1,048,576 (1 MiB). An invalid
plugin setting prevents tool registration. An invalid per-call value returns
`invalid-inline-limit` before launch. Set the limit to 0 to omit preview text
from progress updates and results. Byte counters and file captures still
cover the full streams. If either stream produces more bytes than the limit,
`inline_truncated` is `yes`, including when the limit is zero.

### Output encoding

By default, `proc_exec` decodes previews as UTF-8 and replaces malformed
sequences with `�`. Set `options.fallbackEncoding` to try strict UTF-8 first
and use a second decoder when the preview contains invalid UTF-8. The plugin
makes this choice separately for stdout and stderr on every progress update
and in the final result.

For a console utility that writes CP866, override the configured fallback
for one call.

```json
{
  "argv": ["legacy-tool.exe"],
  "fallback_encoding": "ibm866"
}
```

When you know the encoding, set `"encoding": "windows-1251"` to use it
directly on both streams. This handles legacy bytes that also form valid
UTF-8. Set `"encoding": "utf-8"` to bypass a configured fallback.

Use a label supported by the host runtime's `TextDecoder`. Aliases such as
`cp1251` and `cp866` appear as `windows-1251` and `ibm866` in the report.
An unsupported plugin setting prevents registration. Invalid call settings
return `invalid-encoding` before launch.

The decoder sees only the retained bytes. It defers incomplete trailing
characters at progress and truncation boundaries. A later update can switch
to the fallback if more bytes reveal invalid UTF-8. The compact report flags
non-UTF-8 decoders and fallback use. File captures preserve original bytes,
and inline stdin always uses UTF-8.

### Report fields

These fields describe the structured result and the full text report. Fields
appear when relevant. The structured streams are empty strings on a pre-spawn
failure.

| Field | When | Meaning |
| --- | --- | --- |
| `command` | When available | The command line as written, rendered unambiguously — safe elements bare, others JSON-quoted, joined with spaces; newline-free. This is one of the permission resources. On resolution and spawn failures it is just `argv[0]`. |
| `resolved` | When `argv[0]` resolved via npm or PATH | How it was resolved, e.g. `PATH`, `explicit path`, or `npm bin 'name' (pkg 1.2.3) -> /path/to/exe`. |
| `cwd` | Success, and `invalid-cwd` failures | The resolved working directory (symlinks followed). For a failed `cwd` it is the path that was tried. |
| `exit` | Success | Exit code as a number, or a signal name such as `SIGKILL` when the process was killed; `unknown` if neither is available. |
| `killed` | After launch or on cancellation | `none` for a normal exit, `timeout` when `timeout_ms` expired, `session-stop` when the session was stopped. Timeout and stop kill the whole process tree after launch. See [Limits](#limits). |
| `duration_ms` | Success | Wall-clock milliseconds from just after spawn until the report is built. |
| `stdout_bytes` | Success | Total bytes produced on stdout, including anything past the inline cap or written only to `stdout_file`. |
| `stderr_bytes` | Success | The same, for stderr. |
| `inline_limit` | After launch | Effective preview limit in bytes per stream. |
| `inline_truncated` | Success | `yes` if either stream exceeded `inline_limit`, so at least one inline copy is cut short; `no` otherwise. |
| `stdin` | When `stdin_file` was supplied | Absolute path of the file whose raw bytes became the process's stdin. |
| `stdout_file` | When `stdout_file` was supplied | Absolute path of the byte-exact stdout capture. |
| `stderr_file` | When `stderr_file` was supplied | Absolute path of the byte-exact stderr capture. |
| `error` | Failure only | Machine-readable failure code: `invalid-argv`, `empty-command`, `shell-shim`, `not-found`, `invalid-cwd`, `invalid-env`, `invalid-inline-limit`, `invalid-encoding`, `invalid-stdin`, `conflicting-stdin`, `invalid-stdin-file`, `invalid-stdout-file`, `invalid-stderr-file`, `duplicate-path`, `session-stopped`, or `spawn-failed`. |
| `hint` | Most failures | An actionable explanation of the failure. |
| `path` | File validation failures | The offending input or output path, resolved where possible. |
| `code` | Spawn and file-access failures | The OS/Node error code (for example `ENOENT`), or `unknown`. |
| `message` | Spawn failure | The error message from `spawn`. |
| `stream_errors` | When stream I/O fails or capture may be incomplete | Semicolon-joined notices. A successful process exit can still have capture errors, so check this field alongside `exit`. |
| `stdout_encoding` | After launch | Canonical decoder label for stdout. |
| `stdout_fallback` | After launch | True when stdout used the fallback decoder. |
| `stderr_encoding` | After launch | Canonical decoder label for stderr. |
| `stderr_fallback` | After launch | True when stderr used the fallback decoder. |
| `stdout` | Every call (in structured `output`) | Decoded stdout (up to `inline_limit` bytes, measured before decoding); empty string on pre-spawn failures. |
| `stderr` | Every call (in structured `output`) | Decoded stderr (up to `inline_limit` bytes, measured before decoding); empty string on pre-spawn failures. |

The full report shows `(empty)` for an empty stream. CR/LF in text field
values are escaped as `\r`/`\n`, so a value cannot forge extra lines.

### Input

| Input | Contract |
| --- | --- |
| `argv` | Command name or executable path, then arguments, one element per argument. Elements pass through verbatim: no quoting, expansion or globbing. A **relative** `argv[0]` (e.g. `./bin/tool`) is resolved against `cwd`, not the server's working directory. |
| `cwd` | Working directory; relative paths resolve against the session directory; defaults to it. |
| `env` | Optional object of environment variable overrides merged onto the inherited environment. The effective `PATH` also governs executable lookup and npm's Node interpreter. |
| `stdin` | Inline UTF-8 text delivered to the process's stdin. Mutually exclusive with `stdin_file`. |
| `stdin_file` | Raw bytes become the process's stdin — for payloads too large or binary for `stdin`/argv. |
| `stdout_file` / `stderr_file` | Raw bytes, unencoded by any console codepage (byte-exact). The limit applies only to inline previews. |
| `timeout_ms` | Kill the process after this long (default 120000). Stopping the session also kills it. |
| `encoding` | Preview decoder for both streams. Default `auto` prefers UTF-8. An explicit label bypasses fallback. |
| `fallback_encoding` | Per-call fallback label overriding `options.fallbackEncoding`. Disabled by default. |
| `inline_limit` | Optional byte limit per stream, overriding the plugin default. See [Inline output](#inline-output). |
| `verbose` | Boolean, defaults to `false`. Set to `true` for the full text report. |

Capture files are opened after a successful launch. If opening a capture then
fails, the report includes the stream error and the command's own exit status.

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

- The **command line as you wrote it** is a permission resource, with unsafe
  elements JSON-quoted. A rule such as `playwright-cli *` matches that resource.
  OpenCode also checks the resolved command (including npm entry points) and
  a `proc_exec` resource combining both commands with the working directory.
  A rule allowing only the original command may still prompt for these resources.
- "Allow always" can save those resources for default launches. Explicit working
  directories, environment overrides, stdin and file redirections disable saving
  and require a separate context check. Environment values and inline stdin are
  omitted from that check. Wildcards (`*` or `?`) in any resource disable saving.
- `proc_exec` checks `cwd`, `stdin_file`, `*_file`, and a **path-shaped
  `argv[0]`** for `external_directory` before checking `shell` permission. For
  a bare command, it also checks the executable when `env` overrides `PATH`.
  Paths within the session directory or its verified local checkout are internal.
  Each external working directory or file parent is checked as a separate
  directory resource ending in `/*`. Metadata retains the individual paths.
  The `allow *` base policy means this only prompts when you configured a rule.
- With `shell: false`, there are no compound commands or subcommands for a
  shell scanner to extract.

## Name resolution

**Path-shaped `argv[0]`** (anything containing `/` or `\`) short-circuits: it
is used as written, with relative paths resolved against `cwd`. Pointing it at
a `.cmd`/`.bat`/`.ps1` shell shim fails with a clear error suggesting the bare
name or the real executable.

Bare names are resolved in this order:

1. **Local `node_modules` bin** — searched upward from `cwd` (closer directories
   win), using `node_modules/.bin` as a fast presence filter when present.
2. **Global npm package bin** — mapped from the `bin` fields of packages under
   the npm prefix (`%APPDATA%\npm` by default; override with the plugin option
   `npmPrefix` in the config's object form), including symlinked packages. npm's
   Windows shim rule is followed: an `.exe` bin target launches directly, any
   other target launches through `node`. On POSIX, executable script targets
   keep their own shebang and launch directly; non-executable files are ignored
   on PATH. On a name collision the higher semver version wins (prereleases sort
   below releases), and a launchable bin always wins over one whose target is a
   shell script.
3. **PATH** — searched for a real executable (`.exe`/`.com` on Windows; the
   executable bit is checked on POSIX).
4. **Bundled Node `node_modules` bin** — packages installed alongside the `node`
   executable on PATH (such as `npm` and `npx` on Windows).

PATH lookup uses the per-call environment and resolves relative entries against
`cwd`. On Windows, `Path` and `PATH` are equivalent. Set `PATH` to an empty
string to skip PATH lookup. Project and global npm bins still use the standard
lookup order, but bins that require Node need it on the effective PATH.

Bare names that already carry an extension (`node.exe`, `powershell.exe`,
`tool.cmd`) are probed verbatim on PATH rather than having a second extension
appended; quoted Windows `PATH` entries are handled too. A bare name ending in
`.cmd`/`.bat`/`.ps1` is rejected with an explicit `shell-shim` error, since it
cannot be launched without a shell — run it through its interpreter instead.

A name that resolves to nothing fails with an explicit error naming what was
checked (PATH and the npm prefix). The bin map is rebuilt on every call, so a
fresh global npm install is picked up immediately — no config save or restart
needed. On POSIX there is no default npm prefix; global npm bins are real
executables on PATH and resolve through step 3.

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
  parent-PID chain). Windows gives `taskkill` up to one second before killing
  the direct child as a fallback. Use `killed` to identify cancellation because
  Windows can report a numeric exit code. Processes that escape the group/job (`setsid()`, a job
  breakaway, or a reparented orphan) are not killed. **Normal completion does
  not kill descendants**, so a process the child deliberately left running is
  preserved. Any descendant still holding the stdio pipes open — including
  after a normal exit — is bounded by the 2 s exit grace: the tool tears down
  the pipes after `'exit'` and returns the real exit code or signal. `stream_errors`
  names pipes that were still open when the grace period expired.
- `detached: true` on POSIX calls `setsid()`, so the child has no controlling
  terminal. Tools that read `/dev/tty` are affected (they already have piped
  stdio here).
- Output files pointing at directories are rejected before the process is
  launched; `stdin_file`, `stdout_file` and `stderr_file` must all name distinct
  files.
- Inline output is truncated (32 KiB per stream by default) and decoded as described under [Output encoding](#output-encoding).
  The `*_file` outputs preserve captured bytes. If a writer stalls while
  flushing, `stream_errors` reports the incomplete capture.
- On Windows, npm entries other than executables and recognized shell shims
  are passed to Node. Incompatible scripts may fail at runtime.
- `external_directory` uses OpenCode's current checkout when the session and
  plugin instance refer to the same verified local location. If checkout
  metadata is unavailable or the locations differ, it uses the session
  directory alone. Sibling worktrees and nested directories with their own
  `.git` file or directory remain external. An intervening `.git` marker between
  the reported checkout and the session also disables checkout expansion.
