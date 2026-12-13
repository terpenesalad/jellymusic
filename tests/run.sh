#!/usr/bin/env bash
# Runs every suite against a fresh stand-in Jellyfin. Needs node, ffmpeg and
# Chrome (set CHROME=/path/to/chrome if it isn't /usr/bin/google-chrome).
set -u
cd "$(dirname "$0")"
[ -d node_modules ] || npm install --silent
mkdir -p media fixtures
i=0; for f in 220 247 262 277 294 311 330 349 370 392 415 440 466 494; do
  i=$((i+1)); [ -f media/t$i.mp3 ] || ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=$f:duration=7" -ac 2 -b:a 96k media/t$i.mp3
done
for c in red blue green purple; do [ -f fixtures/$c.jpg ] || ffmpeg -loglevel error -y -f lavfi -i color=c=$c:s=600x400 -frames:v 1 fixtures/$c.jpg; done
node serve.js .. 8080 > /tmp/ma-static.log 2>&1 & STATIC=$!
status=0
for t in t_playlists t_playback t_features; do
  node mockjf.js > /tmp/ma-mock.log 2>&1 & MOCK=$!; sleep 1
  echo "== $t"; node $t.js || status=1
  kill $MOCK; wait $MOCK 2>/dev/null
done
kill $STATIC
exit $status
