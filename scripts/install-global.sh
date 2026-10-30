#!/bin/sh
# Point ~/.local/bin/pi at this repo's compiled bundle.
# pnpm 12 has no `link --global`; `pnpm add -g` on a workspace package would
# resolve workspace:* from the registry. A shim is the one install path.
set -e
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cli=$root/packages/coding-agent/dist/bundle/cli.js
if [ ! -f "$cli" ]; then
	echo "missing $cli — run: pnpm build:offline" >&2
	exit 1
fi
bin=${HOME}/.local/bin/pi
mkdir -p "$(dirname "$bin")"
{
	printf '%s\n' '#!/bin/sh'
	printf '%s\n' "# cmd-shim-target=$cli"
	printf '%s\n' "exec node \"$cli\" \"\$@\""
} >"$bin"
chmod +x "$bin"
echo "pi -> $cli"
