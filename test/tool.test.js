import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import {
    EXIT_GRACE_MS,
    INLINE_LIMIT,
    MAX_INLINE_LIMIT,
    MAX_TIMEOUT_MS,
    createTool,
    decodeInline,
    decodePreview,
    canonicalEncoding,
    escapeField,
    flushAndResolve,
    killTree,
    normalizeTimeoutMs,
    OUTPUT,
    renderCommandLine,
    renderReport,
    resolveFileInput,
    resolveRealPath,
    resolveSpawnExe,
    sessionLocation,
} from "../tool.js";

const roots = [];
const tmp = () => {
    const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "proc-exec-tool-")));
    roots.push(d);
    return d;
};

after(() => {
    for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

function harness({ base = tmp(), map = null, permission = null, toolOptions = null, options = {} } = {}) {
    const asserts = [];
    const shimMap = map ?? { bins: new Map(), shims: new Map() };
    const ctx = {
        options,
        location: { directory: base },
        session: { get: async () => ({ location: { directory: base } }) },
        permission: {
            assert: async (input) => {
                asserts.push(input);
                if (permission) await permission(input);
            },
        },
    };
    const tool = createTool(ctx, () => shimMap, toolOptions ?? {});
    const context = {
        sessionID: "ses_test",
        agent: "build",
        messageID: "msg_test",
        id: "call_test",
        signal: new AbortController().signal,
    };
    return { tool, ctx, context, asserts, base };
}

const nodeScript = (code) => [process.execPath, "-e", code];

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("escapeField neutralises CR/LF so values cannot forge report lines", () => {
    assert.equal(escapeField("a\nb"), "a\\nb");
    assert.equal(escapeField("x\r\ny"), "x\\r\\ny");
    const r = renderReport({ command: "a\nb", hint: "x\r\ny" }, {
        stdout: "",
        stderr: "",
        streamErrors: [],
    }, true);
    const lines = r.content.split("\n");
    assert.equal(lines[0], "command=a\\nb");
    assert.equal(lines[1], "hint=x\\r\\ny");
    assert.equal(lines[2], "--- stdout ---");
    assert.equal(lines[3], "(empty)");
    assert.equal(lines[4], "--- stderr ---");
    assert.equal(r.metadata.command, "a\nb");
});

test("renderReport escapes stream errors and exposes structured metadata", () => {
    const r = renderReport({ error: "invalid-argv", hint: "bad" }, {
        stdout: "",
        stderr: "",
        streamErrors: ["stdout_file: boom\nsecond line"],
    });
    assert.match(r.content, /stream_errors=stdout_file: boom\\nsecond line/);
    assert.equal(r.metadata.error, "invalid-argv");
    assert.match(r.metadata.stream_errors, /second line/);
});

test("the output contract declares every field the tool can report", async () => {
    const { tool, context } = harness();
    assert.equal(tool.output, OUTPUT);
    assert.equal(OUTPUT.additionalProperties, false);
    assert.match(tool.description, /structured\n`output`/);
    assert.equal(tool.input.properties.verbose.type, "boolean");

    const success = await tool.execute({ argv: nodeScript("process.stdout.write('ok')") }, context);
    assert.deepEqual(success.output, { ...success.metadata, stdout: "ok", stderr: "" });
    for (const key of Object.keys(success.output)) {
        assert.ok(key in OUTPUT.properties, `undeclared output field: ${key}`);
    }

    const failure = await tool.execute({ argv: [] }, context);
    assert.deepEqual(failure.output, { ...failure.metadata, stdout: "", stderr: "" });
    assert.equal(failure.content, "error=invalid-argv\nhint=argv must be a non-empty array of strings");
    const verboseFailure = await tool.execute({ argv: [], verbose: true }, context);
    assert.deepEqual(verboseFailure.output, failure.output);
    assert.equal(verboseFailure.content, `${failure.content}\n--- stdout ---\n(empty)\n--- stderr ---\n(empty)`);
    for (const key of Object.keys(failure.output)) {
        assert.ok(key in OUTPUT.properties, `undeclared output field: ${key}`);
    }

    const withStreamError = renderReport({ command: "x" }, {
        stdout: "",
        stderr: "",
        streamErrors: ["stdout_file: boom"],
    });
    assert.equal(withStreamError.output.stream_errors, "stdout_file: boom");
    assert.ok("stream_errors" in OUTPUT.properties);
});

test("README documents every output contract field", () => {
    const readme = fs.readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const section = readme.split(/^## Report fields\s*$/m)[1]?.split(/^## /m)[0];
    assert.ok(section, "missing Report fields section");
    const fields = Array.from(section.matchAll(/^\| `(\w+)` \|/gm), (match) => match[1]);
    assert.deepEqual(fields.sort(), Object.keys(OUTPUT.properties).sort());
});

test("decodeInline caps at INLINE_LIMIT and avoids splitting UTF-8 sequences", () => {
    assert.equal(decodeInline(Buffer.from("hello")), "hello");
    assert.equal(decodeInline(Buffer.alloc(INLINE_LIMIT + 10, 0x61)).length, INLINE_LIMIT);
    // A 2-byte Cyrillic character straddling the 32 KiB boundary is dropped cleanly
    // rather than decoded as U+FFFD.
    const prefix = Buffer.alloc(INLINE_LIMIT - 1, 0x61);
    const cyrillic = Buffer.from("Д", "utf8"); // 2 bytes: 0xD0 0x94
    const combined = Buffer.concat([prefix, cyrillic]);
    const decoded = decodeInline(combined);
    assert.equal(decoded.length, INLINE_LIMIT - 1);
    assert.equal(decoded.includes("\uFFFD"), false);
    // Also works when the caller already truncated to INLINE_LIMIT and passes truncated=true.
    const preSliced = combined.subarray(0, INLINE_LIMIT);
    assert.equal(decodeInline(preSliced, true).length, INLINE_LIMIT - 1);
    assert.equal(decodeInline(preSliced, true).includes("\uFFFD"), false);
});

test("preview decoding distinguishes partial UTF-8 from malformed and complete input", () => {
    assert.equal(canonicalEncoding("cp1251"), "windows-1251");
    assert.equal(canonicalEncoding("cp866"), "ibm866");
    assert.equal(canonicalEncoding("nonsense"), null);
    const decode = (bytes, partial) => decodePreview(Buffer.from(bytes), partial, "auto", "windows-1251");
    assert.deepEqual(decode([65, 0xd0], true), { text: "A", encoding: "utf-8", fallback: false });
    assert.equal(decode([65, 0xd0, 0x94], false).text, "AД");
    assert.equal(decode([65, 0xd0], false).text, "AР");
    assert.equal(decode([0xff, 0xd0], true).text, "яР");
    assert.equal(decodePreview(Buffer.from([0xd0, 0x94]), false, "windows-1251").text, "Р”");
    assert.equal(decodePreview(Buffer.from([0xff]), false).text, "\uFFFD");
});

test("resolveFileInput resolves relative paths against the base directory", () => {
    const base = tmp();
    assert.equal(resolveFileInput(base, "a/b.txt"), path.join(base, "a", "b.txt"));
    assert.equal(resolveFileInput(base, path.join(base, "c.txt")), path.join(base, "c.txt"));
});

test("resolveSpawnExe anchors a relative executable at cwd, not the server cwd", () => {
    const cwd = tmp();
    assert.equal(resolveSpawnExe(cwd, "./bin/tool"), path.join(cwd, "bin", "tool"));
    assert.equal(resolveSpawnExe(cwd, "../outside/tool.exe"), path.resolve(cwd, "..", "outside", "tool.exe"));
    const absolute = path.join(tmp(), "tool.exe");
    assert.equal(resolveSpawnExe(cwd, absolute), path.normalize(absolute));
    assert.equal(path.isAbsolute(resolveSpawnExe(cwd, "./bin/tool")), true);
});

test("a failed session lookup falls back to the plugin directory without project metadata", async () => {
    const base = tmp();
    const ctx = {
        location: { directory: base, project: { id: "project", directory: base } },
        session: { get: async () => { throw new Error("lookup failed"); } },
    };
    assert.deepEqual(await sessionLocation(ctx, { sessionID: "ses_missing" }), { directory: base });

    const other = tmp();
    assert.deepEqual(await sessionLocation({
        location: { directory: base },
        session: { get: async () => ({ projectID: "other-project", location: { directory: other } }) },
    }, { sessionID: "ses_ok" }), { directory: other, projectID: "other-project" });
});

test("resolveRealPath resolves a symlink and tolerates a missing leaf", () => {
    const base = tmp();
    const outside = tmp();
    const link = path.join(base, "link");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    assert.equal(resolveRealPath(link), fs.realpathSync.native(link));
    // A path whose final component does not exist still resolves to an
    // absolute path under the nearest existing ancestor.
    assert.equal(
        resolveRealPath(path.join(base, "new", "out.txt")),
        path.join(resolveRealPath(base), "new", "out.txt"),
    );
});

test("flushAndResolve settles on its grace timer when a stream never finishes", async () => {
    const stuck = new Writable({ write(_c, _e, cb) { /* never call cb */ } });
    stuck.write(Buffer.from("x"));
    const file = { label: "stdout", stream: stuck };
    const start = Date.now();
    const incomplete = await new Promise((resolve) => flushAndResolve([file], resolve, 50));
    assert.ok(Date.now() - start < 2000);
    assert.deepEqual(incomplete, [{ file, reason: "flush timed out" }]);
    assert.equal(stuck.destroyed, true);
});

test("the tool input schema is strict and requires a non-empty string argv", () => {
    const { tool } = harness();
    assert.deepEqual(tool.input.required, ["argv"]);
    assert.equal(tool.input.additionalProperties, false);
    assert.equal(tool.input.properties.argv.minItems, 1);
    assert.equal(tool.input.properties.argv.items.type, "string");
    assert.equal(tool.input.properties.timeout_ms.minimum, 1);
});

test("timeout values stay within Node's supported timer range", () => {
    assert.equal(normalizeTimeoutMs(0.5), 1);
    assert.equal(normalizeTimeoutMs(MAX_TIMEOUT_MS + 1), MAX_TIMEOUT_MS);
    assert.equal(normalizeTimeoutMs(Number.POSITIVE_INFINITY), 120_000);
});

test("renderCommandLine is unambiguous and newline-free", () => {
    assert.equal(renderCommandLine(["git", "commit", "-m", "a b", "$x"]), 'git commit -m "a b" "$x"');
    const withNewline = renderCommandLine(["a\nb"]);
    assert.equal(withNewline.includes("\n"), false);
    assert.equal(withNewline, '"a\\nb"');
});

// Regression for the double-counted `tick`: end(cb) also listens for 'finish',
// so registering it alongside once('finish') resolved the tool early.
test("flushAndResolve waits for every output stream to flush", async () => {
    const a = new Writable({ write(_c, _e, cb) { setTimeout(cb, 10); } });
    const b = new Writable({ write(_c, _e, cb) { setTimeout(cb, 120); } });
    a.write(Buffer.from("a"));
    b.write(Buffer.from("b"));
    await new Promise((resolve) => flushAndResolve([{ stream: a }, { stream: b }], resolve, 2000));
    assert.equal(a.writableFinished, true);
    assert.equal(b.writableFinished, true);
});

test("flushAndResolve settles immediately when streams are already destroyed", async () => {
    const w = new Writable({ write(_c, _e, cb) { cb(); } });
    w.destroy();
    let called = false;
    await new Promise((resolve) => flushAndResolve([{ stream: w }], () => {
        called = true;
        resolve();
    }, 1000));
    assert.equal(called, true);
});

// ---------------------------------------------------------------------------
// End-to-end tool execution
// ---------------------------------------------------------------------------

test("default report shows the exit code and nonempty streams", async () => {
    const { tool, context } = harness();
    const r = await tool.execute({ argv: nodeScript("process.stdout.write('hello\\n')") }, context);
    assert.equal(r.metadata.exit, 0);
    assert.equal(r.metadata.killed, "none");
    assert.equal(r.content, "exit=0\n--- stdout ---\nhello\n");
    assert.equal((await tool.execute({ argv: nodeScript("0"), verbose: false }, context)).content, "exit=0");
});

test("verbose restores the full text report without changing the structured result", async () => {
    const { tool, context } = harness();
    const argv = nodeScript("process.stdout.write('hello\\n')");
    const compact = await tool.execute({ argv }, context);
    const verbose = await tool.execute({ argv, verbose: true }, context);
    assert.equal(verbose.content, [
        `command=${escapeField(verbose.metadata.command)}`,
        `resolved=${verbose.metadata.resolved}`,
        `cwd=${escapeField(verbose.metadata.cwd)}`,
        "exit=0",
        "killed=none",
        `duration_ms=${verbose.metadata.duration_ms}`,
        "stdout_bytes=6",
        "stderr_bytes=0",
        `inline_limit=${INLINE_LIMIT}`,
        "inline_truncated=no",
        "stdout_encoding=utf-8",
        "stderr_encoding=utf-8",
        "stdout_fallback=false",
        "stderr_fallback=false",
        "--- stdout ---",
        "hello\n",
        "--- stderr ---",
        "(empty)",
    ].join("\n"));
    assert.deepEqual(verbose.metadata, { ...compact.metadata, duration_ms: verbose.metadata.duration_ms });
    assert.deepEqual(verbose.output, { ...compact.output, duration_ms: verbose.metadata.duration_ms });
});

test("reports a non-zero exit and captures stderr", async () => {
    const { tool, context } = harness();
    const r = await tool.execute({ argv: nodeScript("process.stderr.write('oops'); process.exit(3)") }, context);
    assert.equal(r.metadata.exit, 3);
    assert.equal(r.content, "exit=3\n--- stderr ---\noops");
});

test("arguments pass through verbatim (no shell interpretation)", async () => {
    const { tool, context } = harness();
    const payload = 'quote" dollar$ tick` css$=\'x\' кириллица';
    const r = await tool.execute({
        argv: [...nodeScript("process.stdout.write(process.argv.slice(1).join('|'))"), payload],
    }, context);
    assert.equal(r.metadata.exit, 0);
    assert.equal(r.content.includes(payload), true);
});

// The description guarantees the shell's own separators and whitespace —
// newlines, tabs, `;`, leading and trailing spaces, a backslash — arrive in
// an argv element untouched: exactly what a hand-quoted argument loses.
// Round-trip them through a real child and compare the arrays.
test("newlines, tabs, semicolons and spaces survive an argv round trip", async () => {
    const { tool, context } = harness();
    const tricky = [
        "line1\nline2",
        "crlf\r\nhere",
        "tab\there",
        " semi;colon",
        "trailing space ",
        "back\\slash",
    ];
    const r = await tool.execute({
        argv: [...nodeScript("process.stdout.write(JSON.stringify(process.argv.slice(1)))"), ...tricky],
    }, context);
    assert.equal(r.metadata.exit, 0);
    assert.deepEqual(JSON.parse(r.output.stdout), tricky);
});

test("inline output truncates while stdout_file/stderr_file stay byte-exact", async () => {
    const base = tmp();
    const { tool, context } = harness({ base });
    const n = INLINE_LIMIT + 5000;
    const outPath = path.join(base, "out.bin");
    const errPath = path.join(base, "err.bin");
    const script = `process.stdout.write('x'.repeat(${n})); process.stderr.write('y'.repeat(2048));`;
    const r = await tool.execute({
        argv: nodeScript(script),
        stdout_file: outPath,
        stderr_file: errPath,
    }, context);
    assert.equal(r.metadata.inline_truncated, "yes");
    assert.equal(r.metadata.stdout_bytes, n);
    assert.equal(r.output.inline_limit, 32768);
    assert.equal(r.output.stdout.length, 32768);
    assert.equal(r.metadata.stderr_bytes, 2048);
    assert.equal(r.content.split("\n--- stdout ---\n")[0], [
        "exit=0",
        "inline_truncated=yes",
        `stdout_file=${escapeField(r.metadata.stdout_file)}`,
        `stderr_file=${escapeField(r.metadata.stderr_file)}`,
    ].join("\n"));
    // Regression: both files must be fully flushed before the tool returns.
    assert.equal(fs.statSync(outPath).size, n);
    assert.equal(fs.statSync(errPath).size, 2048);
    assert.equal(fs.readFileSync(outPath, "utf8"), "x".repeat(n));
});

test("inline_limit applies separately to each stream and trims split UTF-8", async () => {
    const { tool, context } = harness();
    const updates = [];
    context.progress = (update) => updates.push(update);
    const { output } = await tool.execute({
        argv: nodeScript("process.stdout.write('aЖ'); process.stderr.write('bc')"),
        inline_limit: 2,
    }, context);
    assert.equal(output.stdout, "a");
    assert.equal(output.stderr, "bc");
    assert.equal(output.stdout_bytes, 3);
    assert.equal(output.inline_truncated, "yes");
    assert.ok(updates.length > 0);
    for (const update of updates) {
        assert.ok(["", "a"].includes(update.stdout));
        assert.ok(update.stderr.length <= 2);
    }
});

test("output encoding falls back per stream and keeps the original file bytes", async () => {
    const { tool, context, base } = harness({ options: { fallbackEncoding: "cp1251" } });
    const updates = [];
    context.progress = (update) => updates.push(update);
    const bytes = Buffer.from("cff0e8e2e5f2", "hex");
    const result = await tool.execute({
        argv: nodeScript("process.stdout.write(Buffer.from('cff0e8e2e5f2','hex')); process.stderr.write('Ошибка')"),
        stdout_file: "out.bin",
    }, context);
    assert.equal(result.output.stdout, "Привет");
    assert.equal(result.output.stderr, "Ошибка");
    assert.equal(result.metadata.stdout_encoding, "windows-1251");
    assert.equal(result.metadata.stdout_fallback, true);
    assert.equal(result.metadata.stderr_encoding, "utf-8");
    assert.equal(result.metadata.stderr_fallback, false);
    assert.equal(result.metadata.stdout_bytes, bytes.length);
    assert.deepEqual(fs.readFileSync(path.join(base, "out.bin")), bytes);
    assert.match(result.content, /stdout_encoding=windows-1251/);
    assert.doesNotMatch(result.content, /stderr_encoding/);
    assert.ok(updates.length);
    for (const update of updates) {
        if (update.stdout_bytes === bytes.length) assert.equal(update.stdout, "Привет");
    }
});

test("output encoding overrides the plugin fallback and respects explicit UTF-8", async () => {
    const { tool, context } = harness({ options: { fallbackEncoding: "windows-1251" } });
    const argv = nodeScript("process.stderr.write(Buffer.from('8fe0a8a2a5e2','hex'))");
    const auto = await tool.execute({ argv, fallback_encoding: "cp866" }, context);
    assert.equal(auto.output.stderr, "Привет");
    assert.equal(auto.output.stderr_encoding, "ibm866");
    assert.equal(auto.output.stderr_fallback, true);
    const forced = await tool.execute({ argv, encoding: "ibm866" }, context);
    assert.equal(forced.output.stderr, "Привет");
    assert.equal(forced.output.stderr_fallback, false);
    const utf8 = await tool.execute({ argv, encoding: "utf-8" }, context);
    assert.match(utf8.output.stderr, /\uFFFD/);
    assert.equal(utf8.output.stderr_fallback, false);
});

test("output encoding ignores a partial UTF-8 tail in progress and capped previews", async () => {
    const { tool, context } = harness({ options: { fallbackEncoding: "cp1251" } });
    const updates = [];
    context.progress = (update) => updates.push(update);
    const argv = nodeScript("process.stdout.write('aЖ')");
    const { output } = await tool.execute({ argv, inline_limit: 2 }, context);
    assert.equal(output.stdout, "a");
    assert.equal(output.stdout_fallback, false);
    assert.equal(updates[0].stdout, "a");
    assert.equal(updates[0].stdout_fallback, false);
});

test("invalid output encoding fails before permissions or registration", async () => {
    const { tool, context, asserts } = harness();
    for (const value of ["bogus", null, 1251]) {
        assert.throws(() => harness({ options: { fallbackEncoding: value } }), /fallbackEncoding/);
        for (const key of ["encoding", "fallback_encoding"]) {
            const { output } = await tool.execute({ argv: nodeScript("0"), [key]: value }, context);
            assert.equal(output.error, "invalid-encoding");
        }
    }
    assert.deepEqual(asserts, []);
});

test("zero inline_limit suppresses previews while retaining files and byte totals", async () => {
    const { tool, context, base } = harness();
    const updates = [];
    context.progress = (update) => updates.push(update);
    const result = await tool.execute({
        argv: nodeScript("process.stdout.write('hello'); process.stderr.write('bye')"),
        inline_limit: 0, stdout_file: "out", stderr_file: "err",
    }, context);
    assert.equal(result.metadata.inline_limit, 0);
    assert.equal(result.metadata.inline_truncated, "yes");
    assert.equal(result.metadata.stdout_bytes, 5);
    assert.equal(result.metadata.stderr_bytes, 3);
    assert.ok(updates.length > 0);
    for (const report of [...updates, result.output]) {
        assert.equal(report.stdout, "");
        assert.equal(report.stderr, "");
    }
    assert.equal(fs.readFileSync(path.join(base, "out"), "utf8"), "hello");
    assert.equal(fs.readFileSync(path.join(base, "err"), "utf8"), "bye");
});

test("maximum inline_limit allows previews larger than the default", async () => {
    const { tool, context } = harness();
    const { output } = await tool.execute({
        argv: nodeScript("process.stdout.write('x'.repeat(65536))"), inline_limit: 1048576,
    }, context);
    assert.equal(output.stdout.length, 65536);
    assert.equal(output.inline_truncated, "no");
});

test("invalid limits fail before launch or registration", async () => {
    const { tool, ctx, context, asserts } = harness();
    for (const value of [-1, 1.5, MAX_INLINE_LIMIT + 1, "10", null]) {
        const result = await tool.execute({ argv: nodeScript("0"), inline_limit: value }, context);
        assert.equal(result.output.error, "invalid-inline-limit");
        assert.throws(() => createTool({ ...ctx, options: { inlineLimit: value } }), /inlineLimit/);
    }
    assert.deepEqual(asserts, []);
});

test("stdin_file delivers raw bytes", async () => {
    const base = tmp();
    const inFile = path.join(base, "in.txt");
    fs.writeFileSync(inFile, "PAYLOAD");
    const { tool, context } = harness({ base });
    const r = await tool.execute({
        argv: nodeScript("process.stdin.on('data', d => process.stdout.write(d));"),
        stdin_file: inFile,
    }, context);
    assert.match(r.content, /--- stdout ---\nPAYLOAD/);
    assert.equal(r.metadata.stdin, inFile);
});

test("a stdin read error is reported, not thrown as an unhandled error", async () => {
    const base = tmp();
    const inFile = path.join(base, "gone.txt");
    fs.writeFileSync(inFile, "data");
    const { tool, context } = harness({
        base,
        // Delete the file after validation but before createReadStream opens it.
        // This fires on every permission assert, so make it idempotent.
        permission: async () => {
            if (fs.existsSync(inFile)) fs.unlinkSync(inFile);
        },
    });
    const r = await tool.execute({
        argv: nodeScript("process.stdin.resume(); process.stdin.on('end', () => process.stdout.write('EOF'));"),
        stdin_file: inFile,
    }, context);
    assert.equal(r.metadata.exit, 0);
    assert.match(r.metadata.stream_errors ?? "", /stdin_file/);
    assert.match(r.content, /--- stdout ---\nEOF/);
});

test("permission denial happens before any output file is created", async () => {
    const base = tmp();
    const outPath = path.join(base, "should-not-exist.bin");
    const { tool, context, asserts } = harness({
        base,
        // Deny at the shell action so the call reaches the last gate; the
        // external_directory gate may also fire for a path-shaped executable.
        permission: async (input) => {
            if (input.action === "shell") throw new Error("denied by policy");
        },
    });
    await assert.rejects(
        () => tool.execute({ argv: nodeScript("0"), stdout_file: outPath }, context),
        /denied by policy/,
    );
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(asserts.some((a) => a.action === "shell"), true);
});

test("cancellation before or during permission checks prevents launch and preserves capture files", async () => {
    for (const abortBeforeCall of [true, false]) {
        const controller = new AbortController();
        if (abortBeforeCall) controller.abort();
        const { tool, context, base } = harness({
            permission: ({ action }) => {
                if (action === "shell") controller.abort();
            },
            toolOptions: { spawn: () => assert.fail("cancelled call spawned a process") },
        });
        context.signal = controller.signal;
        const capture = path.join(base, "capture.txt");
        fs.writeFileSync(capture, "previous capture");

        const result = await tool.execute({ argv: nodeScript("0"), stdout_file: capture }, context);

        assert.equal(result.output.error, "session-stopped");
        assert.equal(result.output.killed, "session-stop");
        assert.equal(fs.readFileSync(capture, "utf8"), "previous capture");
    }
});

test("shell approvals bind the requested npm command to the resolved launch and cwd", async () => {
    const base = tmp();
    const realExe = process.execPath;
    const map = {
        bins: new Map([["mytool", { exe: realExe, args: ["-e", "0"], version: "1.0.0", pkg: "mytool" }]]),
        shims: new Map(),
    };
    const { tool, context, asserts } = harness({ base, map });
    await tool.execute({ argv: ["mytool", "a b", "$x"] }, context);
    const shell = asserts.find((a) => a.action === "shell");
    assert.ok(shell);
    assert.equal(shell.resources[0], 'mytool "a b" "$x"');
    assert.equal(shell.resources[1], renderCommandLine([realExe, "-e", "0", "a b", "$x"]));
    assert.deepEqual(JSON.parse(shell.resources[2].slice("proc_exec ".length)), {
        cwd: resolveRealPath(base), command: shell.resources[0], target: shell.resources[1],
    });
    assert.deepEqual(shell.save, shell.resources);
    assert.deepEqual(shell.metadata.argv, ["mytool", "a b", "$x"]);
    assert.equal(shell.metadata.exe, realExe);
    assert.match(shell.metadata.resolved, /npm bin/);

    map.bins.get("mytool").args = ["-e", "1"];
    await tool.execute({ argv: shell.metadata.argv }, context);
    const changed = asserts.at(-1);
    assert.equal(changed.resources[0], shell.resources[0]);
    assert.notEqual(changed.resources[1], shell.resources[1]);
    assert.notEqual(changed.resources[2], shell.resources[2]);
});

test("launch overrides require a fresh resource and never save or expose private inputs", async () => {
    const { tool, context, asserts, base } = harness({
        permission(request) {
            if (request.action === "shell") throw new Error("stop before spawn");
        },
    });
    fs.writeFileSync(path.join(base, "input"), "private-data");
    const check = async (options) => {
        await assert.rejects(tool.execute({ argv: nodeScript("0"), ...options }, context), /stop before spawn/);
        return asserts.at(-1);
    };
    const plain = await check({});
    assert.ok(plain.save.length);
    for (const options of [
        { cwd: "." }, { env: { TOKEN: "private-data" } }, { stdin: "private-data" },
        { stdin_file: "input" }, { stdout_file: "out" }, { stderr_file: "err" },
    ]) {
        const request = await check(options);
        assert.deepEqual(request.save, []);
        assert.ok(request.resources.some((r) => !plain.save.includes(r)));
        assert.doesNotMatch(JSON.stringify(request), /private-data/);
    }
});

test("no saved pattern is proposed when the command line contains wildcards", async () => {
    const { tool, context, asserts } = harness();
    await tool.execute({ argv: nodeScript("0") }, context);
    const plain = asserts.find((a) => a.action === "shell");
    assert.notDeepEqual(plain.save, []);

    const second = harness();
    await second.tool.execute({
        argv: [...nodeScript("0"), "file*name"],
    }, second.context);
    const wildcard = second.asserts.find((a) => a.action === "shell");
    assert.deepEqual(wildcard.save, []);
});

test("paths outside the session directory assert external_directory", async () => {
    const base = tmp();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "proc-exec-outside-"));
    roots.push(outside);
    const { tool, context, asserts } = harness({ base });
    await tool.execute({ argv: nodeScript("0"), cwd: outside }, context);
    assert.equal(asserts[0].action, "external_directory");
    assert.deepEqual(asserts[0].resources, [
        path.join(resolveRealPath(outside), "*"),
        path.join(path.dirname(resolveRealPath(process.execPath)), "*"),
    ]);
    assert.deepEqual(asserts[0].save, []);
    assert.equal(asserts.at(-1).action, "shell");
});

test("the current checkout is internal and another checkout of the same project stays external", async () => {
    const checkout = tmp();
    const sessionDir = path.join(checkout, "nested");
    const otherCheckout = tmp();
    fs.mkdirSync(sessionDir);
    fs.writeFileSync(path.join(checkout, "input.txt"), "inside checkout");
    const { tool, ctx, context, asserts } = harness({ base: sessionDir });
    ctx.location.project = { id: "project", directory: checkout, canonical: otherCheckout };
    ctx.session.get = async () => ({ projectID: "project", location: { directory: sessionDir } });

    const result = await tool.execute({
        argv: ["node", "-e", "process.stdin.pipe(process.stdout)"],
        cwd: "..",
        stdin_file: "../input.txt",
        stdout_file: "../out.txt",
        stderr_file: path.join(otherCheckout, "err.txt"),
    }, context);

    assert.equal(result.output.exit, 0);
    assert.equal(result.output.stdout, "inside checkout");
    assert.deepEqual(asserts.map(({ action }) => action), ["external_directory", "shell"]);
    assert.deepEqual(asserts[0].metadata.paths, [resolveRealPath(path.join(otherCheckout, "err.txt"))]);
});

test("nested worktrees and repositories require distinct directory permissions before launch", async () => {
    const checkout = tmp();
    const base = path.join(checkout, "session");
    const worktree = path.join(checkout, "linked");
    const repo = path.join(base, "repo");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(path.join(repo, ".git"));
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: ../.git/worktrees/linked");
    const { tool, ctx, context, asserts } = harness({
        base, permission() { throw new Error("blocked"); },
    });
    ctx.location.project = { id: "project", directory: checkout };
    ctx.session.get = async () => ({ projectID: "project", location: { directory: base } });
    await assert.rejects(tool.execute({
        argv: ["node", "-v"], cwd: worktree,
        stdout_file: "../linked/out", stderr_file: "repo/missing/err",
    }, context), /blocked/);
    assert.deepEqual(asserts.map((r) => r.action), ["external_directory"]);
    assert.deepEqual(asserts[0].resources, [
        path.join(resolveRealPath(worktree), "*"), path.join(resolveRealPath(repo), "missing", "*"),
    ]);
    assert.equal(asserts[0].metadata.paths.length, 3);
    assert.equal(fs.existsSync(path.join(repo, "missing")), false);

    // A session inside the linked worktree cannot inherit the outer checkout.
    ctx.location.directory = worktree;
    ctx.session.get = async () => ({ projectID: "project", location: { directory: worktree } });
    await assert.rejects(tool.execute({ argv: ["node", "-v"], cwd: ".." }, context), /blocked/);
    assert.equal(asserts.at(-1).action, "external_directory");
    assert.deepEqual(asserts.at(-1).resources, [path.join(resolveRealPath(checkout), "*")]);
});

test("checkout permission requires matching local location and a non-root checkout", async () => {
    const checkout = tmp();
    const sessionDir = path.join(checkout, "session");
    const pluginDir = path.join(checkout, "other");
    fs.mkdirSync(sessionDir);
    fs.mkdirSync(pluginDir);
    const { tool, ctx, context, asserts } = harness({ base: sessionDir });
    const project = { id: "project", directory: checkout };
    const session = { projectID: "project", location: { directory: sessionDir } };
    const local = { directory: sessionDir, project };
    const cases = [
        [{ ...local, directory: pluginDir }, session],
        [local, { ...session, projectID: "other-project" }],
        [local, { ...session, location: { ...session.location, workspaceID: "workspace" } }],
        [{ ...local, project: { ...project, directory: path.parse(checkout).root } }, session],
    ];
    for (const [location, info] of cases) {
        ctx.location = location;
        ctx.session.get = async () => info;
        asserts.length = 0;
        const result = await tool.execute({ argv: ["node", "-e", "0"], cwd: ".." }, context);
        assert.equal(result.output.exit, 0);
        assert.deepEqual(asserts[0].metadata.paths, [resolveRealPath(checkout)]);
        assert.equal(asserts[0].action, "external_directory");
    }
});

test("a cwd symlink to outside the session asserts external_directory", async () => {
    const base = tmp();
    const outside = tmp();
    const link = path.join(base, "outside-link");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    const { tool, context, asserts } = harness({ base });
    await tool.execute({ argv: nodeScript("0"), cwd: link }, context);
    assert.equal(asserts[0].action, "external_directory");
});

test("duplicate stdin/output paths are rejected before truncation", async () => {
    const base = tmp();
    const shared = path.join(base, "same.bin");
    fs.writeFileSync(shared, "keep me");
    const { tool, context } = harness({ base });
    const r = await tool.execute({
        argv: nodeScript("0"),
        stdin_file: shared,
        stdout_file: shared,
    }, context);
    assert.equal(r.metadata.error, "duplicate-path");
    assert.equal(fs.readFileSync(shared, "utf8"), "keep me");

    const r2 = await tool.execute({
        argv: nodeScript("0"),
        stdout_file: shared,
        stderr_file: shared,
    }, context);
    assert.equal(r2.metadata.error, "duplicate-path");
    assert.equal(fs.readFileSync(shared, "utf8"), "keep me");
});

test("new capture paths differing only by case are rejected on macOS and Windows", {
    skip: !["darwin", "win32"].includes(process.platform),
}, async () => {
    const { tool, context, asserts, base } = harness();
    const result = await tool.execute({
        argv: nodeScript("0"), stdout_file: "Out.txt", stderr_file: "out.txt",
    }, context);
    assert.equal(result.output.error, "duplicate-path");
    assert.equal(asserts.length, 0);
    assert.deepEqual(fs.readdirSync(base), []);
});

test("hard-linked stdin and output paths are rejected before truncation", async () => {
    const base = tmp();
    const input = path.join(base, "input.bin");
    const output = path.join(base, "output.bin");
    fs.writeFileSync(input, "keep me");
    fs.linkSync(input, output);
    const { tool, context } = harness({ base });
    const r = await tool.execute({
        argv: nodeScript("0"),
        stdin_file: input,
        stdout_file: output,
    }, context);
    assert.equal(r.metadata.error, "duplicate-path");
    assert.equal(fs.readFileSync(input, "utf8"), "keep me");
});

test("validation errors are returned as replies, not exceptions", async () => {
    const { tool, context } = harness();
    assert.equal((await tool.execute({ argv: [] }, context)).metadata.error, "invalid-argv");
    assert.equal((await tool.execute({ argv: [1] }, context)).metadata.error, "invalid-argv");
    assert.equal((await tool.execute({ argv: nodeScript("0"), cwd: "does-not-exist" }, context)).metadata.error, "invalid-cwd");
    assert.equal((await tool.execute({ argv: nodeScript("0"), stdin_file: "missing.txt" }, context)).metadata.error, "invalid-stdin-file");
    assert.equal((await tool.execute({ argv: ["C:/tools/run.cmd"] }, context)).metadata.error, "shell-shim");
});

test("timeout kills the process", async () => {
    const { tool, context } = harness();
    const r = await tool.execute({
        argv: nodeScript("setTimeout(() => {}, 10000)"),
        timeout_ms: 400,
    }, context);
    assert.equal(r.metadata.killed, "timeout");
});

test("session stop (abort signal) kills the process", async () => {
    const { tool, context } = harness();
    const ac = new AbortController();
    context.signal = ac.signal;
    const promise = tool.execute({ argv: nodeScript("setTimeout(() => {}, 10000)") }, context);
    setTimeout(() => ac.abort(), 200);
    const r = await promise;
    assert.equal(r.metadata.killed, "session-stop");
});

test("a missing executable reports spawn failure and leaves capture paths alone", async () => {
    const { tool, context, base } = harness();
    const stdout = path.join(base, "stdout.txt");
    const stderr = path.join(base, "missing-dir", "stderr.txt");
    fs.writeFileSync(stdout, "previous capture");
    const r = await tool.execute({
        argv: [path.join(base, "no-such-exe.exe")],
        stdout_file: stdout,
        stderr_file: stderr,
    }, context);
    assert.equal(r.metadata.error, "spawn-failed");
    assert.equal(fs.readFileSync(stdout, "utf8"), "previous capture");
    assert.equal(fs.existsSync(path.dirname(stderr)), false);
});

// ---------------------------------------------------------------------------
// Pre-spawn validation and path resolution
// ---------------------------------------------------------------------------

test("output paths pointing at directories are rejected before spawn or prompts", async () => {
    const base = tmp();
    const outDir = path.join(base, "outdir");
    const errDir = path.join(base, "errdir");
    fs.mkdirSync(outDir);
    fs.mkdirSync(errDir);
    const { tool, context, asserts } = harness({ base });

    const stdout = await tool.execute({
        argv: nodeScript("process.stdout.write('SHOULD NOT RUN')"),
        stdout_file: outDir,
    }, context);
    assert.equal(stdout.metadata.error, "invalid-stdout-file");
    assert.match(stdout.metadata.hint, /directory/);
    assert.equal(stdout.content.includes("SHOULD NOT RUN"), false);

    const stderr = await tool.execute({
        argv: nodeScript("process.stderr.write('SHOULD NOT RUN')"),
        stderr_file: errDir,
    }, context);
    assert.equal(stderr.metadata.error, "invalid-stderr-file");

    // The rejection is a pre-spawn reply: no permission assert was reached.
    assert.equal(asserts.length, 0);
});

test("output paths pointing at non-regular files are rejected before spawn or prompts", {
    skip: process.platform === "win32",
}, async () => {
    const base = tmp();
    const socketPath = path.join(base, "output.sock");
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
    });

    try {
        const { tool, context, asserts } = harness({ base });
        const result = await tool.execute({
            argv: nodeScript("process.stdout.write('SHOULD NOT RUN')"),
            stdout_file: socketPath,
        }, context);

        assert.equal(result.metadata.error, "invalid-stdout-file");
        assert.match(result.metadata.hint, /non-regular file/);
        assert.equal(result.content.includes("SHOULD NOT RUN"), false);
        assert.equal(asserts.length, 0);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test("a stdin_file pointing at a directory is rejected", async () => {
    const base = tmp();
    const dir = path.join(base, "indir");
    fs.mkdirSync(dir);
    const { tool, context } = harness({ base });
    const r = await tool.execute({ argv: nodeScript("0"), stdin_file: dir }, context);
    assert.equal(r.metadata.error, "invalid-stdin-file");
});

test("relative cwd and file paths resolve against the session directory", async () => {
    const base = tmp();
    const work = path.join(base, "work");
    fs.mkdirSync(work);
    fs.writeFileSync(path.join(work, "in.txt"), "REL");
    const { tool, context } = harness({ base });
    const r = await tool.execute({
        argv: nodeScript("process.stdin.on('data', d => process.stdout.write(d));"),
        cwd: "work",
        stdin_file: "work/in.txt",
        stdout_file: "work/nested/out.txt",
    }, context);
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.metadata.cwd, resolveRealPath(work));
    assert.equal(r.metadata.stdout_file, path.join(r.metadata.cwd, "nested", "out.txt"));
    // Parent directories of an output file are created on demand.
    assert.equal(fs.readFileSync(path.join(work, "nested", "out.txt"), "utf8"), "REL");
});

test("a path-shaped argv[0] participates in the external_directory check", async () => {
    const { tool, context, asserts } = harness();
    const r = await tool.execute({ argv: nodeScript("0") }, context);
    assert.equal(r.metadata.error, undefined);
    const ext = asserts.find((a) => a.action === "external_directory");
    assert.ok(ext, "an executable outside the session should be checked");
    assert.ok(ext.metadata.paths.includes(resolveRealPath(process.execPath)));
});

test("a stdin_file outside the session asserts external_directory", async () => {
    const base = tmp();
    const outside = tmp();
    roots.push(outside);
    const inFile = path.join(outside, "in.txt");
    fs.writeFileSync(inFile, "X");
    const { tool, context, asserts } = harness({ base });
    await tool.execute({ argv: nodeScript("process.stdin.resume();"), stdin_file: inFile }, context);
    const ext = asserts.find((a) => a.action === "external_directory");
    assert.ok(ext);
    assert.ok(ext.metadata.paths.some((p) => p === resolveRealPath(inFile)));
});

test("a relative path-shaped argv[0] is resolved against cwd", async () => {
    const { tool, context, base } = harness();
    const rel = path.relative(base, process.execPath);
    const r = await tool.execute({ argv: [rel, "-e", "process.stdout.write('relative-ok')"] }, context);
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.metadata.exit, 0);
    assert.match(r.content, /relative-ok/);
});

test("a relative path-shaped argv[0] is resolved against an overridden cwd", async () => {
    const base = tmp();
    const work = path.join(base, "work");
    fs.mkdirSync(work);
    const { tool, context } = harness({ base });
    const rel = path.relative(work, process.execPath);
    const r = await tool.execute({
        argv: [rel, "-e", "process.stdout.write('work-ok')"],
        cwd: "work",
    }, context);
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.metadata.exit, 0);
    assert.match(r.content, /work-ok/);
});

test("a relative argv[0] resolving outside the session is checked as external", async () => {
    const base = tmp();
    const { tool, context, asserts } = harness({ base });
    // path.relative() from the session dir to node is "../.."-shaped: the
    // user wrote a relative path, but it resolves outside the session.
    const rel = path.relative(base, process.execPath);
    const r = await tool.execute({ argv: [rel, "-e", "0"] }, context);
    assert.equal(r.metadata.error, undefined);
    const ext = asserts.find((a) => a.action === "external_directory");
    assert.ok(ext, "the resolved executable path is checked, not the literal argv[0]");
    assert.ok(ext.metadata.paths.includes(resolveRealPath(process.execPath)));
    const shell = asserts.find((a) => a.action === "shell");
    assert.equal(path.isAbsolute(shell.metadata.exe), true);
    assert.equal(fs.existsSync(shell.metadata.exe), true);
});

test("a missing node on the effective PATH produces an actionable hint", async () => {
    const map = {
        bins: new Map([["mytool", {
            exe: "node", args: ["missing-entry.js"], version: "1.0.0", pkg: "mytool",
        }]]),
        shims: new Map(),
    };
    const { tool, context } = harness({ map, toolOptions: { spawn: () => assert.fail("unexpected spawn") } });
    const r = await tool.execute({ argv: ["mytool"], env: { PATH: "" } }, context);
    assert.equal(r.metadata.error, "spawn-failed");
    assert.equal(r.metadata.code, "ENOENT");
    assert.match(r.metadata.hint, /node was not found on PATH/);
});

// ---------------------------------------------------------------------------
// Grandchildren inheriting the stdio pipes must not hang the tool
// ---------------------------------------------------------------------------

// The direct child spawns a grandchild with stdio: "inherit", so the
// grandchild holds the tool's stdout/stderr pipes open long after the direct
// child is gone. 'close' waits for EOF on those pipes; only the exit grace
// timer can settle the call.
const grandchildScript = (exitAfterMs) => [
    "const { spawn } = require('node:child_process');",
    `spawn(${JSON.stringify(process.execPath)}, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit' });`,
    exitAfterMs === null
        ? "setTimeout(() => {}, 10000);"
        : `setTimeout(() => process.exit(0), ${exitAfterMs});`,
].join(" ");

test("the exit grace is short enough not to stall the tool", () => {
    assert.ok(EXIT_GRACE_MS > 0 && EXIT_GRACE_MS < 10_000);
});

test("a timeout still settles when a grandchild keeps stdio open", async () => {
    const { tool, context } = harness();
    const start = Date.now();
    const r = await tool.execute({
        argv: nodeScript(grandchildScript(null)),
        timeout_ms: 300,
    }, context);
    assert.equal(r.metadata.killed, "timeout");
    assert.equal(r.metadata.error, undefined);
    assert.ok(Date.now() - start < 6000, "settled without waiting for the grandchild");
});

test("a normal exit still settles when a grandchild keeps stdio open", async () => {
    const { tool, context } = harness();
    const start = Date.now();
    const r = await tool.execute({ argv: nodeScript(grandchildScript(250)) }, context);
    assert.equal(r.metadata.killed, "none");
    assert.equal(r.metadata.exit, 0);
    assert.ok(Date.now() - start < 6000, "settled without waiting for the grandchild");
});

// Windows/libuv does not let a grandchild re-inherit an anonymous stdio pipe,
// so the real-process tests above cannot force a delayed 'close' there. Drive
// the same path deterministically with a child that emits 'exit' but never
// 'close', keeping its stdout/stderr open.
function fakeChild({ exitAfterMs = 10, code = 0, signal = null } = {}) {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killSignal = null;
    child.kill = (sig) => {
        child.killSignal = sig;
        clearTimeout(child.exitTimer);
        setImmediate(() => child.emit("exit", null, sig));
    };
    queueMicrotask(() => child.emit("spawn"));
    if (exitAfterMs !== null) {
        child.exitTimer = setTimeout(() => child.emit("exit", code, signal), exitAfterMs);
    }
    return child;
}

const graceHarness = (childRef) => harness({
    toolOptions: {
        exitGraceMs: 50,
        spawn: () => {
            childRef.current = fakeChild(childRef.spec ?? {});
            return childRef.current;
        },
    },
});

test("the exit grace settles with real exit info when stdio never reaches EOF", async () => {
    const ref = { spec: { exitAfterMs: 10, code: 7 }, current: null };
    const { tool, context } = graceHarness(ref);
    const start = Date.now();
    const r = await tool.execute({ argv: nodeScript("0") }, context);
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.metadata.exit, 7, "the 'exit' code is preserved");
    assert.equal(r.metadata.killed, "none");
    assert.ok(Date.now() - start < 2000, "did not wait indefinitely for 'close'");
    assert.match(r.output.stream_errors, /stdout: pipe did not reach EOF/);
    assert.match(r.content, /stderr: pipe did not reach EOF/);
    assert.equal(ref.current.stdout.destroyed, true);
    assert.equal(ref.current.stderr.destroyed, true);
    assert.equal(ref.current.stdin.destroyed, true);
});

test("a timeout settles through the exit grace even without 'close'", async () => {
    const ref = { spec: { exitAfterMs: null }, current: null };
    const { tool, context } = graceHarness(ref);
    const r = await tool.execute({ argv: nodeScript("0"), timeout_ms: 20 }, context);
    assert.equal(r.metadata.killed, "timeout");
    assert.equal(r.metadata.exit, "SIGKILL");
    assert.equal(ref.current.killSignal, "SIGKILL");
    assert.equal(ref.current.stdout.destroyed, true);
});

test("a normal exit disarms the timeout so the exit grace is not reported as a timeout", async () => {
    const ref = { spec: { exitAfterMs: 10, code: 0 }, current: null };
    const { tool, context } = graceHarness(ref);
    const r = await tool.execute({ argv: nodeScript("0"), timeout_ms: 30 }, context);
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.metadata.exit, 0);
    assert.equal(r.metadata.killed, "none");
    assert.equal(ref.current.killSignal, null, "an exited child was not killed by the timeout");
    assert.match(r.output.stream_errors, /stdout: pipe did not reach EOF/);
});

test("a session stop during the exit grace preserves the completed exit", async () => {
    const controller = new AbortController();
    const { tool, context } = harness({
        toolOptions: {
            exitGraceMs: 50,
            spawn: () => {
                const child = fakeChild({ code: 0 });
                // Abort after the tool's exit listener has run, before close.
                child.once("exit", () => queueMicrotask(() => controller.abort()));
                return child;
            },
            killTree: () => assert.fail("the exited process should not be killed"),
        },
    });
    const { output } = await tool.execute({ argv: nodeScript("0") }, { ...context, signal: controller.signal });
    assert.equal(controller.signal.aborted, true);
    assert.equal(output.exit, 0);
    assert.equal(output.killed, "none");
    assert.match(output.stream_errors, /stdout: pipe did not reach EOF/);
});

test("a normal 'close' clears the exit grace so streams are left intact", async () => {
    const ref = { spec: { exitAfterMs: 10, code: 0 }, current: null };
    const { tool, context } = graceHarness(ref);
    const promise = tool.execute({ argv: nodeScript("0") }, context);
    // Let 'exit' arm the grace timer, then deliver a real 'close' first.
    await new Promise((resolve) => setTimeout(resolve, 25));
    ref.current.emit("close", 0, null);
    const r = await promise;
    assert.equal(r.metadata.exit, 0);
    // Past the grace deadline: if the timer had not been cleared it would have
    // destroyed these streams and settled a second time.
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(ref.current.stdout.destroyed, false);
    assert.equal(ref.current.stderr.destroyed, false);
});

// ---------------------------------------------------------------------------
// Output-file backpressure
// ---------------------------------------------------------------------------

// Regression: resume() used to remove the writer's error/close listeners on
// the first pause/resume cycle. A file error during a later pause then left
// child.stdout paused, so the tool waited for timeout_ms and reported
// killed=timeout instead of the real exit.
test("an output file error after a pause/resume cycle still releases the child", async (t) => {
    const original = fs.createWriteStream;
    let writerCreated;
    const writerReady = new Promise((resolve) => { writerCreated = resolve; });
    // createWriteStream is the one stream the tool opens internally, so this
    // stands in for a file that fails mid-write. Every write() returns false to
    // force a pause on each chunk.
    fs.createWriteStream = () => {
        const w = new EventEmitter();
        w.writable = true;
        w.destroyed = false;
        w.write = () => false;
        w.end = () => { w.writable = false; w.emit("finish"); };
        w.destroy = () => { w.destroyed = true; w.writable = false; w.emit("close"); };
        writerCreated(w);
        return w;
    };
    t.after(() => { fs.createWriteStream = original; });

    let child;
    const { tool, context } = harness({
        toolOptions: {
            exitGraceMs: 50,
            spawn: () => {
                child = new EventEmitter();
                child.stdout = new PassThrough();
                child.stderr = new PassThrough();
                child.stdin = new PassThrough();
                child.killSignal = null;
                child.kill = (sig) => {
                    child.killSignal = sig;
                    setImmediate(() => {
                        child.emit("exit", null, sig);
                        child.emit("close", null, sig);
                    });
                };
                child.stdout.on("end", () => {
                    child.emit("exit", 0, null);
                    child.emit("close", 0, null);
                });
                queueMicrotask(() => child.emit("spawn"));
                return child;
            },
        },
    });

    const promise = tool.execute({
        argv: nodeScript("0"),
        stdout_file: "out.bin",
        timeout_ms: 1000,
    }, context);

    const w = await writerReady;
    await new Promise((r) => setImmediate(r));

    // First chunk -> pause; drain -> resume (this used to strip the error/close
    // listeners). Second chunk -> pause again.
    child.stdout.write(Buffer.from("a".repeat(1000)));
    await new Promise((r) => setImmediate(r));
    w.emit("drain");
    await new Promise((r) => setImmediate(r));
    child.stdout.write(Buffer.from("b".repeat(1000)));
    await new Promise((r) => setImmediate(r));

    // The output file dies while the child stream is paused for the 2nd time.
    w.emit("error", new Error("ENOSPC"));
    await new Promise((r) => setImmediate(r));
    assert.equal(child.stdout.isPaused(), false, "the paused child stream was released");

    child.stdout.end();
    child.stderr.end();

    const r = await promise;
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.metadata.killed, "none", "the timeout never fired");
    assert.equal(r.metadata.exit, 0);
    assert.equal(child.killSignal, null, "the child was never killed");
    assert.match(r.metadata.stream_errors ?? "", /ENOSPC/);
    assert.match(r.content, /\nstream_errors=stdout_file: ENOSPC\n/);
});

// ---------------------------------------------------------------------------
// Process-tree kills on timeout/stop
// ---------------------------------------------------------------------------

test("killTree signals the whole process group on POSIX", () => {
    const calls = [];
    const child = {
        pid: 4321,
        exitCode: null,
        signalCode: null,
        kill: (sig) => calls.push(["direct", sig]),
    };
    killTree(child, {
        platform: "linux",
        kill: (pid, sig) => calls.push(["group", pid, sig]),
    });
    assert.deepEqual(calls[0], ["group", -4321, "SIGKILL"]);
    assert.deepEqual(calls[1], ["direct", "SIGKILL"], "the direct child is killed too");
});

test("killTree avoids a possibly-reused pgid once the child has exited", () => {
    const calls = [];
    const child = {
        pid: 4321,
        exitCode: 0,
        signalCode: null,
        kill: (sig) => calls.push(["direct", sig]),
    };
    killTree(child, {
        platform: "linux",
        kill: () => { throw new Error("must not signal a reused pgid"); },
    });
    assert.deepEqual(calls, [["direct", "SIGKILL"]]);
});

test("killTree starts taskkill /T before the direct child dies on Windows", () => {
    const order = [];
    const killer = new EventEmitter();
    const child = { pid: 9999, kill: () => order.push("direct") };
    killTree(child, {
        platform: "win32",
        spawn: (exe, args, opts) => {
            order.push([exe, args, opts.shell, opts.windowsHide]);
            return killer;
        },
    });
    assert.deepEqual(order[0], ["taskkill", ["/T", "/F", "/PID", "9999"], false, true]);
    assert.equal(order.length, 1, "the root stays alive during enumeration");
    killer.emit("exit", 1);
    assert.equal(order[1], "direct");
    assert.equal(order.length, 2);
});

test("Windows skips exited roots and avoids a second kill after taskkill succeeds", () => {
    const killer = new EventEmitter();
    const child = { pid: 9999, kill: () => assert.fail("unexpected direct kill") };
    killTree(child, { platform: "win32", spawn: () => killer });
    child.exitCode = 1;
    killer.emit("exit", 0);
    let spawned = false;
    killTree(child, { platform: "win32", spawn: () => { spawned = true; return killer; } });
    assert.equal(spawned, false);
});

test("Windows taskkill errors and stalls trigger exactly one direct fallback", async () => {
    for (const failure of ["error", "stall"]) {
        const calls = [];
        const killer = new EventEmitter();
        killer.kill = () => calls.push("helper");
        const child = { pid: 9999, kill: (signal) => calls.push(signal) };
        killTree(child, { platform: "win32", spawn: () => killer });
        if (failure === "error") killer.emit("error", new Error("unavailable"));
        else await new Promise((resolve) => setTimeout(resolve, 1100));
        killer.emit("exit", 1);
        assert.deepEqual(calls, failure === "error" ? ["SIGKILL"] : ["SIGKILL", "helper"]);
    }
});

test("killTree falls back to the direct kill when a child has no pid", () => {
    let sig = null;
    killTree(
        { kill: (s) => { sig = s; } },
        { platform: "linux", kill: () => { throw new Error("unexpected group kill"); } },
    );
    assert.equal(sig, "SIGKILL");
});

test("spawn requests a dedicated process group on POSIX", async () => {
    let opts = null;
    const { tool, context } = harness({
        toolOptions: {
            exitGraceMs: 50,
            spawn: (_exe, _args, o) => {
                opts = o;
                return fakeChild({ exitAfterMs: 5, code: 0 });
            },
        },
    });
    await tool.execute({ argv: nodeScript("0") }, context);
    assert.equal(opts.detached, process.platform !== "win32");
    assert.equal(opts.shell, false);
    assert.equal(opts.windowsHide, true);
});

test("the process tree is killed only on timeout and session stop", { timeout: 15_000 }, async () => {
    const treeKills = [];
    const spy = (child) => {
        treeKills.push(child.pid ?? "fake");
        return killTree(child);
    };

    const normal = harness({ toolOptions: { killTree: spy } });
    const r = await normal.tool.execute({ argv: nodeScript("process.stdout.write('ok')") }, normal.context);
    assert.equal(r.metadata.killed, "none");
    assert.equal(treeKills.length, 0, "normal completion leaves descendants running");

    const timeout = harness({ toolOptions: { killTree: spy } });
    const r2 = await timeout.tool.execute({
        argv: nodeScript("setTimeout(() => {}, 10000)"),
        timeout_ms: 200,
    }, timeout.context);
    assert.equal(r2.metadata.killed, "timeout");
    assert.match(r2.content, /\nkilled=timeout(?:\n|$)/);
    assert.equal(treeKills.length, 1);

    const ac = new AbortController();
    const stop = harness({ toolOptions: { killTree: spy } });
    stop.context.signal = ac.signal;
    const promise = stop.tool.execute({ argv: nodeScript("setTimeout(() => {}, 10000)") }, stop.context);
    setTimeout(() => ac.abort(), 100);
    const r3 = await promise;
    assert.equal(r3.metadata.killed, "session-stop");
    assert.match(r3.content, /\nkilled=session-stop(?:\n|$)/);
    assert.equal(treeKills.length, 2);
});

// The child writes its grandchild's PID to a marker file, then idles. Waiting
// for a complete marker makes the integration tests independent of how long
// the child takes to start under a loaded test runner.
const descendantScript = (marker) => [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    `const g = spawn(${JSON.stringify(process.execPath)}, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore', windowsHide: true });`,
    `fs.writeFileSync(${JSON.stringify(marker)}, String(g.pid));`,
    "setTimeout(() => {}, 30000);",
].join(" ");

const readGrandPid = (marker) => {
    try {
        const n = Number(fs.readFileSync(marker, "utf8").trim());
        return Number.isInteger(n) && n > 0 ? n : null;
    } catch { return null; }
};

const waitForMarker = async (marker) => {
    for (let i = 0; i < 150; i++) {
        const pid = readGrandPid(marker);
        if (pid !== null) return pid;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return null;
};

const isAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
};

const assertTreeKilled = async (t, trigger, onMarker) => {
    const base = tmp();
    const marker = path.join(base, "grandchild.pid");
    let grandPid = null;
    t.after(() => {
        if (grandPid) { try { process.kill(grandPid, "SIGKILL"); } catch {} }
    });
    const { tool, context } = harness({ base });
    const promise = trigger({ tool, context, marker });
    grandPid = await waitForMarker(marker);
    assert.notEqual(grandPid, null, "the child reported its grandchild");
    onMarker?.();
    const r = await promise;
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(isAlive(grandPid), false, "the grandchild was killed with the tree");
    if (process.platform === "win32") assert.ok([1, "SIGKILL"].includes(r.metadata.exit));
    else assert.equal(r.metadata.exit, "SIGKILL");
    return r;
};

test("timeout kills descendants, not just the direct child", async (t) => {
    const r = await assertTreeKilled(t, ({ tool, context, marker }) =>
        tool.execute({ argv: nodeScript(descendantScript(marker)), timeout_ms: 2000 }, context));
    assert.equal(r.metadata.killed, "timeout");
});

test("session stop kills descendants, not just the direct child", async (t) => {
    const ac = new AbortController();
    const r = await assertTreeKilled(t, ({ tool, context, marker }) => {
        context.signal = ac.signal;
        return tool.execute({ argv: nodeScript(descendantScript(marker)), timeout_ms: 10_000 }, context);
    }, () => ac.abort());
    assert.equal(r.metadata.killed, "session-stop");
});

test("external_directory can deny ancestor npm scripts and native bins before launch", async () => {
    const root = tmp();
    const base = path.join(root, "project");
    const pkg = path.join(root, "node_modules", "parent-cli");
    fs.mkdirSync(base);
    fs.mkdirSync(pkg, { recursive: true });
    const bin = { "parent-cli": "cli.js", native: "native.exe" };
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "parent-cli", bin }));
    for (const [name, file] of Object.entries(bin)) {
        const entry = path.join(pkg, file);
        fs.writeFileSync(entry, "");
        const { tool, context, asserts } = harness({
            base,
            permission(request) {
                if (request.action === "external_directory") throw new Error("outside checkout");
            },
        });
        await assert.rejects(tool.execute({ argv: [name] }, context), /outside checkout/);
        assert.deepEqual(asserts.map((a) => a.action), ["external_directory"]);
        assert.deepEqual(asserts[0].metadata.paths, [resolveRealPath(entry)]);
        assert.deepEqual(asserts[0].resources, [path.join(resolveRealPath(pkg), "*")]);
    }
});

test("resolves and runs a project-local node_modules bin by bare name", async () => {
    const base = tmp();
    const pkgDir = path.join(base, "node_modules", "local-echo");
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({
        name: "local-echo",
        version: "1.0.0",
        bin: { "local-echo": "cli.js" },
    }));
    fs.writeFileSync(path.join(pkgDir, "cli.js"), "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    const { tool, context } = harness({ base });
    const r = await tool.execute({ argv: ["local-echo", "$='ok'", "привет"] }, context);
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.metadata.exit, 0);
    assert.match(r.metadata.resolved, /local npm bin/);
    assert.deepEqual(JSON.parse(r.output.stdout), ["$='ok'", "привет"]);
});

test("env overrides are merged into the child environment and validated", async () => {
    const { tool, context } = harness();
    const r = await tool.execute({
        argv: nodeScript("process.stdout.write(process.env.PROC_EXEC_TEST_VAR ?? '')"),
        env: { PROC_EXEC_TEST_VAR: "hello-env" },
    }, context);
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.output.stdout, "hello-env");

    assert.equal((await tool.execute({ argv: nodeScript("0"), env: "bad" }, context)).metadata.error, "invalid-env");
    assert.equal((await tool.execute({ argv: nodeScript("0"), env: { "A=B": "1" } }, context)).metadata.error, "invalid-env");
    assert.equal((await tool.execute({ argv: nodeScript("0"), env: { OK: 123 } }, context)).metadata.error, "invalid-env");
});

test("bare executables and npm launchers use the per-call PATH", async () => {
    const base = tmp();
    const entry = path.join(base, "entry.js");
    fs.writeFileSync(entry, "process.stdout.write('npm entry')");
    const map = {
        bins: new Map([["proc-exec-test-path", {
            exe: "node", args: [entry], version: "1.0.0", pkg: "proc-exec-test-path",
        }]]),
        shims: new Map(),
    };
    const { tool, context, asserts } = harness({ base, map });
    // Under Bun, process.execPath can point to the OpenCode executable.
    const nodePath = process.versions.bun ? Bun.which("node") : process.execPath;
    assert.ok(nodePath, "the npm launcher test requires node on PATH");
    const nodeDir = path.dirname(nodePath);
    const pathKey = process.platform === "win32" ? "Path" : "PATH";
    const env = { [pathKey]: nodeDir };

    const missing = await tool.execute({ argv: ["node"], env: { [pathKey]: "" } }, context);
    assert.equal(missing.output.error, "not-found");

    const direct = await tool.execute({ argv: ["node", "-e", "process.stdout.write('direct')"], env }, context);
    assert.equal(direct.output.stdout, "direct");
    assert.equal(direct.output.resolved, "PATH");

    const npm = await tool.execute({ argv: ["proc-exec-test-path"], env }, context);
    assert.equal(npm.output.stdout, "npm entry");
    const shell = asserts.filter(({ action }) => action === "shell").at(-1);
    assert.equal(path.dirname(shell.metadata.exe), nodeDir);
    assert.deepEqual(shell.resources.slice(0, 2), ["proc-exec-test-path", renderCommandLine([shell.metadata.exe, entry])]);
    assert.equal(shell.resources[2], `proc_exec ${JSON.stringify(shell.metadata.launch)}`);
    assert.deepEqual(shell.save, []);
});

test("inline stdin delivers UTF-8 text and rejects conflict with stdin_file", async () => {
    const base = tmp();
    const inFile = path.join(base, "in.txt");
    fs.writeFileSync(inFile, "from-file");
    const { tool, context } = harness({ base });

    const payload = '{"selector":"[data-label$=\\"привет\\"]"}\n';
    const r = await tool.execute({
        argv: nodeScript("const chunks = []; process.stdin.on('data', c => chunks.push(c)); process.stdin.on('end', () => process.stdout.write(Buffer.concat(chunks)));"),
        stdin: payload,
    }, context);
    assert.equal(r.metadata.error, undefined);
    assert.equal(r.output.stdout, payload);

    assert.equal((await tool.execute({ argv: nodeScript("0"), stdin: 42 }, context)).metadata.error, "invalid-stdin");
    assert.equal((await tool.execute({ argv: nodeScript("0"), stdin: "x", stdin_file: inFile }, context)).metadata.error, "conflicting-stdin");
});

test("streams best-effort progress updates when context.progress is provided", async () => {
    const { tool, context } = harness();
    const updates = [];
    context.progress = async (update) => {
        updates.push(update);
        if (updates.length === 1) throw new Error("transient ui error");
    };
    const r = await tool.execute({
        argv: nodeScript("process.stdout.write('part1'); setTimeout(() => process.stdout.write('part2'), 300);"),
    }, context);
    assert.equal(r.metadata.exit, 0);
    assert.equal(r.output.stdout, "part1part2");
    assert.ok(updates.length >= 1, "at least one progress update was emitted");
    assert.equal(updates[0].stdout, "part1");
});
