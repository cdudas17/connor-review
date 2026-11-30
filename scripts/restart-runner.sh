#!/bin/sh
# Restarts the work runner (port 5175) inside `npm run dev`. Its running jobs are aborted.
pid=$(lsof -ti tcp:5175 -sTCP:LISTEN)
if [ -z "$pid" ]; then
  echo "work runner is not running (start it with npm run dev)" >&2
  exit 1
fi
kill -USR2 $pid && echo "work runner ($pid) restarting"
