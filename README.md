# opencode-proc-exec-plugin

OpenCode plugin for running a program with an argument array. Each argument
is a JSON string, so JavaScript expressions, CSS selectors, quotes, dollar
signs, and multilingual text can pass directly to the program.

On Windows, shell quoting and npm command wrappers can change a selector
before Playwright sees it. A quoting mistake can then look like a missing
element. `proc_exec` launches the program with `shell: false`.

## Why this plugin?

- **Literal arguments** — escape strings once for JSON. The shell never expands them.
- **Windows npm support** — use the bare command name to launch an installed
  package entry point directly, bypassing its PowerShell and batch wrappers.
- **Readable output** — preview up to 32 KiB per stream by default. Configure
  a legacy code page for programs that write non-UTF-8 text.
- **Raw file capture** — save the original bytes separately from the previews.
- **Native OpenCode permissions** — before launch, `proc_exec` checks the
  requested and resolved commands and launch context against `shell` rules.
  It follows symlinks when checking paths against `external_directory` rules.
- **Zero runtime dependencies** — uses only built-in runtime APIs
  (`node:child_process`, `node:fs`, `node:path`, and `TextDecoder`) alongside
  `@opencode/plugin`, its only package dependency.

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

### From GitHub

Replace `<owner>` with the GitHub account or organization that owns this repository.

```sh
opencode plugin add github:<owner>/opencode-plugin-proc-exec
```

Check `opencode plugin list`, then ask OpenCode to call `proc_exec` with
`{"argv":["node","--version"]}`. With Node on PATH, expect the version on
stdout and `exit=0`.

### From a local checkout

Choose one of the [OpenCode plugin installation methods](https://opencode.ai/docs/plugins/).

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
| `verbose` | Defaults to `false`. Set to `true` for the full text report. [Code Mode](#code-mode) returns the same structured fields either way. |

Capture files are opened after a successful launch. If opening a capture then
fails, the report includes the stream error and the command's own exit status.

All file paths must resolve to **distinct** files: `createWriteStream`
truncates on open, so reusing a path for stdin and an output (or for both
outputs) would silently destroy data and is rejected with `duplicate-path`.
On Windows and macOS this check also rejects paths differing only in case,
even on case-sensitive volumes.
Output writes respect backpressure, so large payloads stream to disk instead
of buffering in memory.

There are no pipes, redirection, globs or variable expansion — by design. When
shell logic is needed, write it to a script file and launch the script
(e.g. `powershell -NoProfile -File <script>`).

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

## Code Mode

OpenCode agents can call `proc_exec` through `execute` and work with the
structured result in JavaScript. For example, an agent can filter a
Playwright CLI snapshot for buttons and return only the matching lines
to the model.

| Call path | Default result | With `verbose: true` |
| --- | --- | --- |
| Code Mode via `execute` | Structured `output` object | Same fields |
| Direct tool call | Compact `content` text | Full diagnostic report |

If the agent's permissions deny `execute` for resource `*`, OpenCode
disables Code Mode and lists `proc_exec` as a direct tool automatically.
Both paths enforce the plugin's [shell and external directory permissions](#permissions).
See [OpenCode's tool documentation](https://opencode.ai/docs/tools/#execute).

## Understanding results

Start with `error`, then check `killed` and `exit`. A nonzero exit code
means the program ran and reported failure. If you need a complete capture,
also check `stream_errors`, even when `exit=0`.

### Result flow

```mermaid
flowchart TD
    A[proc_exec] --> B{Inputs and command valid?}
    B -->|No| E[Error report: error, hint if available]
    B -->|Yes| C{Permissions granted?}
    C -->|No| P[OpenCode permission rejection]
    C -->|Yes| D{Process started?}
    D -->|No| E
    D -->|Yes| F[Execution result: exit, killed, duration_ms]
    F --> G[Stream previews, byte counts and encoding]
    G --> H[File paths and stream warnings when applicable]
```

OpenCode handles permission rejections directly. If the session stops before
launch, the tool returns `error=session-stopped`. After launch, check
`killed` for `session-stop` or `timeout`. On Windows, either can come with a
numeric exit code.

### Common examples

**Successful command.** A quiet command returns just `exit=0`.

```text
exit=0
--- stdout ---
Hello, world!
```

**Program reported a failure.** The program's diagnostic appears on stderr.

```text
exit=1
--- stderr ---
File not found
```

**Invalid input.** The tool rejected the call before launch.

```text
error=invalid-argv
hint=argv must be a non-empty array of strings
```

**Encoding fallback.** The tool decoded stdout using the configured fallback.

```text
exit=0
stdout_encoding=windows-1251
stdout_fallback=true
--- stdout ---
Привет
```

### Result representations

| Field | Use | Contains |
| --- | --- | --- |
| `content` | Read the result in chat | Compact or verbose text report |
| `metadata` | Inspect execution details | Status, timing, byte counts, encoding, paths and diagnostics when available |
| `output` | Process the result in code | All metadata fields plus `stdout` and `stderr` |

`verbose: true` expands only `content`. It includes all available metadata
and both stream sections, with `(empty)` for an empty preview. The report
escapes line breaks in metadata values as `\r` and `\n`.

## Report fields

### Execution details

After launch, the tool reports how the process ran and ended. A launch
failure may also include the command, resolution details or attempted path.

| Field | Description |
| --- | --- |
| `command` | Rendered argument list. Resolution and spawn errors show only `argv[0]`. |
| `resolved` | How the tool found the executable, such as `PATH`, an npm entry or an explicit path. |
| `cwd` | Resolved working directory, or the attempted directory for `invalid-cwd`. |
| `exit` | Numeric exit code, signal name such as `SIGKILL`, or `unknown` if neither is available. |
| `killed` | `none`, `timeout` or `session-stop`. See [Limits](#limits). |
| `duration_ms` | Elapsed milliseconds from spawn until the tool prepares the result. |

### Output

Every structured `output` includes both previews. They are empty strings
on pre-launch failures. After launch, counters include bytes beyond the
[preview limit](#inline-output).

| Field | Description |
| --- | --- |
| `stdout` | Decoded standard output preview. |
| `stderr` | Decoded standard error preview. |
| `stdout_bytes` | Total bytes received on stdout. |
| `stderr_bytes` | Total bytes received on stderr. |
| `inline_limit` | Effective limit in bytes per stream, applied before decoding. |
| `inline_truncated` | `yes` if either stream exceeded the limit, otherwise `no`. |

### Encoding

After launch, each preview reports its own [decoder](#output-encoding).

| Field | Description |
| --- | --- |
| `stdout_encoding` | Canonical encoding label for stdout. |
| `stderr_encoding` | Canonical encoding label for stderr. |
| `stdout_fallback` | `true` if stdout required the fallback decoder. |
| `stderr_fallback` | `true` if stderr required the fallback decoder. |

### File capture

Paths appear when the corresponding file is used. A stream warning can
also occur without a capture file, for example if a pipe stays open.

| Field | Description |
| --- | --- |
| `stdin` | Absolute path of the file supplied through `stdin_file`. |
| `stdout_file` | Absolute path of the raw stdout capture. |
| `stderr_file` | Absolute path of the raw stderr capture. |
| `stream_errors` | Stream failures or incomplete capture warnings, separated by semicolons. |

### Errors and diagnostics

The tool includes the available details when it cannot launch a command.

| Field | Description |
| --- | --- |
| `error` | Machine-readable failure identifier. |
| `hint` | Explanation or suggested corrective action. |
| `path` | File involved in a validation failure. |
| `code` | OS or runtime error code, such as `ENOENT`. |
| `message` | Underlying error message. |

#### Error codes

| Category | Codes |
| --- | --- |
| Arguments | `invalid-argv`, `empty-command` |
| Resolution | `not-found`, `shell-shim` |
| Environment | `invalid-cwd`, `invalid-env` |
| Configuration | `invalid-inline-limit`, `invalid-encoding` |
| Input | `invalid-stdin`, `conflicting-stdin`, `invalid-stdin-file` |
| Output | `invalid-stdout-file`, `invalid-stderr-file` |
| File conflicts | `duplicate-path` |
| Launch | `spawn-failed`, `session-stopped` |

### Full structured output example

The same command that printed `Hello, world!` above could return this
`output` object.

```json
{
  "command": "node hello.js",
  "resolved": "PATH",
  "cwd": "C:\\projects\\demo",
  "exit": 0,
  "killed": "none",
  "duration_ms": 86,
  "stdout_bytes": 13,
  "stderr_bytes": 0,
  "inline_limit": 32768,
  "inline_truncated": "no",
  "stdout_encoding": "utf-8",
  "stderr_encoding": "utf-8",
  "stdout_fallback": false,
  "stderr_fallback": false,
  "stdout": "Hello, world!",
  "stderr": ""
}
```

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
  a bare command, it checks the resolved npm entry point (including linked
  and ancestor packages) and the executable when `env` overrides `PATH`.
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

## Test

Run the suite from the repository root with OpenCode's bundled Bun to test
the same runtime that hosts the plugin. Replace the example path with the
native OpenCode executable. Keep Node.js 20 or newer on `PATH` for tests
that launch Node and npm packages. The suite uses a local stand-in for
`@opencode/plugin`, so you can skip dependency installation.

**PowerShell**

```powershell
$previous = $env:BUN_BE_BUN
try {
    $env:BUN_BE_BUN = "1"
    & "C:\path\to\opencode.exe" test
} finally {
    $env:BUN_BE_BUN = $previous
}
```

**Linux and macOS**

```sh
BUN_BE_BUN=1 /path/to/opencode test
```

You can also run the same suite with standalone Bun or Node.js.

```sh
# Standalone Bun
bun test

# Node.js
npm test
```

The suite covers executable resolution, permissions, output decoding,
file capture and cancellation. Run it on both Windows and a POSIX host
to exercise each platform's process-tree cleanup end to end.

## Authorship & License

All code in this repository was AI-generated.

Released under the [BSD Zero Clause License (`0BSD`)](LICENSE).
