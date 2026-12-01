import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import git from "isomorphic-git";
import nodeHttp from "isomorphic-git/http/node";

export { git, fs, nodeHttp };

export const author = { name: "tester", email: "tester@example.invalid" };

export function tmpdir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

// Serves bare repos under `root` over smart HTTP by delegating to `git http-backend`.
export function startGitServer(root) {
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks);
            const url = new URL(req.url, "http://localhost");
            const child = spawn("git", ["http-backend"], {
                env: {
                    PATH: process.env.PATH,
                    GIT_PROJECT_ROOT: root,
                    GIT_HTTP_EXPORT_ALL: "1",
                    REQUEST_METHOD: req.method,
                    PATH_INFO: url.pathname,
                    QUERY_STRING: url.search.slice(1),
                    CONTENT_TYPE: req.headers["content-type"] ?? "",
                    CONTENT_LENGTH: String(body.length),
                    REMOTE_USER: "tester",
                    REMOTE_ADDR: "127.0.0.1",
                },
            });
            const out = [];
            child.stdout.on("data", (c) => out.push(c));
            child.stdin.end(body);
            child.on("close", () => {
                const raw = Buffer.concat(out);
                const sep = raw.indexOf("\r\n\r\n");
                const head = raw.subarray(0, sep).toString().split("\r\n");
                const payload = raw.subarray(sep + 4);
                let status = 200;
                const headers = {};
                for (const line of head) {
                    const i = line.indexOf(":");
                    const k = line.slice(0, i).trim();
                    const v = line.slice(i + 1).trim();
                    if (k.toLowerCase() === "status") status = parseInt(v, 10);
                    else headers[k] = v;
                }
                res.writeHead(status, headers);
                res.end(payload);
            });
        });
    });
    return new Promise((resolve) =>
        server.listen(0, "127.0.0.1", () =>
            resolve({
                port: server.address().port,
                close: () => new Promise((r) => server.close(r)),
            })
        )
    );
}

// A bare "remote" plus two clones playing the Mac and the phone.
export async function setupWorld() {
    const root = tmpdir("reset-test");
    const bare = path.join(root, "remote.git");
    execFileSync("git", ["init", "--bare", "-b", "main", bare], { stdio: "pipe" });
    const server = await startGitServer(root);
    const url = `http://127.0.0.1:${server.port}/remote.git`;

    const mac = path.join(root, "mac");
    const phone = path.join(root, "phone");

    async function commit(dir, message) {
        await git.add({ fs, dir, filepath: "." }).catch(() => {});
        const matrix = await git.statusMatrix({ fs, dir });
        for (const [filepath, head, workdir] of matrix) {
            if (workdir === 0) await git.remove({ fs, dir, filepath });
            else if (!(head === 1 && workdir === 1)) await git.add({ fs, dir, filepath });
        }
        return git.commit({ fs, dir, message, author });
    }

    async function seed() {
        fs.mkdirSync(mac, { recursive: true });
        await git.init({ fs, dir: mac, defaultBranch: "main" });
        await git.addRemote({ fs, dir: mac, remote: "origin", url });
        fs.writeFileSync(path.join(mac, ".gitignore"), "data.json\n");
        fs.writeFileSync(path.join(mac, "a.md"), "a1\n");
        fs.writeFileSync(path.join(mac, "b.md"), "b1\n");
        await commit(mac, "seed");
        await git.push({ fs, http: nodeHttp, dir: mac, remote: "origin", ref: "main" });
        await git.clone({ fs, http: nodeHttp, dir: phone, url, singleBranch: true });
        await git.setConfig({ fs, dir: phone, path: "branch.main.remote", value: "origin" });
    }
    await seed();

    const push = (dir) =>
        git.push({ fs, http: nodeHttp, dir, remote: "origin", ref: "main" });
    const fetch = (dir) => git.fetch({ fs, http: nodeHttp, dir, remote: "origin" });

    return {
        root, url, mac, phone, commit, push, fetch,
        close: async () => {
            await server.close();
            fs.rmSync(root, { recursive: true, force: true });
        },
    };
}

export const read = (dir, f) => fs.readFileSync(path.join(dir, f), "utf8");
export const exists = (dir, f) => fs.existsSync(path.join(dir, f));
