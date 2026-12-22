import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    buildShimMap,
    compareVersions,
    findLocalNpmBin,
    findOnPath,
    npmPrefix,
    resolveCommand,
} from "../resolver.js";

const WIN = process.platform === "win32";
const roots = [];
const tmp = () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "proc-exec-resolver-"));
    roots.push(d);
    return d;
};
const emptyMap = () => ({ bins: new Map(), shims: new Map() });

function pkg(prefix, name, body) {
    const dir = path.join(prefix, "node_modules", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(body));
    return dir;
}

after(() => {
    for (const d of roots) fs.rmSync(d, { recursive: true, force: true });
});

test("npmPrefix: override wins, APPDATA is the Windows default", (t) => {
    assert.equal(npmPrefix("C:/custom/prefix"), "C:/custom/prefix");
    assert.equal(npmPrefix(""), npmPrefix(undefined));
    const old = process.env.APPDATA;
    if (WIN) {
        process.env.APPDATA = path.join(tmp(), "Roaming");
        t.after(() => { process.env.APPDATA = old; });
        assert.equal(npmPrefix(undefined), path.join(process.env.APPDATA, "npm"));
    } else {
        delete process.env.APPDATA;
        t.after(() => { process.env.APPDATA = old; });
        assert.equal(npmPrefix(undefined), null);
    }
});

test("compareVersions is semver: numeric prerelease identifiers, build metadata, prerelease < release", () => {
    assert.equal(compareVersions("1.0.0", "1.0.0"), 0);
    assert.equal(compareVersions("1.2.0", "1.10.0"), -1);
    assert.equal(compareVersions("2.0.0", "1.99.99"), 1);
    assert.equal(compareVersions("1.0.0-beta.1", "1.0.0"), -1);
    assert.equal(compareVersions("1.0.0", "1.0.0-rc.1"), 1);
    assert.equal(compareVersions("1.0.0-alpha", "1.0.0-beta"), -1);
    assert.equal(compareVersions("1.0.0-1", "1.0.0-alpha"), -1);
    assert.equal(compareVersions("1.0.0-alpha.2", "1.0.0-alpha.10"), -1);
    assert.equal(compareVersions("1.0.0+build.5", "1.0.0+build.9"), 0);
    assert.equal(compareVersions("v2.4.5", "2.4.5"), 0);
});

test("buildShimMap reads top-level and scoped bins, skips shell shims", () => {
    const prefix = tmp();
    pkg(prefix, "plain", {
        name: "plain",
        version: "1.0.0",
        bin: { plain: "bin/plain.js" },
    });
    pkg(prefix, "@scope/nested", {
        name: "@scope/nested",
        version: "2.0.0",
        bin: "cli.js",
    });
    pkg(prefix, "native", {
        name: "native",
        version: "1.0.0",
        bin: { native: "bin/native.exe" },
    });
    pkg(prefix, "scripted", {
        name: "scripted",
        version: "1.0.0",
        bin: { scripted: "bin/run.cmd" },
    });
    const broken = path.join(prefix, "node_modules", "broken");
    fs.mkdirSync(broken, { recursive: true });
    fs.writeFileSync(path.join(broken, "package.json"), "{ invalid");

    const map = buildShimMap(prefix);
    const plain = map.bins.get("plain");
    assert.equal(plain.exe, "node");
    assert.deepEqual(plain.args, [path.join(prefix, "node_modules", "plain", "bin", "plain.js")]);
    assert.equal(map.bins.get("nested").exe, "node");
    assert.equal(map.bins.get("native").exe, path.join(prefix, "node_modules", "native", "bin", "native.exe"));
    assert.deepEqual(map.bins.get("native").args, []);
    assert.equal(map.bins.get("scripted"), undefined);
    assert.equal(map.shims.get("scripted"), path.join(prefix, "node_modules", "scripted", "bin", "run.cmd"));
});

test("buildShimMap: higher version wins, including prerelease vs release", () => {
    const prefix = tmp();
    pkg(prefix, "aaa-old", {
        name: "aaa-old",
        version: "1.0.0-beta.1",
        bin: { dup: "old.js" },
    });
    pkg(prefix, "zzz-release", {
        name: "zzz-release",
        version: "1.0.0",
        bin: { dup: "release.js" },
    });
    const map = buildShimMap(prefix);
    assert.equal(map.bins.get("dup").version, "1.0.0");
    assert.equal(map.bins.get("dup").pkg, "zzz-release");
});

test("buildShimMap tolerates a missing or empty prefix", () => {
    assert.deepEqual(buildShimMap(null), emptyMap());
    assert.deepEqual(buildShimMap(path.join(tmp(), "nope")), emptyMap());
});

test("malformed package metadata does not interrupt global or local bin lookup", () => {
    const root = tmp();
    pkg(root, "null-package", null);
    pkg(root, "bad-name", { name: 123, bin: "cli.js" });
    pkg(root, "bad-version", { name: "bad-version", version: { toString: 1 }, bin: "cli.js" });
    pkg(root, "bad-bin", { name: "bad-bin", bin: ["cli.js"] });
    const valid = pkg(root, "tools", { name: "tools", bin: { bad: 42, good: "good.js" } });
    const map = buildShimMap(root);
    assert.deepEqual([...map.bins.keys()], ["good"]);
    assert.deepEqual(findLocalNpmBin("good", root).hit.args, [path.join(valid, "good.js")]);
    assert.equal(findLocalNpmBin("bad-name", root), null);
});

test("findOnPath finds real executables and reports shell shims", (t) => {
    const dir = tmp();
    const exe = path.join(dir, WIN ? "mytool.exe" : "mytool");
    fs.writeFileSync(exe, "x");
    if (!WIN) fs.chmodSync(exe, 0o755);
    if (WIN) fs.writeFileSync(path.join(dir, "shimtool.cmd"), "x");

    const old = process.env.PATH;
    process.env.PATH = dir;
    t.after(() => { process.env.PATH = old; });

    assert.equal(findOnPath("mytool").exe, exe);
    assert.equal(findOnPath("does-not-exist-xyz").exe, undefined);
    if (WIN) {
        const shim = path.join(dir, "shimtool.cmd");
        assert.equal(findOnPath("shimtool").shim, shim);
        assert.equal(resolveCommand("shimtool", emptyMap()).error, "shell-shim");
    }
    assert.equal(resolveCommand("mytool", emptyMap()).via, "PATH");
});

test("findOnPath ignores non-executable files on POSIX", (t) => {
    if (WIN) return t.skip("POSIX-only: filesystem executable bit");
    const dir = tmp();
    const plain = path.join(dir, "plainfile");
    fs.writeFileSync(plain, "x"); // mode 0644
    const old = process.env.PATH;
    process.env.PATH = dir;
    t.after(() => { process.env.PATH = old; });
    assert.equal(findOnPath("plainfile").exe, undefined);
});

test("PATH lookup anchors relative entries at the command cwd", () => {
    const cwd = tmp();
    const bin = path.join(cwd, "bin");
    fs.mkdirSync(bin);
    const exe = path.join(bin, WIN ? "relative-tool.exe" : "relative-tool");
    fs.writeFileSync(exe, "placeholder", { mode: 0o755 });
    assert.equal(resolveCommand("relative-tool", emptyMap(), { cwd, pathValue: "bin" }).exe, exe);
    assert.equal(resolveCommand("relative-tool", emptyMap(), { cwd, pathValue: "" }).error, "not-found");
});

test("resolveCommand: validation, explicit paths and clear failures", () => {
    assert.equal(resolveCommand("", emptyMap()).error, "empty-command");
    assert.equal(resolveCommand("   ", emptyMap()).error, "empty-command");
    assert.equal(resolveCommand("C:/tools/run.cmd", emptyMap()).error, "shell-shim");
    assert.equal(resolveCommand("./run.ps1", emptyMap()).error, "shell-shim");
    const explicit = "C:/tools/tool.exe";
    assert.deepEqual(resolveCommand(explicit, emptyMap()), {
        exe: explicit,
        args: [],
        via: "explicit path",
    });
    const missing = resolveCommand("definitely-not-a-real-command-xyz", emptyMap());
    assert.equal(missing.error, "not-found");
    assert.match(missing.hint, /PATH/);
});

test("resolveCommand prefers the npm bin over PATH, and reports shim targets", () => {
    const real = path.join(tmp(), "real.exe");
    const bins = new Map([["mytool", { exe: real, args: [], version: "2.0.0", pkg: "mytool" }]]);
    const map = { bins, shims: new Map([["shimbin", path.join(tmp(), "run.cmd")]]) };
    const hit = resolveCommand("mytool", map);
    assert.equal(hit.exe, real);
    assert.match(hit.via, /npm bin/);
    assert.equal(resolveCommand("shimbin", map).error, "shell-shim");
});

test("findOnPath handles quoted PATH entries", (t) => {
    const dir = tmp();
    const name = WIN ? "quoted.exe" : "quoted";
    const exe = path.join(dir, name);
    fs.writeFileSync(exe, "x");
    if (!WIN) fs.chmodSync(exe, 0o755);
    const old = process.env.PATH;
    process.env.PATH = `"${dir}"`;
    t.after(() => { process.env.PATH = old; });
    assert.equal(findOnPath(name).exe, exe);
});

test("findOnPath does not append a second extension to a name that has one", (t) => {
    if (!WIN) return t.skip("Windows-only: .exe/.com PATH probing");
    const dir = tmp();
    const exe = path.join(dir, "already.exe");
    const shim = path.join(dir, "already.cmd");
    fs.writeFileSync(exe, "x");
    fs.writeFileSync(shim, "x");
    const old = process.env.PATH;
    process.env.PATH = dir;
    t.after(() => { process.env.PATH = old; });
    // Regression: previously this probed "already.exe.exe" and missed it.
    assert.equal(findOnPath("already.exe").exe, exe);
    assert.equal(findOnPath("already.cmd").shim, shim);
    assert.equal(resolveCommand("already.exe", emptyMap()).via, "PATH");
});

test("resolveCommand rejects bare names carrying a shell-shim extension", () => {
    for (const name of ["build.ps1", "run.cmd", "task.BAT"]) {
        const r = resolveCommand(name, emptyMap());
        assert.equal(r.error, "shell-shim", name);
        assert.match(r.hint, /shell/);
    }
    // A bin literally named with a shim extension still resolves: it is the
    // bin *target* that must be launchable, not the command name.
    const map = {
        bins: new Map([["weird.cmd", { exe: "node", args: ["cli.js"], version: "1.0.0", pkg: "weird" }]]),
        shims: new Map(),
    };
    assert.match(resolveCommand("weird.cmd", map).via, /npm bin/);
});

test("buildShimMap keeps bins and shims mutually exclusive", () => {
    // A launchable bin wins over an unlaunchable shim of the same name,
    // regardless of the order the packages are read in.
    for (const [shimName, binName] of [["aaa-shim", "zzz-bin"], ["aaa-bin", "zzz-shim"]]) {
        const prefix = tmp();
        pkg(prefix, shimName, {
            name: shimName, version: "9.0.0", bin: { dup: "run.cmd" },
        });
        pkg(prefix, binName, {
            name: binName, version: "1.0.0", bin: { dup: "cli.js" },
        });
        const map = buildShimMap(prefix);
        assert.equal(map.bins.has("dup"), true, `${shimName}/${binName}: launchable bin kept`);
        assert.equal(map.shims.has("dup"), false, `${shimName}/${binName}: shim dropped`);
        assert.match(resolveCommand("dup", map).via, /npm bin/);
    }
    // Without a launchable competitor the shim is still reported.
    const onlyShim = tmp();
    pkg(onlyShim, "solo", { name: "solo", version: "1.0.0", bin: { solo: "run.cmd" } });
    const soloMap = buildShimMap(onlyShim);
    assert.equal(soloMap.shims.has("solo"), true);
    assert.equal(resolveCommand("solo", soloMap).error, "shell-shim");
});

test("buildShimMap follows symlinked packages (top-level and scoped)", () => {
    const prefix = tmp();
    const targetDir = tmp();
    fs.writeFileSync(path.join(targetDir, "package.json"), JSON.stringify({
        name: "linked-pkg",
        version: "1.2.3",
        bin: { "linked-cli": "bin.js" },
    }));
    const scopedTarget = tmp();
    fs.writeFileSync(path.join(scopedTarget, "package.json"), JSON.stringify({
        name: "@scope/linked-scoped",
        version: "2.0.0",
        bin: "cli.js",
    }));

    const nm = path.join(prefix, "node_modules");
    fs.mkdirSync(path.join(nm, "@scope"), { recursive: true });
    const linkType = WIN ? "junction" : "dir";
    fs.symlinkSync(targetDir, path.join(nm, "linked-pkg"), linkType);
    fs.symlinkSync(scopedTarget, path.join(nm, "@scope", "linked-scoped"), linkType);

    const map = buildShimMap(prefix);
    assert.equal(map.bins.get("linked-cli")?.pkg, "linked-pkg");
    assert.equal(map.bins.get("linked-scoped")?.pkg, "@scope/linked-scoped");
});

test("resolveCommand checks local node_modules walking up from cwd before global", () => {
    const workspace = tmp();
    const nested = path.join(workspace, "packages", "app");
    fs.mkdirSync(nested, { recursive: true });

    const rootPkg = pkg(workspace, "local-cli", {
        name: "local-cli",
        version: "1.0.0",
        bin: { "local-cli": "root.js" },
    });
    fs.mkdirSync(path.join(workspace, "node_modules", ".bin"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "node_modules", ".bin", WIN ? "local-cli.cmd" : "local-cli"), "");

    const globalMap = {
        bins: new Map([["local-cli", { exe: "node", args: ["global.js"], version: "9.9.9", pkg: "local-cli" }]]),
        shims: new Map(),
    };
    const hit = resolveCommand("local-cli", globalMap, { cwd: nested });
    assert.match(hit.via, /local npm bin/);
    assert.deepEqual(hit.args, [path.join(rootPkg, "root.js")]);

    // A closer node_modules overrides an ancestor's bin.
    const nestedPkg = pkg(nested, "local-cli", {
        name: "local-cli",
        version: "0.5.0",
        bin: { "local-cli": "nested.js" },
    });
    const closer = resolveCommand("local-cli", globalMap, { cwd: nested });
    assert.deepEqual(closer.args, [path.join(nestedPkg, "nested.js")]);
});

test("resolveCommand calls map factory lazily (skipped for explicit paths and local hits)", () => {
    let calls = 0;
    const getter = () => {
        calls++;
        return emptyMap();
    };
    resolveCommand("C:/tools/app.exe", getter);
    assert.equal(calls, 0);

    const workspace = tmp();
    pkg(workspace, "fast-cli", { name: "fast-cli", version: "1.0.0", bin: { "fast-cli": "cli.js" } });
    const hit = resolveCommand("fast-cli", getter, { cwd: workspace });
    assert.match(hit.via, /local npm bin/);
    assert.equal(calls, 0);

    resolveCommand("not-in-local-xyz", getter, { cwd: workspace });
    assert.equal(calls, 1);
});

test("resolveCommand resolves packages bundled alongside the node executable on PATH", (t) => {
    const nodeDir = tmp();
    const fakeNode = path.join(nodeDir, WIN ? "node.exe" : "node");
    fs.writeFileSync(fakeNode, "x");
    if (!WIN) fs.chmodSync(fakeNode, 0o755);
    if (WIN) fs.writeFileSync(path.join(nodeDir, "fakepm.cmd"), "x");
    const bundledPkg = pkg(nodeDir, "fakepm", {
        name: "fakepm",
        version: "10.0.0",
        bin: { fakepm: "bin/fakepm-cli.js" },
    });

    const old = process.env.PATH;
    process.env.PATH = nodeDir;
    t.after(() => { process.env.PATH = old; });

    const hit = resolveCommand("fakepm", emptyMap());
    assert.equal(hit.error, undefined);
    assert.equal(hit.exe, fakeNode);
    assert.deepEqual(hit.args, [path.join(bundledPkg, "bin", "fakepm-cli.js")]);
    assert.match(hit.via, /npm bin 'fakepm'/);
});
