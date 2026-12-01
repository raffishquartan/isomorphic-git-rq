import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import {
    author, exists, fs, git, nodeHttp, read, setupWorld, tmpdir,
} from "./helpers.mjs";

const mod = await import(pathToFileURL(process.env.RESET_MODULE).href);
const { resetToRemote, buildResetCommand, resetCommandNoticeText, backupBranchName } = mod;

// Makes the phone wedge: the Mac deletes a.md, the phone edits it.
async function wedge(w) {
    fs.rmSync(path.join(w.mac, "a.md"));
    await w.commit(w.mac, "mac deletes a.md");
    fs.writeFileSync(path.join(w.mac, "c.md"), "from mac\n");
    await w.commit(w.mac, "mac adds c.md");
    await w.push(w.mac);
    fs.writeFileSync(path.join(w.phone, "a.md"), "a-phone\n");
    fs.writeFileSync(path.join(w.phone, "phone-only.md"), "phone\n");
    await w.commit(w.phone, "phone edits a.md, adds phone-only.md");
    await w.fetch(w.phone);
}

function deps(w, overrides = {}) {
    const calls = { commitAll: [], pushBackup: [], fetch: 0 };
    return {
        calls,
        deps: {
            git,
            repo: { fs, dir: w.phone },
            remote: "origin",
            branch: "main",
            now: new Date(2026, 11, 1, 9, 5, 7),
            fetch: async () => {
                calls.fetch++;
                await w.fetch(w.phone);
            },
            commitAll: async (message) => {
                calls.commitAll.push(message);
                await w.commit(w.phone, message);
            },
            pushBackup: async (name) => {
                calls.pushBackup.push(name);
                await git.push({
                    fs, http: nodeHttp, dir: w.phone, remote: "origin",
                    ref: name, remoteRef: `refs/heads/${name}`,
                });
            },
            ...overrides,
        },
    };
}

describe("precondition: the failure being recovered from", () => {
    let w;
    before(async () => { w = await setupWorld(); });
    after(() => w.close());

    it("delete-vs-modify is a MergeConflictError, which the plugin's mergeDriver path handles", async () => {
        await wedge(w);
        await assert.rejects(
            git.merge({
                fs, dir: w.phone, ours: "main", theirs: "origin/main",
                author, abortOnConflict: false,
            }),
            (e) => e.code === "MergeConflictError"
        );
    });

    it("a file replaced by a folder on one side and edited on the other throws MergeNotSupportedError", async () => {
        const w2 = await setupWorld();
        try {
            fs.rmSync(path.join(w2.mac, "b.md"));
            fs.mkdirSync(path.join(w2.mac, "b.md"));
            fs.writeFileSync(path.join(w2.mac, "b.md", "x.md"), "x\n");
            await w2.commit(w2.mac, "mac turns b.md into a folder");
            await w2.push(w2.mac);
            fs.writeFileSync(path.join(w2.phone, "b.md"), "b-phone\n");
            await w2.commit(w2.phone, "phone edits b.md");
            await w2.fetch(w2.phone);
            await assert.rejects(
                git.merge({
                    fs, dir: w2.phone, ours: "main", theirs: "origin/main",
                    author, abortOnConflict: false,
                }),
                (e) => e.code === "MergeNotSupportedError"
            );
        } finally { await w2.close(); }
    });

    it("a criss-cross history (two merge bases) throws MergeNotSupportedError", async () => {
        const dir = tmpdir("criss-cross");
        try {
            const sh = (...args) =>
                execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });
            execFileSync("git", ["init", "-b", "main", dir], { stdio: "pipe" });
            const commitFile = (f, c, m) => { fs.writeFileSync(path.join(dir, f), c); sh("add", "."); sh("commit", "-m", m); };
            commitFile("base.md", "base\n", "base");
            sh("checkout", "-b", "x"); commitFile("x.md", "x\n", "x1");
            sh("checkout", "main"); sh("checkout", "-b", "y"); commitFile("y.md", "y\n", "y1");
            sh("branch", "x-old", "x");
            sh("checkout", "x"); sh("merge", "--no-ff", "-m", "x merges y", "y");
            sh("checkout", "y"); sh("merge", "--no-ff", "-m", "y merges x-old", "x-old");
            await assert.rejects(
                git.merge({ fs, dir, ours: "x", theirs: "y", author, abortOnConflict: false }),
                (e) => e.code === "MergeNotSupportedError"
            );
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
});

describe("resetToRemote", () => {
    let w;
    before(async () => { w = await setupWorld(); await wedge(w); });
    after(() => w.close());

    it("moves the branch to the remote tip and makes the working tree match", async () => {
        fs.writeFileSync(path.join(w.phone, "data.json"), "{\"token\":1}\n"); // ignored
        fs.writeFileSync(path.join(w.phone, "b.md"), "b-uncommitted\n"); // dirty
        const phoneOnlyCommit = await git.resolveRef({ fs, dir: w.phone, ref: "HEAD" });
        const remoteTip = await git.resolveRef({ fs, dir: w.phone, ref: "refs/remotes/origin/main" });
        const { calls, deps: d } = deps(w);

        const res = await resetToRemote(d);

        assert.equal(res.backupBranch, "phone-backup-20261201-090507");
        assert.equal(calls.fetch, 1);
        assert.equal(calls.commitAll.length, 1, "dirty tree is committed once");
        assert.equal(await git.resolveRef({ fs, dir: w.phone, ref: "refs/heads/main" }), remoteTip);
        assert.equal(await git.resolveRef({ fs, dir: w.phone, ref: "HEAD" }), remoteTip);
        assert.equal(res.head, remoteTip);
        // working tree equals the remote tree
        assert.equal(exists(w.phone, "a.md"), false);
        assert.equal(read(w.phone, "b.md"), "b1\n");
        assert.equal(read(w.phone, "c.md"), "from mac\n");
        assert.equal(exists(w.phone, "phone-only.md"), false);
        const matrix = await git.statusMatrix({ fs, dir: w.phone });
        assert.deepEqual(matrix.filter(([, h, wd, s]) => !(h === 1 && wd === 1 && s === 1)), []);
        // backup branch keeps the phone-only commit and the uncommitted edit
        const log = await git.log({ fs, dir: w.phone, ref: res.backupBranch });
        assert.ok(log.some((l) => l.oid === phoneOnlyCommit));
        const backupTip = await git.resolveRef({ fs, dir: w.phone, ref: res.backupBranch });
        const { blob } = await git.readBlob({ fs, dir: w.phone, oid: backupTip, filepath: "b.md" });
        assert.equal(Buffer.from(blob).toString(), "b-uncommitted\n");
        assert.deepEqual(calls.pushBackup, [res.backupBranch]);
        // git-ignored files survive
        assert.equal(read(w.phone, "data.json"), "{\"token\":1}\n");
    });

    it("leaves a state where the next merge is already merged", async () => {
        const r = await git.merge({
            fs, dir: w.phone, ours: "main", theirs: "origin/main",
            author, abortOnConflict: false,
        });
        assert.equal(r.alreadyMerged, true);
    });
});

describe("resetToRemote edge cases", () => {
    it("does not commit when the working tree is clean", async () => {
        const w = await setupWorld();
        try {
            fs.writeFileSync(path.join(w.mac, "c.md"), "from mac\n");
            await w.commit(w.mac, "mac adds c.md");
            await w.push(w.mac);
            const { calls, deps: d } = deps(w);
            const headBefore = await git.resolveRef({ fs, dir: w.phone, ref: "HEAD" });
            const res = await resetToRemote(d);
            assert.equal(calls.commitAll.length, 0);
            assert.equal(await git.resolveRef({ fs, dir: w.phone, ref: res.backupBranch }), headBefore);
            assert.equal(read(w.phone, "c.md"), "from mac\n");
        } finally { await w.close(); }
    });

    it("a failed backup push warns but does not abort the reset", async () => {
        const w = await setupWorld();
        try {
            await wedge(w);
            const remoteTip = await git.resolveRef({ fs, dir: w.phone, ref: "refs/remotes/origin/main" });
            const { deps: d } = deps(w, {
                pushBackup: async () => { throw new Error("offline"); },
            });
            const res = await resetToRemote(d);
            assert.equal(res.backupPushed, false);
            assert.match(res.warnings.join("\n"), /offline/);
            assert.equal(await git.resolveRef({ fs, dir: w.phone, ref: "refs/heads/main" }), remoteTip);
        } finally { await w.close(); }
    });

    it("does not touch the branch when the fetch fails", async () => {
        const w = await setupWorld();
        try {
            await wedge(w);
            const before = await git.resolveRef({ fs, dir: w.phone, ref: "refs/heads/main" });
            const { deps: d } = deps(w, { fetch: async () => { throw new Error("no network"); } });
            await assert.rejects(resetToRemote(d), /no network/);
            assert.equal(await git.resolveRef({ fs, dir: w.phone, ref: "refs/heads/main" }), before);
        } finally { await w.close(); }
    });
});

describe("desktop notice helpers", () => {
    it("backupBranchName uses local time yyyyMMdd-HHmmss", () => {
        assert.equal(backupBranchName(new Date(2026, 0, 2, 3, 4, 5)), "phone-backup-20260102-030405");
    });

    it("buildResetCommand has the documented form", () => {
        const cmd = buildResetCommand({ vaultPath: "/v/my vault", remote: "origin", branch: "main" });
        assert.equal(
            cmd,
            'cd "/v/my vault" && git fetch origin && git branch backup-$(date +%Y%m%d-%H%M%S) && git reset --hard origin/main'
        );
    });

    it("buildResetCommand escapes shell metacharacters inside the double quotes", () => {
        const cmd = buildResetCommand({ vaultPath: '/v/a"b$c`d\\e', remote: "origin", branch: "main" });
        assert.ok(cmd.startsWith('cd "/v/a\\"b\\$c\\`d\\\\e" && '));
    });

    it("notice text states that the command was copied to the clipboard", () => {
        const text = resetCommandNoticeText("CMD", true);
        assert.match(text, /copied to the clipboard/i);
        assert.ok(text.includes("CMD"));
    });

    it("notice text says the copy failed when the clipboard is unavailable", () => {
        const text = resetCommandNoticeText("CMD", false);
        assert.match(text, /could not be copied/i);
        assert.doesNotMatch(text, /has been copied/i);
        assert.ok(text.includes("CMD"));
    });
});
