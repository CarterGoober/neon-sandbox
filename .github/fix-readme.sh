#!/usr/bin/env bash
set -euo pipefail

python3 - <<'PY'
import pathlib

readme = pathlib.Path('README.md')
s = readme.read_text()

old = (
    '2. Change `app` in `fly.toml` (and `primary_region`, if you like) to your own\n'
    '   name; the `Dockerfile`, `.dockerignore` and `fly.toml` below are already in\n'
    '   the repository, so `fly launch` is not needed.\n'
    '3. `fly deploy`, then `fly open` — the game is at `https://<app>.fly.dev`.\n'
)
new = (
    '2. Change `app` in `fly.toml` (and `primary_region`, if you like) to your own\n'
    '   name; the `Dockerfile`, `.dockerignore` and `fly.toml` below are already in\n'
    '   the repository, so `fly launch` is not needed. Create the app once with\n'
    '   `fly apps create <name>`.\n'
    '3. `fly deploy`, then `fly open` — the game is at `https://<app>.fly.dev`.\n'
)
assert s.count(old) == 1, ('expected one match', s.count(old))
s = s.replace(old, new)
readme.write_text(s)
print('README updated', len(s.encode()), 'bytes')

for lang, name in [('dockerfile', 'Dockerfile'), ('gitignore', '.dockerignore'), ('toml', 'fly.toml')]:
    opener = '`' * 3 + lang + '\n'
    start = s.index(opener) + len(opener)
    end = s.index('\n' + '`' * 3, start)
    assert s[start:end] + '\n' == pathlib.Path(name).read_text(), name + ' differs from its README block'
    print(name, 'matches its README block')
PY
