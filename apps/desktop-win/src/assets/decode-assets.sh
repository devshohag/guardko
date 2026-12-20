#!/bin/sh
# Fox PNGs are stored base64 in git (text-only push); decode before build/run.
cd "$(dirname "$0")"
for f in fox-*.png.b64; do base64 -d "$f" > "${f%.b64}"; done
