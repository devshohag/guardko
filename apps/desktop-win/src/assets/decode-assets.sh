#!/bin/sh
# Fox sprites are stored base64 in git (text-only push); decode before build/run.
cd "$(dirname "$0")"
find . -name '*.b64' -type f | while IFS= read -r f; do base64 -d "$f" > "${f%.b64}"; done
