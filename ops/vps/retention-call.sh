#!/bin/sh
# The daily guest data clean-up's call (retention-schedule): POST /api/jobs/retention on the app's own port.
#   retention-call.sh run       the nightly run (kolacja-retention.service, from kolacja-retention.timer)
#   retention-call.sh dry-run   the deploy's self-check (kolacja-retention-dryrun.service): counts, deletes nothing
# Installed as /usr/local/lib/kolacja/retention-call.sh (root:root 0755). RETENTION_TOKEN comes from the unit's
# EnvironmentFile (/etc/kolacja/app.env); it reaches curl through stdin (printf is a shell builtin), never argv.
# Exits non-zero unless the app answers 200 with the expected JSON (counts only, printed to the journal).
set -eu

URL='http://127.0.0.1:4321/api/jobs/retention'
BODY_FORMAT='{"job":"guest-data-retention","token":"%s"%s}'

case "${1:-}" in
  run) EXTRA='' ;;
  dry-run) EXTRA=',"dryRun":true' ;;
  *)
    echo "usage: $0 run|dry-run" >&2
    exit 2
    ;;
esac

if [ -z "${RETENTION_TOKEN:-}" ]; then
  echo "RETENTION_TOKEN is not set (EnvironmentFile=/etc/kolacja/app.env)" >&2
  exit 1
fi
TOKEN=$RETENTION_TOKEN
unset RETENTION_TOKEN
case "$TOKEN" in
  *[!A-Za-z0-9+/=_-]*)
    echo "RETENTION_TOKEN has characters outside base64/hex" >&2
    exit 1
    ;;
esac
if [ "${#TOKEN}" -lt 32 ]; then
  echo "RETENTION_TOKEN is shorter than 32 characters (the app keeps the route shut)" >&2
  exit 1
fi

OUT=$(mktemp)
trap 'rm -f "$OUT"' EXIT

# shellcheck disable=SC2059 # the format is the constant above
STATUS=$(printf "$BODY_FORMAT" "$TOKEN" "$EXTRA" |
  curl -sS --max-time 60 -o "$OUT" -w '%{http_code}' \
    -H 'Content-Type: application/json' --data-binary @- "$URL") || {
  echo "retention call failed: no answer from $URL" >&2
  exit 1
}
BODY=$(cat "$OUT")

if [ "$STATUS" != "200" ]; then
  echo "retention call failed: HTTP $STATUS (404 = wrong or missing token, or another body)" >&2
  exit 1
fi
if ! printf '%s' "$BODY" | grep -Eq '"events":[0-9]+' || ! printf '%s' "$BODY" | grep -Eq '"complete":(true|false)'; then
  echo "retention call failed: unexpected answer shape" >&2
  exit 1
fi
if [ -n "$EXTRA" ]; then
  printf '%s' "$BODY" | grep -q '"dryRun":true' || {
    echo "retention self-check failed: the answer is not a dryRun result" >&2
    exit 1
  }
elif printf '%s' "$BODY" | grep -q '"dryRun"'; then
  echo "retention call failed: got a dryRun answer for a real run" >&2
  exit 1
fi

echo "retention ${1}: $BODY"
