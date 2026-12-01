import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import {
    author, exists, fs, git, nodeHttp, read, setupWorld,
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

    it("isomorphic-git merge throws MergeNotSupportedError on delete-vs-modify", async () => {
        await wedge(w);
        await assert.rejects(
            git.merge({
                fs, dir: w.phone, ours: "main", theirs: "origin/main",
                author, abortOnConflict: false,
            }),
            (e) => e.code === "MergeNotSupportedError"
        );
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
