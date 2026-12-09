// proc-exec plugin entry. The tool logic lives in tool.js so it can be tested
// without loading @opencode/plugin; this file only wires it into the server.

import { Plugin } from "@opencode/plugin";
import { buildShimMap, npmPrefix } from "./resolver.js";
import { createTool } from "./tool.js";

export default Plugin.define({
    id: "proc-exec",
    async setup(ctx) {
        const prefix = npmPrefix(ctx.options?.npmPrefix);
        // Rebuilt on every call: a fresh global npm install is picked up
        // immediately, with no config save or restart required.
        const getShimMap = () => buildShimMap(prefix);
        const registration = await ctx.tool.transform((editor) => {
            editor.add(createTool(ctx, getShimMap));
        });
        return () => registration?.dispose?.();
    },
});
