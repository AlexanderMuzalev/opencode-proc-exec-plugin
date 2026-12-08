// Test-only stand-in for @opencode/plugin. Plugin.define just returns the
// definition so the entry can be exercised without installing the SDK.
export const Plugin = {
    define(definition) {
        return definition;
    },
};
