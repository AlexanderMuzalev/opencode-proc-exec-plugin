// Resolve bare command names to launchable executables without a shell.
//
// npm's Windows shims (.cmd/.ps1) cannot be spawned with shell:false, so a
// bare name is mapped to the package's real target, read from the "bin"
// fields of packages under <npm prefix>\node_modules (top level + one scoped
// level). npm's own Windows shim rule is followed: an .exe target launches
// directly, any other target launches through node. On POSIX an executable
// script target already carries its own shebang, so it launches directly.
// On a name collision the higher semver version wins, and a launchable bin
// always wins over a bin whose target is a shell script.
//
// Bare names may already include their extension ("node.exe", "tool.cmd"):
// PATH probing tries those verbatim instead of appending a second extension,
// and a bare shell-script name is rejected with an explicit shell-shim error.
//
// The prefix is derived from %APPDATA% (environment-based: no machine paths
// in tracked files) and can be overridden with the plugin option npmPrefix.
// On POSIX there is no default prefix: global npm bins are real executables
// on PATH, which findOnPath handles.

import fs from "node:fs";
import path from "node:path";

const SHIM_EXTS = [".cmd", ".bat", ".ps1"];
const WIN = process.platform === "win32";

export function npmPrefix(override) {
    if (typeof override === "string" && override !== "") return override;
    if (process.env.APPDATA) return path.join(process.env.APPDATA, "npm");
    return null;
}

// Semver comparison (major.minor.patch + prerelease identifiers). Build
// metadata is ignored. Non-numeric core segments are treated as 0 so garbage
// versions still produce a stable ordering instead of NaN comparisons.
function parseVersion(v) {
    const s = String(v ?? "").trim().replace(/^v(?=\d)/i, "").split("+")[0];
    const dash = s.indexOf("-");
    const core = dash === -1 ? s : s.slice(0, dash);
    const pre = dash === -1 ? "" : s.slice(dash + 1);
    const parts = core.split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : 0));
    return {
        numbers: [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0],
        pre: pre === "" ? [] : pre.split("."),
    };
}

export function compareVersions(a, b) {
    const A = parseVersion(a);
    const B = parseVersion(b);
    for (let i = 0; i < 3; i++) {
        if (A.numbers[i] !== B.numbers[i]) return A.numbers[i] < B.numbers[i] ? -1 : 1;
    }
    // A version with no prerelease outranks one that has it.
    if (A.pre.length === 0 && B.pre.length === 0) return 0;
    if (A.pre.length === 0) return 1;
    if (B.pre.length === 0) return -1;
    const n = Math.max(A.pre.length, B.pre.length);
    for (let i = 0; i < n; i++) {
        const x = A.pre[i];
        const y = B.pre[i];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        if (x === y) continue;
        const xn = /^\d+$/.test(x);
        const yn = /^\d+$/.test(y);
        if (xn && yn) return Number(x) < Number(y) ? -1 : 1;
        if (xn) return -1; // numeric identifiers sort before alphanumeric
        if (yn) return 1;
        return x < y ? -1 : 1;
    }
    return 0;
}

function binEntries(pkg, dirName) {
    if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) return [];
    if (pkg.name !== undefined && (typeof pkg.name !== "string" || !pkg.name.trim())) return [];
    if (pkg.version !== undefined && typeof pkg.version !== "string") return [];
    const bin = pkg.bin;
    if (!bin) return [];
    if (typeof bin === "string") {
        return [[pkg.name?.split("/").pop() ?? dirName, bin]];
    }
    return typeof bin === "object" && !Array.isArray(bin) ? Object.entries(bin) : [];
}

function isExecutable(p) {
    try {
        fs.accessSync(p, fs.constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function collect(pkgDir, dirName, out) {
    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    } catch {
        return; // not a package we can read a bin from; skip silently
    }
    for (const [name, target] of binEntries(pkg, dirName)) {
        if (!name.trim() || typeof target !== "string" || !target.trim() || target.includes("\0")) continue;
        const abs = path.resolve(pkgDir, target);
        const ext = path.extname(abs).toLowerCase();
        if (SHIM_EXTS.includes(ext)) {
            // The package's bin is itself a shell script: not launchable here.
            // A launchable bin from another package always wins over a shim,
            // and the two maps stay mutually exclusive for a given name.
            if (!out.bins.has(name)) out.shims.set(name, abs);
            continue;
        }
        const direct = ext === ".exe" || (!WIN && isExecutable(abs));
        const entry = direct
            ? { exe: abs, args: [] }
            : { exe: "node", args: [abs] }; // npm runs non-exe bins through node
        const prev = out.bins.get(name);
        if (!prev || compareVersions(pkg.version, prev.version) > 0) {
            out.shims.delete(name);
            out.bins.set(name, { ...entry, version: pkg.version ?? "0.0.0", pkg: pkg.name ?? dirName });
        }
    }
}

function isDirEntry(parent, ent) {
    if (ent.name.startsWith(".")) return false;
    if (ent.isDirectory()) return true;
    if (!ent.isSymbolicLink()) return false;
    try {
        return fs.statSync(path.join(parent, ent.name)).isDirectory();
    } catch {
        return false;
    }
}

// Returns { bins: Map<name, {exe, args, version, pkg}>, shims: Map<name, path> }.
export function buildShimMap(prefix) {
    const out = { bins: new Map(), shims: new Map() };
    if (!prefix) return out;
    const nm = path.join(prefix, "node_modules");
    let entries;
    try {
        entries = fs.readdirSync(nm, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const ent of entries) {
        if (!isDirEntry(nm, ent)) continue;
        if (ent.name.startsWith("@")) {
            const scopeDir = path.join(nm, ent.name);
            let scoped;
            try {
                scoped = fs.readdirSync(scopeDir, { withFileTypes: true });
            } catch {
                continue;
            }
            for (const s of scoped) {
                if (!isDirEntry(scopeDir, s)) continue;
                collect(path.join(scopeDir, s.name), s.name, out);
            }
        } else {
            collect(path.join(nm, ent.name), ent.name, out);
        }
    }
    return out;
}

function hasLocalBinEntry(binDir, name) {
    const candidates = WIN
        ? [name, `${name}.cmd`, `${name}.exe`, `${name}.ps1`, `${name}.bat`]
        : [name];
    return candidates.some((c) => fs.existsSync(path.join(binDir, c)));
}

// Look up a single bare command name in local node_modules walking up from cwd.
// Uses node_modules/.bin as a fast presence filter when present so large
// projects do not parse every package.json on unrelated commands.
export function findLocalNpmBin(name, cwd) {
    if (typeof cwd !== "string" || cwd === "") return null;
    let dir = path.resolve(cwd);
    while (true) {
        const nm = path.join(dir, "node_modules");
        if (fs.existsSync(nm)) {
            const binDir = path.join(nm, ".bin");
            const binDirExists = fs.existsSync(binDir);
            if (!binDirExists || hasLocalBinEntry(binDir, name)) {
                // Fast path: package directory matches the bin name directly.
                const directDir = path.join(nm, name);
                if (fs.existsSync(path.join(directDir, "package.json"))) {
                    const directOut = { bins: new Map(), shims: new Map() };
                    collect(directDir, name, directOut);
                    if (directOut.bins.has(name)) return { hit: directOut.bins.get(name) };
                    if (directOut.shims.has(name)) return { shim: directOut.shims.get(name) };
                }
                const layer = buildShimMap(dir);
                if (layer.bins.has(name)) return { hit: layer.bins.get(name) };
                if (layer.shims.has(name)) return { shim: layer.shims.get(name) };
            }
        }
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return null;
}

// Windows PATH entries are sometimes wrapped in quotes, which otherwise end
// up as part of the candidate filename. Only strip a matched pair of quotes.
function cleanPathEntry(entry) {
    const trimmed = entry.trim();
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
            return trimmed.slice(1, -1);
        }
    }
    return trimmed;
}

export function findOnPath(name, pathValue = process.env.PATH ?? "", cwd = process.cwd()) {
    const dirs = pathValue
        .split(path.delimiter)
        .map(cleanPathEntry)
        .filter(Boolean);
    // If the name already carries one of the extensions we probe (e.g.
    // "node.exe" or "tool.cmd"), try it verbatim instead of appending a second
    // extension and looking for "node.exe.exe" / "tool.cmd.cmd".
    const ext = path.extname(name).toLowerCase();
    const hasExecExt = WIN && ([".exe", ".com"].includes(ext));
    const hasShimExt = WIN && SHIM_EXTS.includes(ext);
    const execExts = WIN ? (hasExecExt ? [""] : [".exe", ".com"]) : [""];
    const shimExts = WIN ? (hasShimExt ? [""] : SHIM_EXTS) : [];
    let shim = null;
    for (const dir of dirs) {
        for (const suffix of execExts) {
            const cand = path.resolve(cwd, dir, name + suffix);
            try {
                if (!fs.statSync(cand).isFile()) continue;
                if (!WIN) fs.accessSync(cand, fs.constants.X_OK);
                return { exe: cand, args: [] };
            } catch { /* keep looking */ }
        }
        for (const suffix of shimExts) {
            const cand = path.resolve(cwd, dir, name + suffix);
            try {
                if (fs.statSync(cand).isFile()) {
                    if (!shim) shim = cand;
                    break;
                }
            } catch { /* keep looking */ }
        }
    }
    return { shim };
}

function formatBinHit(name, hit, scopeLabel, lookup) {
    let exe = hit.exe;
    if (exe === "node") {
        exe = lookup("node").exe;
        if (!exe) {
            return {
                error: "spawn-failed",
                code: "ENOENT",
                message: "Node executable missing from PATH",
                hint: "node was not found on PATH; it is required to run this npm package's entry",
            };
        }
    }
    const args = [...hit.args];
    return {
        exe,
        args,
        binTarget: hit.exe === "node" ? args[0] : exe,
        via: `${scopeLabel} '${name}' (${hit.pkg} ${hit.version}) -> ${exe}${args.length ? " " + args.join(" ") : ""}`,
    };
}

// Resolves argv[0] to a spawn target. `mapOrGetter` may be a prebuilt map or a
// lazy `() => map` factory (only called for bare command names). Returns
// { exe, args, via? } on success or { error, hint? } on failure.
export function resolveCommand(name, mapOrGetter, options = {}) {
    if (typeof name !== "string" || name.trim() === "") {
        return { error: "empty-command", hint: "argv[0] must be a non-empty command name or path" };
    }
    // Path-shaped argv[0]: pass through as written (the caller resolves
    // relative paths against cwd before spawning); reject shell shims loudly.
    if (/[\\/]/.test(name)) {
        const ext = path.extname(name).toLowerCase();
        if (SHIM_EXTS.includes(ext)) {
            return {
                error: "shell-shim",
                hint: `${name} is a shell shim and cannot be launched without a shell; pass the real executable, or the bare npm name to use the resolved package entry`,
            };
        }
        return { exe: name, args: [], via: "explicit path" };
    }
    const lookup = (command) => findOnPath(command, options.pathValue, options.cwd);
    // 1. Project-local node_modules (walking up from cwd).
    const local = findLocalNpmBin(name, options.cwd);
    if (local?.hit) return formatBinHit(name, local.hit, "local npm bin", lookup);
    if (local?.shim) {
        return {
            error: "shell-shim",
            hint: `the local npm package bin '${name}' points at the shell script ${local.shim}, which cannot be launched without a shell`,
        };
    }
    // 2. Global npm prefix (evaluated lazily so explicit paths skip scanning).
    const map = typeof mapOrGetter === "function" ? mapOrGetter() : mapOrGetter;
    const hit = map.bins.get(name);
    if (hit) return formatBinHit(name, hit, "npm bin", lookup);
    const shimTarget = map.shims.get(name);
    if (shimTarget) {
        return {
            error: "shell-shim",
            hint: `the npm package bin '${name}' points at the shell script ${shimTarget}, which cannot be launched without a shell`,
        };
    }
    // A bare name that already ends in a shell-shim extension can never be
    // launched without a shell. Say so explicitly rather than letting
    // findOnPath() append another extension and end up with a confusing
    // "not-found".
    if (SHIM_EXTS.includes(path.extname(name).toLowerCase())) {
        return {
            error: "shell-shim",
            hint: `'${name}' names a shell script and cannot be launched without a shell; pass the real executable, or run the script through its interpreter (e.g. powershell -NoProfile -File <script>)`,
        };
    }
    // 3. Real executables on PATH.
    const onPath = lookup(name);
    if (onPath.exe) return { exe: onPath.exe, args: [], via: "PATH" };
    // 4. Packages bundled alongside the node executable (e.g. npm/npx on Windows
    //    live under <nodejs-dir>/node_modules/npm rather than %APPDATA%\npm).
    const nodeOnPath = lookup("node");
    if (nodeOnPath.exe) {
        const bundled = buildShimMap(path.dirname(nodeOnPath.exe));
        const bundledHit = bundled.bins.get(name);
        if (bundledHit) return formatBinHit(name, bundledHit, "npm bin", lookup);
    }
    if (onPath.shim) {
        return {
            error: "shell-shim",
            hint: `'${name}' resolves to the shell script ${onPath.shim} on PATH, which cannot be launched without a shell; use the underlying executable, or run a script file through its interpreter (e.g. powershell -NoProfile -File <script>)`,
        };
    }
    return {
        error: "not-found",
        hint: `no executable '${name}' on PATH and no npm package bin named '${name}' in local node_modules or under the npm prefix; check the name, or pass a full path to an executable`,
    };
}
