#!/bin/sh
# Icons are stored base64 in git (text-only push); decode before serving.
cd "$(dirname "$0")"
base64 -d icon-192.png.b64 > icon-192.png
base64 -d icon-512.png.b64 > icon-512.png
for f in assets/fox-*.png.b64; do base64 -d "$f" > "${f%.b64}"; done
