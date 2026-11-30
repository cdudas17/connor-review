#!/bin/sh
# Keeps the work runner up without `tsx watch`, so hub edits never restart it.
# The runner exits with 75 only when `npm run runner:restart` asks it to; any other exit
# (Ctrl-C, crash) ends this loop, and with it `npm run dev`'s runner process.
while :; do
  node --import tsx src/runner.ts
  code=$?
  [ "$code" -eq 75 ] || exit "$code"
done
