#!/usr/bin/env bash
# Called by the detached restart scripts, after a successful signed build.
set -euo pipefail
domain="$1"
service="$domain/$2"
plist="$3"
binary="$4"
[[ -f "$plist" && -x "$binary" ]] || { echo "Missing LaunchAgent or daemon" >&2; exit 1; }

# bootout returns before launchd necessarily frees the label. This also
# applies when the outgoing process has a different name after an upgrade.
if launchctl print "$service" >/dev/null 2>&1; then
  launchctl bootout "$service"
fi
# A restart counts as a manual open. `start` enables, registers and starts the
# job; it fails while launchd still holds the outgoing label.
registered=0
for _ in {1..50}; do
  if "$binary" start 2>/dev/null; then
    registered=1
    break
  fi
  sleep 0.3
done
if [[ "$registered" == 0 ]]; then
  echo "Could not register $service from $plist" >&2
  exit 1
fi
for _ in {1..40}; do
  if "$binary" ctl health >/dev/null 2>&1; then
    echo "DeepGemini XPC ready ($service)"
    exit 0
  fi
  sleep 0.3
done
echo "Timed out waiting for DeepGemini XPC ($service)" >&2
exit 1
