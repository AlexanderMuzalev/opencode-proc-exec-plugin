// proc-exec tool: launches processes with an argument array
// (child_process.spawn, shell:false) so every argv element — quotes,
// backslashes, $, backticks, `;`, newlines, tabs, JSON, CSS selectors,
// JavaScript, non-ASCII text — reaches the executable verbatim. There is no
// shell boundary to corrupt them, and malformed input fails at JSON parse
// time instead of surfacing later as a misleading downstream error.
//
// This module deliberately does not import @opencode/plugin so the tool logic
// can be unit-tested with a plain context object. index.js is the thin plugin
// entry that registers createTool() through ctx.tool.transform.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCommand } from "./resolver.js";

export const INLINE_LIMIT = 32 * 1024; // default bytes kept inline per stream
export const MAX_INLINE_LIMIT = 1024 * 1024;
const inlineLimitSchema = { type: "integer", minimum: 0, maximum: MAX_INLINE_LIMIT };
const foldPathCase = process.platform === "win32" || process.platform === "darwin";

function validInlineLimit(value) {
    return Number.isInteger(value) && value >= 0 && value <= MAX_INLINE_LIMIT;
}

export const DEFAULT_TIMEOUT_MS = 120_000;
export const MAX_TIMEOUT_MS = 2_147_483_647;
export const FLUSH_GRACE_MS = 5_000; // safety net so a stuck output file never hangs the tool
export const EXIT_GRACE_MS = 2_000; // cap the wait for stdio EOF once the direct child has exited
export const PROGRESS_INTERVAL_MS = 250; // throttle live progress updates to the host UI

const DESCRIPTION = [
    "Run a single executable with an argument array (no shell parsing).",
    "",
    "Prefer proc_exec for Playwright CLI, npm tools, and arguments containing",
    "JavaScript, CSS selectors, JSON, regular expressions, quotes, dollar signs,",
    "newlines, or non-ASCII text. Use the shell tool for pipelines, built-ins,",
    "globbing, or variable expansion.",
    "",
    "Put the executable first, then one string per argument. Use JSON escaping",
    "only. Skip shell wrappers and extra quotes. Use bare npm names such as",
    "playwright-cli. Relative executable paths resolve against cwd. Relative",
    "stdin_file, stdout_file, and stderr_file paths use the session directory.",
    "",
    "Examples",
    JSON.stringify({ argv: ["playwright-cli", "eval", "() => document.title"] }),
    JSON.stringify({ argv: ["node", "-e", "console.log('Привет, мир!')"] }),
    "",
    "Use stdin for multiline text or stdin_file for large or binary input.",
    "Each output preview defaults to 32 KiB. Increase inline_limit for longer",
    "previews or use stdout_file and stderr_file to capture the original bytes.",
    "For legacy output, set fallback_encoding to try UTF-8 first or encoding",
    "to force a known encoding.",
    "",
    "Check error for launch failures. After launch, check killed and exit.",
    "A nonzero exit means the program ran and reported failure. Check",
    "inline_truncated and stream_errors before relying on complete output.",
    "Set verbose=true for diagnostics. Both modes return structured",
    "`output` and metadata. OpenCode shell and external_directory permissions apply.",
].join("\n");

const INPUT = {
    type: "object",
    properties: {
        argv: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description:
                "Executable name or path followed by individual arguments. Pass literal values without " +
                "shell quoting. Bare npm names resolve to package entry points.",
        },
        cwd: {
            type: "string",
            description:
                "Working directory and starting point for local npm lookup. Defaults to the session " +
                "directory, which also anchors relative cwd values.",
        },
        env: {
            type: "object",
            additionalProperties: { type: "string" },
            description:
                "String overrides merged into the inherited environment. PATH controls executable and Node " +
                "lookup. Keys must be nonempty and exclude '=' and NUL.",
        },
        stdin: {
            type: "string",
            description:
                "UTF-8 text for programs that read stdin. Useful for multiline input. Choose either stdin " +
                "or stdin_file.",
        },
        stdin_file: {
            type: "string",
            description:
                "Read raw bytes from this file for large or binary input. Relative to the session " +
                "directory. Mutually exclusive with stdin.",
        },
        stdout_file: {
            type: "string",
            description:
                "Capture raw stdout regardless of inline_limit. Existing files are truncated after launch. " +
                "Relative to the session directory. Use a distinct file for each stream.",
        },
        stderr_file: {
            type: "string",
            description:
                "Capture raw stderr regardless of inline_limit. Existing files are truncated after launch. " +
                "Relative to the session directory. Use a distinct file for each stream.",
        },
        timeout_ms: {
            type: "number",
            minimum: 1,
            description:
                `Milliseconds before process tree termination. Defaults to ${DEFAULT_TIMEOUT_MS}, capped ` +
                `at ${MAX_TIMEOUT_MS}. Session stop also triggers termination. Windows descendant cleanup ` +
                "is best effort.",
        },
        encoding: {
            type: "string",
            description:
                "Preview decoder for both streams. Default auto tries UTF-8 first. An explicit label such " +
                "as windows-1251 or utf-8 overrides fallback_encoding.",
        },
        fallback_encoding: {
            type: "string",
            description:
                "In auto mode, use this decoder only for streams with invalid UTF-8 previews. Overrides " +
                "the plugin fallback. Examples include windows-1251 and ibm866.",
        },
        inline_limit: {
            ...inlineLimitSchema,
            description:
                `Preview bytes per stream from 0 to ${MAX_INLINE_LIMIT}. Defaults to the plugin setting ` +
                `(initially ${INLINE_LIMIT}). Zero hides both previews while retaining byte counts and ` +
                "file capture.",
        },
        verbose: {
            type: "boolean",
            description:
                "Set true to diagnose command resolution, timing, and byte counts in the text report. " +
                "Defaults to false. Structured results are identical in both modes.",
        },
    },
    required: ["argv"],
    additionalProperties: false,
};

// Formal output contract. Tool.Result.output, metadata and the rendered
// `content` all draw from this one field set; each call returns a subset.
// Declared on the tool as `output` so callers see the shape up front.
export const OUTPUT = {
    type: "object",
    additionalProperties: false,
    properties: {
        error: { type: "string", description: "Failure code for a pre-spawn or spawn failure" },
        hint: { type: "string", description: "Actionable explanation for a failure" },
        command: { type: "string", description: "The command line as written, unambiguously rendered" },
        resolved: { type: "string", description: "How argv[0] was resolved" },
        cwd: { type: "string", description: "Resolved working directory" },
        exit: { type: ["number", "string"], description: "Exit code, or signal name when killed" },
        killed: {
            type: "string",
            enum: ["none", "timeout", "session-stop"],
            description: "Why the process ended",
        },
        duration_ms: { type: "number", description: "Wall-clock duration of the call" },
        stdout_bytes: { type: "number", description: "Total stdout bytes produced" },
        stderr_bytes: { type: "number", description: "Total stderr bytes produced" },
        inline_limit: { ...inlineLimitSchema, description: "Effective inline byte limit per stream" },
        inline_truncated: {
            type: "string",
            enum: ["yes", "no"],
            description: "Whether either stream exceeded inline_limit",
        },
        stdin: { type: "string", description: "Absolute path of the stdin file" },
        stdout_file: { type: "string", description: "Absolute path of the stdout file" },
        stderr_file: { type: "string", description: "Absolute path of the stderr file" },
        path: { type: "string", description: "File path involved in a validation failure" },
        code: { type: ["string", "number"], description: "OS or Node error code" },
        message: { type: "string", description: "Error message" },
        stream_errors: { type: "string", description: "Semicolon-joined stream failures and incomplete capture notices" },
        stdout_encoding: { type: "string", description: "Decoder used for stdout" },
        stderr_encoding: { type: "string", description: "Decoder used for stderr" },
        stdout_fallback: { type: "boolean", description: "Used fallback decoding for stdout" },
        stderr_fallback: { type: "boolean", description: "Used fallback decoding for stderr" },
        stdout: { type: "string", description: "Decoded stdout preview capped at inline_limit input bytes" },
        stderr: { type: "string", description: "Decoded stderr preview capped at inline_limit input bytes" },
    },
};

// Field values are user/argv-derived. Without escaping, a value containing a
// newline can forge extra `key=value` lines or even a `--- stdout ---` marker.
export function escapeField(v) {
    return String(v).replace(/\r/g, "\\r").replace(/\n/g, "\\n");
}

const COMPACT_REPORT_FIELDS = new Set([
    "exit", "error", "hint", "path", "code", "message",
    "stdout_file", "stderr_file", "stream_errors",
]);

// Verbosity changes the text report. Both formats use the same structured data.
export function renderReport(fields, streams, verbose = false) {
    const metadata = { ...fields };
    if (streams.streamErrors.length > 0) {
        metadata.stream_errors = streams.streamErrors.join("; ");
    }
    const lines = [];
    for (const [key, value] of Object.entries(metadata)) {
        if (verbose || COMPACT_REPORT_FIELDS.has(key) ||
            (key.endsWith("_encoding") && value !== "utf-8") ||
            (key.endsWith("_fallback") && value === true) ||
            (key === "cwd" && fields.error === "invalid-cwd") ||
            (key === "killed" && value !== "none") ||
            (key === "inline_truncated" && value === "yes")) {
            lines.push(`${key}=${escapeField(value)}`);
        }
    }
    for (const [name, stream] of [["stdout", streams.stdout], ["stderr", streams.stderr]]) {
        if (verbose || stream !== "") lines.push(`--- ${name} ---`, stream || "(empty)");
    }
    const output = { ...metadata, stdout: streams.stdout, stderr: streams.stderr };
    return { content: lines.join("\n"), metadata, output };
}
export function canonicalEncoding(label) {
    if (typeof label !== "string") return null;
    try {
        return new TextDecoder(label).encoding;
    } catch {
        return null;
    }
}

// Decode a fresh snapshot each time. Streaming mode defers an incomplete
// trailing character while still rejecting malformed bytes inside the prefix.
export function decodePreview(bytes, partial, encoding = "auto", fallback = null) {
    const options = { stream: partial };
    const primary = encoding === "auto" ? "utf-8" : encoding;
    const tryFallback = encoding === "auto" && fallback && fallback !== "utf-8";
    const decoder = new TextDecoder(primary, { fatal: Boolean(tryFallback) });
    try {
        return { text: decoder.decode(bytes, options), encoding: primary, fallback: false };
    } catch (error) {
        if (!tryFallback || !(error instanceof TypeError)) throw error;
        const text = new TextDecoder(fallback).decode(bytes, options);
        return { text, encoding: fallback, fallback: true };
    }
}

export function decodeInline(buf, truncated = false, limit = INLINE_LIMIT) {
    return decodePreview(buf.subarray(0, limit), truncated || buf.length > limit).text;
}

// Unambiguous, newline-free rendering of the command line used for permission
// rules and prompts. Unsafe elements are JSON-quoted so argument boundaries
// stay visible; wildcard characters in the result opt out of saved approvals.
const SAFE_ARG = /^[A-Za-z0-9_\-./:=@%+,~]+$/;
export function renderCommandLine(argv) {
    return argv
        .map((a) => (SAFE_ARG.test(a) && a !== "" ? a : JSON.stringify(a)))
        .join(" ");
}

export async function sessionLocation(ctx, context) {
    try {
        const session = await ctx.session.get({ sessionID: context.sessionID });
        const location = session?.location;
        if (typeof location?.directory === "string" && location.directory !== "") {
            return { ...location, projectID: session.projectID };
        }
    } catch { /* fall through */ }
    // Keep the launch directory fallback without inferring a session project.
    return { directory: ctx.location?.directory ?? process.cwd() };
}

export function resolveFileInput(baseDir, p) {
    return path.isAbsolute(p) ? path.normalize(p) : path.resolve(baseDir, p);
}

// On Windows, CreateProcess resolves a relative application path against the
// parent process's working directory, not the child's `cwd` option. Resolve
// path-shaped argv[0] explicitly so "./bin/tool" means "bin/tool under cwd"
// rather than "bin/tool under the OpenCode server's cwd".
export function resolveSpawnExe(cwd, exe) {
    return path.isAbsolute(exe) ? path.normalize(exe) : resolveFileInput(cwd, exe);
}

// Resolve existing symlinks, including those in parent directories of an
// output file that does not exist yet. Return null if filesystem state cannot
// be verified; callers must treat that as outside the trusted boundary.
export function resolveRealPath(p) {
    const resolve = (absolute, visited) => {
        let candidate = absolute;
        const remainder = [];
        while (true) {
            try {
                const resolved = fs.realpathSync.native(candidate);
                return path.resolve(resolved, ...remainder);
            } catch (e) {
                if (e.code !== "ENOENT" && e.code !== "ENOTDIR") return null;
                try {
                    if (fs.lstatSync(candidate).isSymbolicLink()) {
                        const linkPath = path.resolve(candidate);
                        if (visited.has(linkPath)) return null;
                        const target = fs.readlinkSync(candidate);
                        const destination = path.resolve(path.dirname(candidate), target, ...remainder);
                        const nextVisited = new Set(visited);
                        nextVisited.add(linkPath);
                        return resolve(destination, nextVisited);
                    }
                } catch (statError) {
                    if (statError.code !== "ENOENT" && statError.code !== "ENOTDIR") return null;
                }
                const parent = path.dirname(candidate);
                if (parent === candidate) return null;
                remainder.unshift(path.basename(candidate));
                candidate = parent;
            }
        }
    };
    return resolve(path.resolve(p), new Set());
}

function isUnder(base, p) {
    const rel = path.relative(base, p);
    return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

// Linked worktrees have a .git file and standalone repositories a .git
// directory. Missing output parents are allowed, unreadable markers are not.
function crossesCheckout(root, directory) {
    for (let dir = directory; path.relative(root, dir) !== ""; dir = path.dirname(dir)) {
        if (dir === path.dirname(dir)) return true;
        try {
            fs.lstatSync(path.join(dir, ".git"));
            return true;
        } catch (e) {
            if (e.code !== "ENOENT") return true;
        }
    }
    return false;
}

function localCheckoutRoot(session, pluginLocation, realSessionDir) {
    const project = pluginLocation?.project;
    // Project IDs can be shared by different checkouts. Use the plugin's
    // checkout metadata only when it describes this exact local location.
    if (!realSessionDir || !session.projectID || project?.id !== session.projectID ||
        session.workspaceID !== undefined || pluginLocation.workspaceID !== undefined ||
        !path.isAbsolute(pluginLocation.directory ?? "") || !path.isAbsolute(project.directory ?? "")) {
        return null;
    }
    const pluginDir = resolveRealPath(pluginLocation.directory);
    if (!pluginDir || path.relative(pluginDir, realSessionDir) !== "") return null;
    const checkout = resolveRealPath(project.directory);
    return checkout && checkout !== path.parse(checkout).root && isUnder(checkout, realSessionDir)
        && !crossesCheckout(checkout, realSessionDir)
        ? checkout
        : null;
}

export function normalizeTimeoutMs(value) {
    if (!Number.isFinite(value) || value <= 0) return DEFAULT_TIMEOUT_MS;
    return Math.max(1, Math.min(Math.floor(value), MAX_TIMEOUT_MS));
}

function mergeEnv(overrides) {
    if (!overrides) return undefined;
    const merged = { ...process.env };
    if (process.platform === "win32") {
        const byUpper = new Map(Object.keys(merged).map((k) => [k.toUpperCase(), k]));
        for (const [k, v] of Object.entries(overrides)) {
            const existing = byUpper.get(k.toUpperCase());
            if (existing && existing !== k) delete merged[existing];
            merged[k] = v;
            byUpper.set(k.toUpperCase(), k);
        }
    } else {
        Object.assign(merged, overrides);
    }
    return merged;
}

// End the output streams and report any that closed early or failed to flush
// before the grace deadline. Stream errors are recorded by the caller.
export function flushAndResolve(outFiles, done, graceMs = FLUSH_GRACE_MS) {
    const pending = new Set(outFiles.filter((o) => !o.stream.destroyed && !o.stream.writableFinished));
    if (pending.size === 0) {
        done([]);
        return;
    }
    const incomplete = [];
    const finish = () => {
        clearTimeout(grace);
        done(incomplete);
    };
    const grace = setTimeout(() => {
        const stalled = [...pending];
        pending.clear();
        for (const file of stalled) {
            incomplete.push({ file, reason: "flush timed out" });
            file.stream.destroy();
        }
        finish();
    }, graceMs);
    grace.unref?.();
    for (const file of pending) {
        const { stream } = file;
        const complete = () => {
            stream.removeListener("finish", complete);
            stream.removeListener("error", complete);
            stream.removeListener("close", onClose);
            if (pending.delete(file) && pending.size === 0) finish();
        };
        const onClose = () => {
            if (pending.has(file) && !stream.writableFinished) {
                incomplete.push({ file, reason: "closed before flush completed" });
            }
            complete();
        };
        stream.once("finish", complete);
        stream.once("error", complete);
        stream.once("close", onClose);
        stream.end();
    }
}

// Kill the whole process tree on timeout/stop. On POSIX the child is spawned
// with `detached: true`, so it leads its own process group and kill(-pid, ...)
// reaches every descendant. Node has no Job Object API on Windows and rejects
// negative pids there, so descendants are swept with `taskkill /T` instead.
// That is best-effort: it is an external binary and walks the parent-PID
// chain, so escaped or reparented processes survive.
// `options` is a test seam for the platform and the two OS entry points.
export function killTree(child, options = {}) {
    const platform = options.platform ?? process.platform;
    const spawnKill = options.spawn ?? spawn;
    const kill = options.kill ?? process.kill;
    const directKill = () => {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
    };
    const pid = child?.pid;
    if (!Number.isInteger(pid) || pid <= 0) {
        // Children injected through the test seam have no pid.
        directKill();
        return;
    }
    if (platform !== "win32") {
        // An empty group's pgid may have been reused; never signal a stranger.
        if (child.exitCode == null && child.signalCode == null) {
            try { kill(-pid, "SIGKILL"); } catch { /* fall through */ }
        }
        // Belt and braces: a child that escaped its own group is still killed.
        directKill();
        return;
    }
    // /T needs a live root while it enumerates. Never pass an exited
    // child's potentially reused PID to taskkill.
    if (child.exitCode != null || child.signalCode != null) return;
    try {
        const killer = spawnKill("taskkill", ["/T", "/F", "/PID", String(pid)], {
            stdio: "ignore",
            windowsHide: true,
            shell: false,
        });
        let finished = false;
        const fallback = () => {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            if (child.exitCode == null && child.signalCode == null) directKill();
        };
        const deadline = setTimeout(() => {
            fallback();
            try { killer.kill(); } catch { /* already gone */ }
        }, 1000);
        deadline.unref?.();
        killer.once("error", fallback);
        killer.once("exit", fallback);
    } catch {
        directKill();
    }
}

// `options` is an internal test seam: it lets the suite inject a child-process
// stand-in, a short exit grace and a tree-kill spy so the post-exit safety net
// can be driven deterministically. In production the real spawn, killTree and
// EXIT_GRACE_MS are used.
export function createTool(ctx, getShimMap, options = {}) {
    const { inlineLimit: defaultLimit = INLINE_LIMIT } = ctx.options ?? {};
    const configuredFallback = ctx.options?.fallbackEncoding;
    const defaultFallback = canonicalEncoding(configuredFallback);
    if (configuredFallback !== undefined && !defaultFallback) {
        throw new RangeError("proc_exec: fallbackEncoding must be a supported TextDecoder label");
    }
    if (!validInlineLimit(defaultLimit)) {
        throw new RangeError(`proc_exec: inlineLimit must be an integer from 0 to ${MAX_INLINE_LIMIT}`);
    }
    const spawnProcess = options.spawn ?? spawn;
    const exitGraceMs = options.exitGraceMs ?? EXIT_GRACE_MS;
    const killTreeProcess = options.killTree ?? killTree;
    return {
        name: "proc_exec",
        description: DESCRIPTION,
        input: INPUT,
        output: OUTPUT,
        options: { codemode: true },
        execute: async (input, context) => {
            const verbose = input?.verbose === true;
            const reply = (fields) => renderReport(fields, { stdout: "", stderr: "", streamErrors: [] }, verbose);
            const stopped = () => reply({ error: "session-stopped", killed: "session-stop" });
            if (context.signal?.aborted) return stopped();
            const argv = Array.isArray(input?.argv) ? input.argv : null;
            if (argv === null || argv.length === 0 || argv.some((a) => typeof a !== "string")) {
                return reply({ error: "invalid-argv", hint: "argv must be a non-empty array of strings" });
            }

            const { inline_limit: limit = defaultLimit } = input;
            if (!validInlineLimit(limit)) {
                return reply({
                    error: "invalid-inline-limit",
                    hint: `inline_limit must be an integer from 0 to ${MAX_INLINE_LIMIT}`,
                });
            }
            const { encoding: requested = "auto", fallback_encoding: override } = input;
            const encoding = requested === "auto" ? requested : canonicalEncoding(requested);
            const fallback = override === undefined ? defaultFallback : canonicalEncoding(override);
            if (!encoding || (override !== undefined && !fallback)) {
                const field = !encoding ? "encoding" : "fallback_encoding";
                return reply({ error: "invalid-encoding", hint: `${field} must be a supported TextDecoder label` });
            }
            const location = await sessionLocation(ctx, context);
            const baseDir = location.directory;
            if (context.signal?.aborted) return stopped();
            const cwdInput = typeof input?.cwd === "string" && input.cwd !== "" ? input.cwd : null;
            let cwd = cwdInput ? resolveFileInput(baseDir, cwdInput) : baseDir;
            try {
                if (!fs.statSync(cwd).isDirectory()) throw new Error("not a directory");
            } catch {
                return reply({ error: "invalid-cwd", cwd, hint: "cwd does not exist or is not a directory" });
            }
            cwd = resolveRealPath(cwd);
            if (!cwd) {
                return reply({ error: "invalid-cwd", cwd: cwdInput ?? baseDir, hint: "cwd could not be resolved" });
            }

            let envOverrides = null;
            if (input?.env !== undefined) {
                const rawEnv = input.env;
                const isPlainObject = rawEnv !== null && typeof rawEnv === "object" && !Array.isArray(rawEnv);
                if (!isPlainObject) {
                    return reply({ error: "invalid-env", hint: "env must be an object mapping variable names to string values" });
                }
                for (const [k, v] of Object.entries(rawEnv)) {
                    if (k === "" || k.includes("=") || k.includes("\0") || typeof v !== "string") {
                        return reply({
                            error: "invalid-env",
                            hint: "env keys must be non-empty strings without '=' or NUL, and values must be strings",
                        });
                    }
                }
                envOverrides = rawEnv;
            }
            const spawnEnv = mergeEnv(envOverrides);
            const pathKey = (key) => (process.platform === "win32" ? key.toUpperCase() : key) === "PATH";
            const overridesPath = Object.keys(envOverrides ?? {}).some(pathKey);
            const pathValue = Object.entries(spawnEnv ?? process.env).find(([key]) => pathKey(key))?.[1] ?? "";
            const res = resolveCommand(argv[0], getShimMap, { cwd, pathValue });
            if (res.error) {
                return reply({
                    error: res.error,
                    command: argv[0],
                    ...(res.code ? { code: res.code } : {}),
                    ...(res.message ? { message: res.message } : {}),
                    ...(res.hint ? { hint: res.hint } : {}),
                });
            }

            const explicitExe = res.via === "explicit path";
            const spawnExe = explicitExe ? resolveSpawnExe(cwd, res.exe) : res.exe;
            const spawnArgs = [...res.args, ...argv.slice(1)];
            const lookupWithOverride = overridesPath && !explicitExe;

            let inlineStdin = null;
            if (input?.stdin !== undefined) {
                if (typeof input.stdin !== "string") {
                    return reply({ error: "invalid-stdin", hint: "stdin must be a string" });
                }
                inlineStdin = input.stdin;
            }

            const hasStdinFile = typeof input?.stdin_file === "string" && input.stdin_file !== "";
            if (inlineStdin !== null && hasStdinFile) {
                return reply({ error: "conflicting-stdin", hint: "specify either stdin or stdin_file, not both" });
            }

            let stdinAbs = null;
            if (hasStdinFile) {
                stdinAbs = resolveFileInput(baseDir, input.stdin_file);
                try {
                    if (!fs.statSync(stdinAbs).isFile()) throw new Error("not a file");
                } catch {
                    return reply({ error: "invalid-stdin-file", path: stdinAbs, hint: "stdin_file does not exist or is not a file" });
                }
                stdinAbs = resolveRealPath(stdinAbs);
                if (!stdinAbs) {
                    return reply({ error: "invalid-stdin-file", path: input.stdin_file, hint: "stdin_file could not be resolved" });
                }
            }

            const outPaths = [];
            for (const [field, label] of [["stdout_file", "stdout"], ["stderr_file", "stderr"]]) {
                const p = input?.[field];
                if (typeof p !== "string" || p === "") continue;
                const abs = resolveRealPath(resolveFileInput(baseDir, p));
                if (!abs) {
                    return reply({ error: `invalid-${label}-file`, path: p, hint: "output path could not be resolved" });
                }
                // createWriteStream() opens asynchronously. Reject existing
                // non-regular targets up front: FIFOs and device/socket nodes
                // are not output files and may block or have unintended effects.
                try {
                    const stat = fs.statSync(abs);
                    if (!stat.isFile()) {
                        const hint = stat.isDirectory()
                            ? `${field} points at a directory, not a file`
                            : `${field} points at a non-regular file`;
                        return reply({
                            error: `invalid-${label}-file`,
                            path: abs,
                            hint,
                        });
                    }
                } catch (e) {
                    if (e.code !== "ENOENT" && e.code !== "ENOTDIR") {
                        return reply({ error: `invalid-${label}-file`, path: abs, code: e.code ?? "unknown" });
                    }
                }
                outPaths.push({ label, abs });
            }

            // Reject aliasing before any stream is opened. createWriteStream
            // truncates on open, so a shared path would destroy stdin or the
            // other stream's output.
            const allPaths = [
                ...(stdinAbs !== null ? [{ label: "stdin_file", abs: stdinAbs }] : []),
                ...outPaths,
            ];
            const seen = new Map();
            for (const item of allPaths) {
                const keys = [];
                const real = resolveRealPath(item.abs);
                const normalized = real ?? path.resolve(item.abs);
                // Missing outputs have no inode yet. Reject case-only aliases
                // conservatively on platforms with case-insensitive defaults.
                keys.push(`path:${foldPathCase ? normalized.toLowerCase() : normalized}`);
                try {
                    const stat = fs.statSync(item.abs);
                    // inode identity catches hard links, which realpath alone
                    // cannot distinguish from separate files.
                    if (stat.isFile() && stat.ino !== 0) keys.push(`inode:${stat.dev}:${stat.ino}`);
                } catch { /* a not-yet-created output is checked by its path */ }
                const duplicate = keys.find((key) => seen.has(key));
                if (duplicate) {
                    return reply({
                        error: "duplicate-path",
                        path: item.abs,
                        hint: `${seen.get(duplicate)} and ${item.label} resolve to the same file; use distinct paths`,
                    });
                }
                for (const key of keys) seen.set(key, item.label);
            }

            const source = { type: "tool", messageID: context.messageID, id: context.id };

            // Same gating as the built-in shell tool: check external
            // directories first, then the shell action. The base `allow *`
            // policy means this only prompts when the user configured a rule.
            const realBaseDir = resolveRealPath(baseDir);
            const boundary = localCheckoutRoot(location, ctx.location, realBaseDir) ?? realBaseDir;
            // npm can resolve through an ancestor directory or a linked package.
            // Check the package entry itself, even when Node launches it.
            const targets = new Set();
            if (explicitExe || lookupWithOverride) targets.add(spawnExe);
            if (res.binTarget) targets.add(res.binTarget);
            const paths = [];
            const checkPath = (p, directory) => {
                if (!boundary || !isUnder(boundary, p) || crossesCheckout(boundary, directory)) {
                    paths.push(p);
                }
            };
            checkPath(cwd, cwd);
            for (const target of targets) {
                const real = resolveRealPath(target);
                if (real) checkPath(real, path.dirname(real));
                else paths.push(target);
            }
            for (const { abs } of allPaths) checkPath(abs, path.dirname(abs));
            if (paths.length > 0) {
                const directories = paths.map((p) => path.join(p === cwd ? cwd : path.dirname(p), "*"));
                await ctx.permission.assert({
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source,
                    action: "external_directory",
                    resources: [...new Set(directories)],
                    save: [],
                    metadata: { paths },
                });
                if (context.signal?.aborted) return stopped();
            }

            // Check both command forms, and bind saved approvals to their
            // combination and cwd. An override needs a distinct resource even
            // when an earlier call already saved both command forms.
            // Rejections surface as Tool.Error; let them propagate. Everything
            // below this point has filesystem side effects.
            const commandLine = renderCommandLine(argv);
            const launched = renderCommandLine([spawnExe, ...spawnArgs]);
            const envKeys = Object.keys(envOverrides ?? {});
            const custom = Boolean(cwdInput || envKeys.length || inlineStdin !== null || allPaths.length);
            // Keep environment values and inline input out of permission logs.
            const launch = {
                cwd, command: commandLine, target: launched,
                ...(custom ? { custom: true, envKeys, inlineStdin: inlineStdin !== null, files: allPaths } : {}),
            };
            const resources = [...new Set([commandLine, launched, `proc_exec ${JSON.stringify(launch)}`])];
            await ctx.permission.assert({
                sessionID: context.sessionID,
                agent: context.agent,
                source,
                action: "shell",
                resources,
                save: custom || resources.some((r) => /[*?]/.test(r)) ? [] : [...resources],
                metadata: { argv: [...argv], resolved: res.via ?? "explicit path", exe: spawnExe, launch },
            });
            if (context.signal?.aborted) return stopped();

            const timeoutMs = normalizeTimeoutMs(input?.timeout_ms);

            let child;
            try {
                child = spawnProcess(spawnExe, spawnArgs, {
                    cwd,
                    ...(spawnEnv ? { env: spawnEnv } : {}),
                    shell: false,
                    windowsHide: true,
                    // A dedicated process group on POSIX: kill(-pid, SIGKILL)
                    // then reaches descendants too. Windows has no equivalent
                    // in Node; killTree() uses taskkill /T there instead.
                    detached: process.platform !== "win32",
                });
            } catch (e) {
                return reply({ error: "spawn-failed", command: argv[0], code: e.code ?? "unknown", message: e.message });
            }

            return await new Promise((resolveOnce) => {
                const outState = { chunks: [], total: 0, buffered: 0 };
                const errState = { chunks: [], total: 0, buffered: 0 };
                const preview = (state, inProgress) => decodePreview(
                    Buffer.concat(state.chunks), inProgress || state.total > limit, encoding, fallback,
                );
                const previews = (inProgress) => {
                    const out = preview(outState, inProgress);
                    const err = preview(errState, inProgress);
                    return {
                        stdout: out.text, stderr: err.text,
                        stdout_encoding: out.encoding, stderr_encoding: err.encoding,
                        stdout_fallback: out.fallback, stderr_fallback: err.fallback,
                    };
                };
                let timedOut = false;
                let aborted = false;
                let settled = false;
                const started = Date.now();
                const outFiles = [];
                const streamErrors = [];
                const reportProgress = typeof context.progress === "function" ? context.progress : null;
                let progressTimer = null;
                let lastProgressAt = 0;
                const emitProgress = () => {
                    if (!reportProgress || settled) return;
                    lastProgressAt = Date.now();
                    try {
                        Promise.resolve(reportProgress({
                            command: commandLine,
                            cwd,
                            stdout_bytes: outState.total,
                            stderr_bytes: errState.total,
                            ...previews(true),
                        })).catch(() => { /* progress reporting is best-effort */ });
                    } catch { /* progress reporting is best-effort */ }
                };
                const scheduleProgress = () => {
                    if (!reportProgress || settled || progressTimer) return;
                    const wait = Math.max(0, PROGRESS_INTERVAL_MS - (Date.now() - lastProgressAt));
                    if (wait === 0) {
                        emitProgress();
                    } else {
                        progressTimer = setTimeout(() => {
                            progressTimer = null;
                            emitProgress();
                        }, wait);
                        progressTimer.unref?.();
                    }
                };

                // Inline buffering keeps the first configured bytes of each
                // stream. Byte totals keep counting everything, and the file
                // writers receive every chunk. Ignoring backpressure would
                // queue unbounded data in memory for large outputs, so pause
                // the child stream until the file stream drains.
                const attach = (childStream, state, writer) => {
                    let paused = false;
                    const resume = () => {
                        if (!paused) return;
                        paused = false;
                        childStream.resume();
                    };
                    if (writer) {
                        // A writer that drains, errors or closes while the child
                        // stream is paused must release it, or 'close' never
                        // fires because the child stream never reaches 'end'.
                        // Listen for the life of the stream: pause/resume can
                        // happen many times, so removing these after the first
                        // resume would leave later pauses unprotected.
                        writer.stream.on("drain", resume);
                        writer.stream.on("error", resume);
                        writer.stream.on("close", resume);
                    }
                    childStream.on("data", (raw) => {
                        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
                        state.total += chunk.length;
                        if (state.buffered < limit) {
                            const take = Math.min(chunk.length, limit - state.buffered);
                            state.chunks.push(chunk.subarray(0, take));
                            state.buffered += take;
                        }
                        if (writer && !writer.stream.destroyed && writer.stream.writable) {
                            const ok = writer.stream.write(chunk);
                            if (!ok && !paused) {
                                paused = true;
                                childStream.pause();
                            }
                        }
                        scheduleProgress();
                    });
                };
                // 'spawn' precedes stdout and stderr data. Opening captures here
                // keeps a failed launch from creating or truncating files.
                child.once("spawn", () => {
                    for (const [label, childStream, state] of [
                        ["stdout", child.stdout, outState],
                        ["stderr", child.stderr, errState],
                    ]) {
                        const target = outPaths.find((file) => file.label === label);
                        let writer = null;
                        if (target) {
                            try {
                                fs.mkdirSync(path.dirname(target.abs), { recursive: true });
                                const stream = fs.createWriteStream(target.abs);
                                stream.on("error", (e) => {
                                    streamErrors.push(`${label}_file: ${e.message}`);
                                    stream.destroy();
                                });
                                writer = { ...target, stream };
                                outFiles.push(writer);
                            } catch (e) {
                                streamErrors.push(`${label}_file: ${e.message}`);
                            }
                        }
                        attach(childStream, state, writer);
                    }
                });

                child.stdin.on("error", () => { /* EPIPE when the child exits before consuming stdin: not fatal */ });
                let stdinReader = null;
                if (stdinAbs !== null) {
                    stdinReader = fs.createReadStream(stdinAbs);
                    // Without this listener a missing/unreadable file emits an
                    // unhandled 'error' and crashes the server process.
                    stdinReader.on("error", (e) => {
                        streamErrors.push(`stdin_file: ${e.message}`);
                        if (!child.stdin.destroyed) child.stdin.end();
                    });
                    stdinReader.pipe(child.stdin);
                } else if (inlineStdin !== null) {
                    child.stdin.end(inlineStdin, "utf8");
                } else {
                    child.stdin.end();
                }

                // The normal 'close' handler and the post-exit safety net
                // use the same fields.
                const closeFields = (code, signal) => ({
                    command: commandLine,
                    ...(res.via ? { resolved: res.via } : {}),
                    cwd,
                    exit: code ?? (signal ?? "unknown"),
                    killed: timedOut ? "timeout" : aborted ? "session-stop" : "none",
                    duration_ms: Date.now() - started,
                    stdout_bytes: outState.total,
                    stderr_bytes: errState.total,
                    inline_limit: limit,
                    inline_truncated: outState.total > limit || errState.total > limit ? "yes" : "no",
                    ...(stdinAbs !== null ? { stdin: stdinAbs } : {}),
                    ...Object.fromEntries(outFiles.map(({ label, abs }) => [`${label}_file`, abs])),
                });

                let treeKillStarted = false;
                const killChild = () => {
                    if (treeKillStarted) return;
                    treeKillStarted = true;
                    killTreeProcess(child);
                };
                const timer = setTimeout(() => {
                    timedOut = true;
                    killChild();
                }, timeoutMs);
                const onAbort = () => {
                    aborted = true;
                    killChild();
                };
                if (context.signal) {
                    if (context.signal.aborted) onAbort();
                    else context.signal.addEventListener("abort", onAbort, { once: true });
                }

                let exitGrace = null;
                const settle = (fields) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    clearTimeout(exitGrace);
                    clearTimeout(progressTimer);
                    progressTimer = null;
                    context.signal?.removeEventListener("abort", onAbort);
                    // The child is gone: a paused stdin reader (the child never
                    // consumed it) must not keep an fd/event-loop handle alive.
                    stdinReader?.destroy();
                    flushAndResolve(outFiles, (incomplete) => {
                        for (const { file, reason } of incomplete) {
                            streamErrors.push(`${file.label}_file: ${reason}, capture may be incomplete`);
                        }
                        const { stdout, stderr, ...decoding } = previews(false);
                        if (!fields.error) Object.assign(fields, decoding);
                        resolveOnce(renderReport(fields, { stdout, stderr, streamErrors }, verbose));
                    });
                };

                // 'exit' means the direct child is gone, but 'close' waits for
                // stdio EOF. A grandchild that inherited those pipes (or a
                // paused child stream) can keep them open indefinitely, so cap
                // the wait and settle with the real exit information.
                let exitCode = null;
                let exitSignal = null;
                child.once("exit", (code, signal) => {
                    // After the child exits, only the pipe drain is pending.
                    // A timeout or session stop during that drain must not
                    // change how the child exit is reported.
                    clearTimeout(timer);
                    context.signal?.removeEventListener("abort", onAbort);
                    exitCode = code;
                    exitSignal = signal;
                    exitGrace = setTimeout(() => {
                        if (settled) return;
                        for (const [name, stream] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
                            if (stream && !stream.readableEnded) {
                                streamErrors.push(`${name}: pipe did not reach EOF, capture may be incomplete`);
                            }
                        }
                        child.stdout?.destroy();
                        child.stderr?.destroy();
                        child.stdin?.destroy();
                        settle(closeFields(exitCode, exitSignal));
                    }, exitGraceMs);
                    exitGrace.unref?.();
                });

                child.on("error", (e) => {
                    for (const o of outFiles) o.stream.destroy();
                    settle({
                        error: "spawn-failed",
                        command: argv[0],
                        ...(res.via ? { resolved: res.via } : {}),
                        code: e.code ?? "unknown",
                        message: e.message,
                    });
                });

                child.on("close", (code, signal) => {
                    settle(closeFields(code, signal));
                });
            });
        },
    };
}
