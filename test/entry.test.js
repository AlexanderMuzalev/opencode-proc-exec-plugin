import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as mod from "node:module";

// Resolve @opencode/plugin to a local stand-in before importing the entry.
const stub = new URL("../fixtures/stub-plugin.mjs", import.meta.url).href;
if (process.versions.bun) {
    const { mock } = await import("bun:test");
    const sdk = await import(stub);
    mock.module("@opencode/plugin", () => sdk);
} else if (typeof mod.registerHooks === "function") {
    mod.registerHooks({
        resolve(specifier, context, next) {
            if (specifier === "@opencode/plugin") return { url: stub, shortCircuit: true };
            return next(specifier, context);
        },
    });
} else {
    mod.register("../fixtures/stub-loader.mjs", import.meta.url);
}
const { default: plugin } = await import("../index.js");

const roots = [];
const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "proc-exec-entry-"));
    roots.push(d);
    return d;
};
after(() => {
    for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

test("setup registers proc_exec through ctx.tool.transform", async () => {
    const base = tmp();
    const added = [];
    let disposed = false;
    const ctx = {
        options: { npmPrefix: path.join(base, "npm-prefix") },
        location: { directory: base },
        session: { get: async () => ({ location: { directory: base } }) },
        permission: { assert: async () => {} },
        tool: {
            transform: async (cb) => {
                cb({ add: (tool) => added.push(tool) });
                return { dispose: async () => { disposed = true; } };
            },
        },
    };

    const cleanup = await plugin.setup(ctx);
    assert.equal(plugin.id, "proc-exec");
    assert.equal(added.length, 1);
    const tool = added[0];
    assert.equal(tool.name, "proc_exec");
    assert.equal(tool.options.codemode, true);
    assert.equal(tool.input.required.includes("argv"), true);
    assert.equal(tool.input.additionalProperties, false);
    assert.equal(typeof tool.execute, "function");
    assert.match(tool.description, /no shell parsing/);
    assert.equal(typeof cleanup, "function");
    await cleanup();
    assert.equal(disposed, true);
});

test("the registered tool actually runs a process", async () => {
    const base = tmp();
    let tool;
    const ctx = {
        options: { npmPrefix: path.join(base, "npm-prefix"), inlineLimit: 5 },
        location: { directory: base },
        session: { get: async () => ({ location: { directory: base } }) },
        permission: { assert: async () => {} },
        tool: {
            transform: async (cb) => {
                cb({ add: (t) => { tool = t; } });
                return { dispose: async () => {} };
            },
        },
    };
    await plugin.setup(ctx);
    const context = {
        sessionID: "ses_test",
        agent: "build",
        messageID: "msg_test",
        id: "call_test",
        signal: new AbortController().signal,
    };
    const argv = [process.execPath, "-e", "process.stdout.write('entry-ok')"];
    const result = await tool.execute({ argv }, context);
    assert.equal(result.metadata.exit, 0);
    assert.equal(result.metadata.inline_limit, 5);
    assert.equal(result.output.stdout, "entry");
    const override = await tool.execute({ argv, inline_limit: 8 }, context);
    assert.match(override.content, /entry-ok/);
    assert.equal(override.output.inline_truncated, "no");
});

test("the npm bin map is rebuilt on every call (fresh global install)", async () => {
    const base = tmp();
    const prefix = path.join(base, "npm-prefix");
    let tool;
    const ctx = {
        options: { npmPrefix: prefix },
        location: { directory: base },
        session: { get: async () => ({ location: { directory: base } }) },
        permission: { assert: async () => {} },
        tool: {
            transform: async (cb) => {
                cb({ add: (t) => { tool = t; } });
                return { dispose: async () => {} };
            },
        },
    };
    const context = {
        sessionID: "ses_test",
        agent: "build",
        messageID: "msg_test",
        id: "call_test",
        signal: new AbortController().signal,
    };
    await plugin.setup(ctx);

    const before = await tool.execute({ argv: ["fresh-tool"] }, context);
    assert.equal(before.metadata.error, "not-found");

    // No config save or restart: the package appears after setup() ran.
    const dir = path.join(prefix, "node_modules", "fresh-tool");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
        name: "fresh-tool",
        version: "1.0.0",
        bin: { "fresh-tool": "cli.js" },
    }));
    fs.writeFileSync(path.join(dir, "cli.js"), "process.stdout.write('fresh-ok')");

    const after = await tool.execute({ argv: ["fresh-tool"] }, context);
    assert.equal(after.metadata.error, undefined);
    assert.equal(after.metadata.exit, 0);
    assert.match(after.metadata.resolved, /npm bin/);
    assert.match(after.content, /fresh-ok/);
});
