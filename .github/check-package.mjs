// CI copies this file beside the consumer's node_modules so imports resolve
// from the installed tarball, independently of the checkout and test loader.
import assert from "node:assert/strict";
import plugin from "opencode-proc-exec-plugin";

const directory = process.cwd();
const tools = new Map();
const permissions = [];
const cleanup = await plugin.setup({
    location: { directory },
    session: { get: async () => ({ location: { directory } }) },
    permission: { assert: async ({ action }) => permissions.push(action) },
    tool: {
        transform: async (edit) => {
            edit({ add: (tool) => tools.set(tool.name, tool) });
        },
    },
});

try {
    const tool = tools.get("proc_exec");
    assert.ok(tool, "proc_exec must be registered by the packaged plugin");
    const result = await tool.execute({ argv: [process.execPath, "--version"] }, {
        agent: "build",
        sessionID: "ses_smoke",
        messageID: "msg_smoke",
        id: "call_smoke",
        signal: new AbortController().signal,
    });
    assert.ok(permissions.includes("shell"));
    assert.equal(result.output.exit, 0, result.content);
    assert.equal(result.output.stdout.trim(), process.version);
} finally {
    await cleanup?.();
}
