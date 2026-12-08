// Fallback loader for Node versions without module.registerHooks.
export function resolve(specifier, context, next) {
    if (specifier === "@opencode/plugin") {
        return { url: new URL("./stub-plugin.mjs", import.meta.url).href, shortCircuit: true };
    }
    return next(specifier, context);
}
