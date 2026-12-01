# VPS runbook

The app and PostgreSQL 17 on one VPS (own-postgres). `context/changes/own-postgres/launch-checklist.md` is the
first-launch order; this page is the durable reference. Every server file lives in `ops/vps/`, and its header says
where it is installed. Only the user deploys or changes the server.

## Layout

| What                               | Where                                                                                                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Releases (one per git sha, 5 kept) | `/srv/kolacja/releases/<sha>/`                                                                                                                        |
| Live release                       | `/srv/kolacja/current` → a release (symlink, switched atomically)                                                                                     |
| App env (secrets)                  | `/etc/kolacja/app.env`, root 0600: `DATABASE_URL`, `RETENTION_TOKEN`, `AI_PROVIDER`, `ANTHROPIC_API_KEY`, `AI_MODEL`                                  |
| Backup env (secrets)               | `/etc/kolacja/backup.env`, root 0600: `BACKUP_AGE_RECIPIENT`, `BACKUP_BUCKET`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `BACKUP_REGION` |
| Scripts                            | `/usr/local/lib/kolacja/retention-call.sh`, `/usr/local/lib/kolacja/backup.sh` (root 0755)                                                            |
| Units                              | `/etc/systemd/system/kolacja{,-retention,-retention-dryrun,-backup}.service`, `kolacja-{retention,backup}.timer`                                      |
| Logs                               | journald namespace `kolacja` (`/etc/systemd/journald@kolacja.conf`: 14 days, 200 MB)                                                                  |
| Local backups                      | `/var/backups/kolacja/` (postgres 0700, 7 kept)                                                                                                       |
| Database                           | `kp_prod` on `localhost:5432` only (`/etc/postgresql/17/main/conf.d/kolacja.conf`)                                                                    |

## Provisioning

1. Follow launch-checklist sections 2–3 (PostgreSQL 17 from PGDG, Node 24, Caddy unless nginx already serves 80/443,
   the `kolacja` system user, `/etc/kolacja/app.env`, the firewall).
2. Ownership: the deploy login (the user in `VPS_SSH`) writes releases and switches `current`; `kolacja` only reads
   them, so the service cannot change its own code:
   `sudo chown <login>:<login> /srv/kolacja /srv/kolacja/releases && sudo chmod 0755 /srv/kolacja /srv/kolacja/releases`.
3. Install the files of `ops/vps/` where their headers say. Then:
   - `sudo install -d -m 0755 /usr/local/lib/kolacja` and the two scripts with `-m 0755`;
   - `sudo install -d -o postgres -g postgres -m 0700 /var/backups/kolacja`;
   - sudoers: replace `deploy` with the login, then `sudo install -m 0440 sudoers-kolacja /etc/sudoers.d/kolacja &&
sudo visudo -cf /etc/sudoers.d/kolacja`;
   - `sudo systemd-analyze verify /etc/systemd/system/kolacja*.service /etc/systemd/system/kolacja*.timer`,
     `sudo systemctl daemon-reload`, `sudo systemctl restart systemd-journald@kolacja` (or reboot);
   - the proxy: `Caddyfile.kolacja` (`caddy validate`) or `nginx-kolacja.conf` (`nginx -t`), with the real domain in
     place of `twoja-domena.example`.
4. `sudo systemctl enable kolacja.service` (it starts after the first deploy creates `current`).

`OnCalendar` with a time zone needs systemd ≥ 249 (Ubuntu 22.04+, Debian 12+).

## Tunnels

The database listens on localhost only. From the laptop:

- production: `ssh -N -L 55433:127.0.0.1:5432 <host>`;
- the load test: `ssh -N -L 4400:127.0.0.1:4400 -L 55434:127.0.0.1:5432 <host>`.

Passwords go in with `read -rs PGPASSWORD; export PGPASSWORD`, never into a URL, a file or the chat.

## Migrations

A migration reaches the database before the code that reads it. With the 55433 tunnel open:

```
MIGRATION_DATABASE_URL=postgres://kp_owner@127.0.0.1:55433/kp_prod npm run db:migrate -- --remote
MIGRATION_DATABASE_URL=postgres://kp_owner@127.0.0.1:55433/kp_prod npm run db:status
```

Read „Deploy order notes” in `docs/architecture/scale-and-deploy.md` first. A failed migration prints the server's
`detail` to your terminal (it can show a row): do not pipe the output into a file that stays.

## Deploy and rollback

`.env.vps` (gitignored, never `.env`):

```
VPS_SSH=<ssh alias from ~/.ssh/config>
MIGRATION_DATABASE_URL=postgres://kp_owner@127.0.0.1:55433/kp_prod
VPS_PUBLIC_URL=https://<domain>/        # optional
```

- `npm run deploy:vps -- --dry-run`: prints every step with the resolved values; no build, ssh or database.
- `npm run deploy:vps`: from a clean `main` (`--allow-branch` for another branch), with the tunnel open and
  `PGPASSWORD` exported. It builds, refuses unless the `kp_prod` ledger has every `db/migrations` file with a matching
  checksum, rsyncs `dist/` to `releases/<sha>`, switches `current`, restarts `kolacja.service`, checks
  `http://127.0.0.1:4321/` on the server, runs `kolacja-retention-dryrun.service` (the token never leaves the VPS),
  checks `VPS_PUBLIC_URL` and keeps the newest 5 releases (never the current one).
- `npm run deploy:vps -- --rollback`: `current` → the next older release, restart, health check. Run it again to go one
  further back. A rollback does not undo a migration: migrations stay additive.

## Logs

- `journalctl --namespace=kolacja -u kolacja -f` (the app), `-u kolacja-retention`, `-u kolacja-retention-dryrun`,
  `-u kolacja-backup`.
- `systemctl list-timers 'kolacja-*'`.
- The proxy keeps no access log (URL paths hold link keys). nginx's error log stays at `crit`; Caddy has no `log`
  directive.

## Rotating RETENTION_TOKEN

1. On the VPS: `openssl rand -hex 32`, put it into `/etc/kolacja/app.env` as `RETENTION_TOKEN=` (root 0600).
2. `sudo systemctl restart kolacja.service`.
3. `sudo systemctl start kolacja-retention-dryrun.service` must succeed. The timer reads the same file, so nothing else
   changes.

## Backups

- Setup and the S3 bucket: launch-checklist section 11 (needs the user's approval: it costs money). Then
  `sudo systemctl enable --now kolacja-backup.timer` (04:45 Warsaw time).
- Open point: on the first real upload, check whether S3 wants an explicit `x-amz-content-sha256` with `--aws-sigv4`;
  if so, enable the commented header in `backup.sh`.
- Before each event: `sudo systemctl start kolacja-backup.service`, then check the journal line and the new file.
- Restore drill (on the laptop, the dump in a 0600 file outside the repo):
  `aws s3 cp s3://<bucket>/kp_prod/<file> - | age -d -i <key> > <file>`, then
  `pg_restore --no-owner --role=kp_owner -d kp_restore_local <file>` on the local Docker Postgres; compare row counts
  with `kp_prod`; drop `kp_restore_local` and delete the file.
- After any real restore: `npm run retention -- --remote` (through the tunnel), then re-apply every guest erasure made
  after the dump time (ask the organizers). Otherwise erased names come back.

## Load test

Launch-checklist section 4: a throwaway `kp_load_local` (the `_local` suffix lets the scripts write to it), a second
instance on 127.0.0.1:4400 (`systemd-run --unit=kolacja-load`, `/etc/kolacja/load.env` with `AI_PROVIDER=mock`), the
4400 + 55434 tunnels, `npm run load:local -- --phones 200 --events 1` from the laptop, `top` / `free -m` on the VPS.
Target: no 5xx, every phone sees the publish within 5 s. Clean up: stop the unit, `dropdb kp_load_local`, remove
`/srv/kolacja/load` and `/etc/kolacja/load.env`. `MemoryMax` in `kolacja.service` is sized from this run.
