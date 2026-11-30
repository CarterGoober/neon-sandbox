#!/usr/bin/env bash
set -euo pipefail

python3 - <<'PY'
import pathlib

readme = pathlib.Path('README.md')
s = readme.read_text()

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
readme.write_text(s)
print('README updated', len(s.encode()), 'bytes')

# The three files in the repository must be exactly the blocks the README shows.
for lang, name in [('dockerfile', 'Dockerfile'), ('gitignore', '.dockerignore'), ('toml', 'fly.toml')]:
    opener = '`' * 3 + lang + '\n'
    start = s.index(opener) + len(opener)
    end = s.index('\n' + '`' * 3, start)
    block = s[start:end] + '\n'
    target = pathlib.Path(name).read_text()
    assert block == target, name + ' differs from its README block'
    print(name, 'matches its README block')
PY
