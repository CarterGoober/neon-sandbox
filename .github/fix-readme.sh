#!/usr/bin/env bash
set -euo pipefail

python3 - <<'PY'
path = 'README.md'
s = open(path).read()

def sub(old, new):
    global s
    assert s.count(old) == 1, ('expected exactly one match', s.count(old), old[:50])
    s = s.replace(old, new)

sub(
    'CMD ["npm", "run", "server"]',
    'CMD ["node", "--import", "tsx", "server/index.ts"]',
)

old = (
    'The server runs TypeScript directly through `tsx`, which is a dev dependency, so\n'
    'the runtime stage installs it too with a plain `npm ci`.'
)
new = old + (
    '\n\n'
    'The container starts node itself rather than going through `npm run`: npm, as\n'
    'PID 1, does not pass the stop signal on to its child, so `fly deploy` would\n'
    'SIGKILL the server at the end of the grace period instead of letting it close\n'
    'its clients. Fly sends `SIGINT` by default and the server handles both.'
)
sub(old, new)

sub(
    '```toml\napp = "neon-sandbox-yourname"\nprimary_region = "iad"\n',
    '```toml\napp = "neon-sandbox-yourname"\nprimary_region = "iad"\nkill_timeout = "10s"\n',
)

open(path, 'w').write(s)
print('README updated', len(s.encode()), 'bytes')
PY

# the recipe itself must run from this very tree
grep -q 'CMD \["node", "--import", "tsx", "server/index.ts"\]' README.md
grep -q 'kill_timeout = "10s"' README.md
