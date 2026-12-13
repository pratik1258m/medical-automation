#!/usr/bin/env bash
# Keeps the Samarth gateway alive. Restarts node after a crash with a short
# backoff. Use this on a deployed machine instead of a bare "npm start".
set -u
cd "$(dirname "$0")/.." || exit 1

while true; do
  START=$(date +%s)
  node server.js
  CODE=$?
  UPTIME=$(( $(date +%s) - START ))

  # A clean stop (Ctrl+C / SIGTERM) of a healthy process ends the supervisor.
  if [ "$CODE" -eq 0 ] && [ "$UPTIME" -gt 300 ]; then
    echo "Gateway stopped cleanly. Exiting supervisor."
    exit 0
  fi

  if [ "$UPTIME" -lt 300 ]; then
    SLEEP=30
  else
    SLEEP=5
  fi
  echo "Gateway exited (code $CODE) after ${UPTIME}s. Restarting in ${SLEEP}s..."
  sleep "$SLEEP"
done
