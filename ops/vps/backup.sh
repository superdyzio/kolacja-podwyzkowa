#!/bin/sh
# The nightly encrypted dump of kp_prod (kolacja-backup.service, as postgres with peer auth):
#   pg_dump -Fc kp_prod | age -r <BACKUP_AGE_RECIPIENT> → /var/backups/kolacja/kp_prod-<UTC stamp>.dump.age (0600),
#   7 local copies kept, then a PUT to s3://$BACKUP_BUCKET/kp_prod/ with curl --aws-sigv4.
# Installed as /usr/local/lib/kolacja/backup.sh (root:root 0755); /var/backups/kolacja is postgres:postgres 0700.
# Env (EnvironmentFile=/etc/kolacja/backup.env, root 0600): BACKUP_AGE_RECIPIENT (age1…, public key only),
# BACKUP_BUCKET, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, optional BACKUP_REGION (default eu-central-1).
# The credentials reach curl through `--config -` (stdin; printf is a shell builtin), never argv or curl's env.
# A failed dump leaves no file; a failed upload fails the unit and keeps the local copy.
set -eu
umask 077

DB=kp_prod
DIR=/var/backups/kolacja
KEEP=7
REGION=${BACKUP_REGION:-eu-central-1}

for name in BACKUP_AGE_RECIPIENT BACKUP_BUCKET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY; do
  eval "value=\${$name:-}"
  if [ -z "$value" ]; then
    echo "$name is not set (EnvironmentFile=/etc/kolacja/backup.env)" >&2
    exit 1
  fi
done
RECIPIENT=$BACKUP_AGE_RECIPIENT
BUCKET=$BACKUP_BUCKET
KEY_ID=$AWS_ACCESS_KEY_ID
SECRET=$AWS_SECRET_ACCESS_KEY
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY value

case "$RECIPIENT" in
  age1*) ;;
  *)
    echo "BACKUP_AGE_RECIPIENT must be an age1… public key" >&2
    exit 1
    ;;
esac
case "$BUCKET$REGION" in
  *[!a-z0-9.-]*)
    echo "BACKUP_BUCKET / BACKUP_REGION may hold only a-z 0-9 . -" >&2
    exit 1
    ;;
esac
case "$KEY_ID$SECRET" in
  *[!A-Za-z0-9+/=]*)
    echo "AWS credentials hold unexpected characters" >&2
    exit 1
    ;;
esac

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
NAME="$DB-$STAMP.dump.age"
PARTIAL="$DIR/.$NAME.partial"
DUMP_OK="$DIR/.dump-ok"
trap 'rm -f "$PARTIAL" "$DUMP_OK"' EXIT
rm -f "$DUMP_OK"

# POSIX sh has no pipefail: pg_dump's own success is recorded in a file, age's is the pipeline's status.
{ if pg_dump -Fc "$DB"; then : > "$DUMP_OK"; fi; } | age -r "$RECIPIENT" -o "$PARTIAL"
if [ ! -f "$DUMP_OK" ]; then
  echo "backup failed: pg_dump of $DB failed (nothing kept)" >&2
  exit 1
fi
mv "$PARTIAL" "$DIR/$NAME"
echo "backup: $DIR/$NAME ($(wc -c < "$DIR/$NAME") bytes)"

# Keep the newest $KEEP local copies.
ls -1t "$DIR"/"$DB"-*.dump.age | tail -n +$((KEEP + 1)) | while read -r old; do
  rm -f -- "$old"
done

# Upload. On the first real upload confirm whether S3 needs an explicit payload hash with --aws-sigv4; if it does,
# add: -H "x-amz-content-sha256: $(sha256sum "$DIR/$NAME" | cut -d' ' -f1)" (launch-checklist.md section 11).
if ! printf 'user = "%s:%s"\n' "$KEY_ID" "$SECRET" |
  curl -sS --fail --max-time 600 --config - \
    --aws-sigv4 "aws:amz:$REGION:s3" \
    --upload-file "$DIR/$NAME" \
    "https://$BUCKET.s3.$REGION.amazonaws.com/$DB/$NAME"; then
  echo "backup upload failed: the local copy $DIR/$NAME is kept" >&2
  exit 1
fi
echo "backup uploaded: s3://$BUCKET/$DB/$NAME"
