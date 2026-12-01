// Bundles the plugin's pure reset module from the patched upstream checkout
// and runs the node:test suite against it.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(
    process.env.PLUGIN_SRC ?? path.join(here, "..", ".build", "obsidian-git")
);
const outfile = path.join(here, ".out", "resetToRemote.mjs");

await build({
    entryPoints: [path.join(pluginDir, "src", "resetToRemote.ts")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    logLevel: "error",
});

const res = spawnSync(
    process.execPath,
    ["--test", path.join(here, "reset.test.mjs")],
    { stdio: "inherit", env: { ...process.env, RESET_MODULE: outfile } }
);
process.exit(res.status ?? 1);
