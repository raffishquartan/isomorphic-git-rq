#!/usr/bin/env bash
# Builds the patched Obsidian Git plugin from upstream source plus
# rq-reset-to-remote.patch. Output: dist/{main.js,manifest.json,styles.css}.
# Usage: ./build.sh            (builds against UPSTREAM_TAG, default below)
set -euo pipefail

UPSTREAM_REPO="${UPSTREAM_REPO:-https://github.com/Vinzent03/obsidian-git.git}"
UPSTREAM_TAG="${UPSTREAM_TAG:-2.38.5}"

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
src="$here/.build/obsidian-git"
dist="$here/dist"

rm -rf "$src" "$dist"
mkdir -p "$here/.build" "$dist"

git clone --quiet "$UPSTREAM_REPO" "$src"
git -C "$src" checkout --quiet "$UPSTREAM_TAG"
git -C "$src" apply --index "$here/rq-reset-to-remote.patch"

(cd "$src" && pnpm install --frozen-lockfile && pnpm run build)

cp "$src/main.js" "$src/manifest.json" "$src/styles.css" "$dist/"
echo "Built $(grep -o '"version": *"[^"]*"' "$dist/manifest.json") into $dist"
