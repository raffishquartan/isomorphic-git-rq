# Obsidian Git: reset-to-remote patch

A small patch for the [Obsidian Git](https://github.com/Vinzent03/obsidian-git) plugin that adds one manual command,
**Reset local branch to remote (discard local changes)** (id `reset-to-remote`).

It exists for mobile, where the plugin uses isomorphic-git. isomorphic-git cannot merge some histories
(`MergeNotSupportedError`, for example a file replaced by a folder on one side, or a criss-cross history),
and the plugin offers no recovery there.

## Behaviour

- **Mobile (isomorphic-git):** after a confirmation dialog, fetches the remote, commits any uncommitted changes,
  creates a `phone-backup-<yyyyMMdd-HHmmss>` branch at the current HEAD (pushed best-effort; a failed push only warns),
  then moves the local branch to the remote tip and force-checks it out. Git-ignored files are left alone.
- **Desktop (simple-git):** does nothing to the repository. It shows a notice with the exact terminal command
  (`cd "<vault>" && git fetch <remote> && git branch backup-$(date +%Y%m%d-%H%M%S) && git reset --hard <remote>/<branch>`)
  and copies it to the clipboard; the notice says whether the copy worked.

No settings and no default behaviour change. The manifest version becomes `<upstream>-rq.1`; the plugin `id` is unchanged.

## Files

- `rq-reset-to-remote.patch` - the patch against upstream tag `2.38.5`.
- `build.sh` - clones upstream at `UPSTREAM_TAG` (default `2.38.5`) into `.build/`, applies the patch, builds, and writes
  `dist/main.js`, `dist/manifest.json`, `dist/styles.css`. Needs `git`, `node` and `pnpm`.
- `test/` - Node test harness (`npm install && npm test`, after `./build.sh`). It bundles the patched
  `src/resetToRemote.ts` and runs it against temporary repos served over local HTTP (a bare remote plus two clones).

## Install into a vault

Quit Obsidian, copy the three files from `dist/` into `<vault>/.obsidian/plugins/obsidian-git/`, restart Obsidian.
Updating the plugin from Obsidian's community browser overwrites the patch.

## Pin the command on mobile

Settings > Mobile > Manage toolbar options (wording varies by Obsidian version), then add
"Git: Reset local branch to remote (discard local changes)".

## Re-applying after an upstream update

Set `UPSTREAM_TAG` to the new tag and run `./build.sh`. If `git apply` fails, rebase the change by hand in `.build/obsidian-git`
(the change is four files) and re-export with `git diff <tag> HEAD > rq-reset-to-remote.patch`.
