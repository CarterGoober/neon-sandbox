#!/usr/bin/env bash
set -euo pipefail

python3 - <<'PY'
path = 'README.md'
s = open(path).read()

old = (
    '1. Install `flyctl` and sign in: `fly auth signup` (choose the Free plan).\n'
    '2. In the repository root: `fly launch --no-deploy --name neon-sandbox-<you>`.\n'
    '   It detects Node and writes a `fly.toml` and a `Dockerfile`.\n'
    '3. Replace both with the versions below, and add the `.dockerignore`.\n'
    '4. `fly deploy`, then `fly open` — the game is at `https://<app>.fly.dev`.\n'
)
new = (
    '1. Install `flyctl` and sign in: `fly auth signup` (choose the Free plan).\n'
    '2. Change `app` in `fly.toml` (and `primary_region`, if you like) to your own\n'
    '   name; the `Dockerfile`, `.dockerignore` and `fly.toml` below are already in\n'
    '   the repository, so `fly launch` is not needed.\n'
    '3. `fly deploy`, then `fly open` — the game is at `https://<app>.fly.dev`.\n'
)
assert s.count(old) == 1, ('expected one match', s.count(old))
s = s.replace(old, new)
open(path, 'w').write(s)
print('README updated', len(s.encode()), 'bytes')
PY

# the three files in the repository are exactly the blocks the README shows
for pair in "dockerfile:Dockerfile" "gitignore:.dockerignore" "toml:fly.toml"; do
  lang=${pair%%:*}; file=${pair##*:}
  awk -v lang="```$lang" '$0==lang{f=1;next} /^```$/{if(f)exit} f' README.md > "/tmp/$file.block"
  cmp "/tmp/$file.block" "$file"
  echo "$file matches its README block"
done
