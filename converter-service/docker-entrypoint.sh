#!/bin/sh
set -eu

display_number=${DISPLAY#:}
display_number=${display_number%%.*}
Xvfb "$DISPLAY" -screen 0 1024x768x16 -nolisten tcp -noreset >&2 &
xvfb_pid=$!
trap 'kill "$xvfb_pid" 2>/dev/null || true' EXIT
trap 'exit 143' TERM
trap 'exit 130' INT

attempt=0
until [ -S "/tmp/.X11-unix/X${display_number}" ]; do
    if ! kill -0 "$xvfb_pid" 2>/dev/null; then
        echo "Xvfb failed to start" >&2
        exit 1
    fi
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 10 ]; then
        echo "Timed out waiting for Xvfb" >&2
        exit 1
    fi
    sleep 1
done

kill -0 "$xvfb_pid"
exec node server.js
