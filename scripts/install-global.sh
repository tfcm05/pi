#!/bin/sh
# Point ~/.local/bin/pi at this repo's C stub, which execs the compiled bundle
# for anything that is not a verified meta command.
set -e
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cli=$root/packages/coding-agent/dist/bundle/cli.js
if [ ! -f "$cli" ]; then
	echo "missing $cli — run: pnpm build:offline" >&2
	exit 1
fi
node "$root/packages/coding-agent/scripts/build-stub.mjs" --required
stub=$root/packages/coding-agent/dist/pi-stub
if [ ! -x "$stub" ]; then
	echo "missing $stub" >&2
	exit 1
fi
bin=${HOME}/.local/bin/pi
mkdir -p "$(dirname "$bin")"
# Replace atomically: copying over a binary that is currently executing fails
# with ETXTBSY, so write a sibling and rename it into place.
cp "$stub" "$bin.new"
chmod +x "$bin.new"
mv -f "$bin.new" "$bin"
# Keep the sidecar next to the installed binary: the stub prefers it over the
# paths baked in at compile time, so a moved checkout or upgraded Node keeps
# working without reinstalling.
conf_src=$root/packages/coding-agent/dist/pi-stub.conf
conf_dst=$(dirname "$bin")/pi-stub.conf
if [ -f "$conf_src" ]; then
	cp "$conf_src" "$conf_dst"
	chmod 644 "$conf_dst"
fi
echo "pi -> $bin (stub; config: $conf_dst; real CLI: $cli)"
