# Launch checklist: own-postgres

> Plan: `plan.md` (full) and `plan-brief.md` (two pages), both in this folder. Written 2026-11-30.

Who does what: **YOU** = the user, **CLAUDE** = the agent. CLAUDE never runs a deploy, a migration against `kp_prod`,
or anything on the VPS or AWS. CLAUDE prepares the commands and checks the result afterwards (read-only, and only with
your OK when it touches the VPS or a hosted database).

Never touched by any step below: the old Supabase project `eaubtfkoehpekdckhnxf` (the dinner's archive), the old Lambda
`kolacja-podwyzkowa` and its Function URL (the dinner's printed QR cards point at it).

## 0. Status of the „Kroki po M-2” handover (checked 2026-11-30)

- [x] M-2 closed (2026-11-11, `roadmap.md` `milestone_status: done`, commit 963000f).
- [ ] PR #4 `overnight/m2` → `main`: **open**, superseded. Its commits ship in the one PR `feature/own-postgres` → `main`
      (decided 2026-11-30).
- [ ] Manual checklist (`overnight-report.md`, „Ręczna checklista” runs 1 and 2): **open**.
- [ ] Lawyer (S-30 points): **open**. No DPA with the restaurant yet.
- [ ] Demo (real plan and menu, demo date, steps 1–7): **open**.
- [ ] Two decisions (admin as owner, guests reset vs RSVP): **open**. Recommendations in section 16.
- [ ] Deploy: **open**. Changed since the handover: no Supabase, no Lambda. The app and Postgres run on the seohost VPS.
      The empty database gets all 39 migrations (section 7), not 22.

## 1. Approve and open the PR (the "no code until I approve the plan" gate)

- [x] YOU approve `plan-brief.md` and `plan.md` (2026-11-30). PR #4 is not merged on its own: `feature/own-postgres` stays
      on top of `overnight/m2`, and one PR `feature/own-postgres` → `main` carries M-2 and this change.
- [x] CLAUDE opens that PR as a draft, so CI runs on every pushed phase (PR #5).
- [ ] YOU merge it when phases 1–6 are done, with a merge commit (not a squash). GitHub then also shows PR #4 as merged;
      after a squash merge #4 stays open, and you close it.

## 2. VPS track V1: read-only check (YOU, can run today)

- [ ] YOU, with your ssh alias in place of `<host>`:

```
! ssh <host> 'uname -a; head -3 /etc/os-release; nproc; free -m; df -h /; ss -ltnp 2>/dev/null | head -40; for b in nginx apache2 httpd caddy docker psql node; do printf "%s: " $b; command -v $b || echo -; done; systemctl list-units --type=service --state=running --no-pager | head -40'
```

- [ ] YOU, also read-only (firewall and IPv6):
      `! ssh <host> 'ip -6 addr show scope global; sudo -n ufw status verbose 2>&1 | head -20; sudo -n nft list ruleset 2>/dev/null | head -40'`
- [ ] CLAUDE applies the decision rules and writes the result into `plan.md` (Phase 5 notes):
  - **Proxy:** if nginx or apache already holds 80/443, add a vhost there. Otherwise install Caddy.
  - **Port 5432:** if something already listens there (another Postgres), PostgreSQL 17 gets the next free port
    (5433). Every tunnel below then uses that port instead of 5432.
  - **RAM:** with 1 GB and other sites on the box, flag the risk before the load gate (section 4). 2 GB is the comfortable size.
  - **OS:** Ubuntu 22.04/24.04 or Debian 12 → the commands in section 3 apply as written. Anything else → CLAUDE rewrites them.
  - **IPv6:** a global address means an AAAA record (section 6). No address means an A record only.
  - **Firewall:** keep every port that other sites need. Never enable ufw on a box whose public ports aren't all listed first.

## 3. Implementation P1–P4 (CLAUDE) and VPS track V2 (YOU), in parallel

- [x] CLAUDE: P1 Baselines and driver foundation → P2 Port the app code → P3 Port the tests and scripts → P4 Own Postgres,
      Supabase removed. Each phase is committed green and pushed. Verify: `npm run lint`, `npx astro check`, `npm test`
      (P1–P3 on the local Supabase Postgres on 54322, P4 on `kp_local`), `npm run build`, smoke against the preview.
      Done 2026-12-01 (last code commit e3bf421, CI green on PR #5). Deviations and open points:
      `implementation-notes.md`.
- [ ] YOU, V2 provisioning. **Adjust after the V1 output.** Ubuntu/Debian shown. Run them one by one:

```
# PostgreSQL 17 from the official PostgreSQL apt repository (PGDG)
sudo apt install -y curl ca-certificates postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt install -y postgresql-17
# Settings for OUR cluster only (if 17 shares a cluster with another site, do not lower max_connections)
printf "listen_addresses = 'localhost'\ntimezone = 'UTC'\nmax_connections = 30\nshared_buffers = 128MB\npassword_encryption = scram-sha-256\n" | sudo tee /etc/postgresql/17/main/conf.d/kolacja.conf
# pg_hba: put these two lines ABOVE the default "host all all" lines in /etc/postgresql/17/main/pg_hba.conf
#   host  kp_prod,kp_load_local  kp_app,kp_owner  127.0.0.1/32  scram-sha-256
#   host  kp_prod,kp_load_local  kp_app,kp_owner  ::1/128       scram-sha-256
sudo systemctl restart postgresql

# Node 24 (NodeSource; or the official tarball under /opt)
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt install -y nodejs

# Caddy (only if V1 found no nginx/apache on 80/443)
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy

# Service user, folders, env file. The release folders belong to YOUR ssh login (deploy:vps writes them over ssh);
# the service user kolacja only reads them (docs/ops/vps.md)
sudo useradd --system --home /srv/kolacja --shell /usr/sbin/nologin kolacja
sudo install -d -o "$USER" -g "$USER" -m 0755 /srv/kolacja /srv/kolacja/releases
sudo install -d -m 0700 /etc/kolacja && sudo install -m 0600 /dev/null /etc/kolacja/app.env

# Logs: own journald namespace, 14 days (the unit sets LogNamespace=kolacja; read with journalctl --namespace=kolacja)
printf "[Journal]\nMaxRetentionSec=14day\nSystemMaxUse=200M\n" | sudo tee /etc/systemd/journald@kolacja.conf

# Firewall: only after reading the existing rules (section 2)
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp
```

- [ ] CLAUDE verifies (read-only, with your OK): `ss -ltnp` shows Postgres on 127.0.0.1/::1 only and nothing new on a
      public address; `psql --version` 17; `node --version` v24; `caddy version` or `nginx -v`; `sudo ufw status`.

## 4. Load gate on the VPS (after P4, before launch)

Goal: 1 event, 200 phones, no 5xx, every phone sees the publish within 5 s. Measured on the real 1 shared vCPU.

- [ ] YOU, on the VPS: `sudo -u postgres psql -v ON_ERROR_STOP=1 -v db=kp_load_local -f provision.sql` (the same
      idempotent `db/provision.sql` from P4; it creates the database from template0 with ICU `en-US`, locale `C.UTF-8`).
- [ ] YOU, on the laptop: build, copy, and open the tunnels:
      `npm run build && rsync -a --delete dist/ <host>:/srv/kolacja/load/`, then
      `ssh -N -L 4400:127.0.0.1:4400 -L 55434:127.0.0.1:5432 <host>`.
- [ ] YOU: migrate it. The name ends in `_local`, so no `--remote` is needed. Type the password into `read -rs PGPASSWORD; export PGPASSWORD`, never into the URL.
      `MIGRATION_DATABASE_URL=postgres://kp_owner@127.0.0.1:55434/kp_load_local npm run db:migrate`
- [ ] YOU, on the VPS: start a second instance from a 0600 env file `/etc/kolacja/load.env` (`DATABASE_URL` →
      `kp_load_local`, `AI_PROVIDER=mock`, `HOST=127.0.0.1`, `PORT=4400`):
      `sudo systemd-run --unit=kolacja-load --uid=kolacja -p EnvironmentFile=/etc/kolacja/load.env node /srv/kolacja/load/server/entry.mjs`
- [ ] YOU, on the laptop: `BASE_URL=http://localhost:4400 DATABASE_URL=postgres://kp_app@127.0.0.1:55434/kp_load_local npm run load:local -- --phones 200 --events 1`.
      On the VPS meanwhile: `top` and `free -m`.
- [ ] CLAUDE reads the output against the target and records it in `plan.md` and `scale-and-deploy.md`.
      **On failure:** first the two free levers in `docs/architecture/scale-and-deploy.md` („Levers”: pass the version reads
      into `getGuestState`, cache `guestDrawing` per snapshot), then re-measure. If it still fails, CLAUDE asks you about a
      bigger seohost plan, chosen by the failure type: memory-bound (swap, OOM) → 1C_4G (60 PLN a month), CPU-bound (the
      vCPU at 100%) → 2C_4G (80 PLN). That is money.
- [ ] YOU clean up: `sudo systemctl stop kolacja-load`, `sudo -u postgres dropdb kp_load_local`, remove
      `/srv/kolacja/load` and `/etc/kolacja/load.env`.

## 5. Implementation P5 + P6 (CLAUDE)

- [x] P5 VPS hosting in the repo: `ops/vps/` (`kolacja.service`, the retention and backup units and timers, the Caddy site
      or the nginx vhost, `journald@kolacja.conf`, the backup script) plus `npm run deploy:vps`. Lambda packaging and
      `deploy:aws` removed.
- [x] P6 Docs and legal: CLAUDE.md, `tech-stack.md`, the README deploy section, `docs/architecture/*`, both legal drafts
      and `LEGAL_DRAFT_DATE`.
- [x] CLAUDE verifies: the full suite, the smoke and the build are green, and CI is green on the PR from section 1. (2026-12-01, 3cc71b7)
      YOU merge it.

## 6. Domain (YOU buy, CLAUDE checks)

- [ ] CLAUDE rechecks availability right before you buy (`dig NS` for .pl, because NASK limits RDAP; RDAP for the rest).
      As of 2026-11-29: **zasiadamy** free in .pl/.com/.app/.eu/.io; **ktoobok** free everywhere; **cenone** free in
      .pl/.app/.eu/.io, with cenone.com parked at Sedo.
- [ ] YOU choose and buy it (money; the trademark check at EUIPO/UPRP is yours). It must be neutral: it is printed on every
      restaurant's QR cards (white-label).
- [ ] YOU: DNS `A` → the VPS IPv4, plus `AAAA` → its IPv6 if V1 found one. Then the proxy site for that host
      (`ops/vps/` from P5) and `sudo systemctl reload caddy`. Caddy fetches the certificate itself.
- [ ] CLAUDE checks with `curl` (public, no secrets) and you check in the browser:
  - `curl -sI http://<domain>/` → a 30x redirect to `https://<domain>/`.
  - A page that prints guest links or a QR shows `https://<domain>/…` (`Astro.url` is https).
  - Spoofing: `curl -s -H 'X-Forwarded-Host: evil.example' -H 'X-Forwarded-Proto: http' https://<domain>/<that page>`
    contains no `evil.example` and no `http://` links. The proxy overwrites both headers.
  - Cookies: `curl -si "https://<domain>/?lang=en" | grep -i set-cookie` shows the attributes. YOU check in DevTools that
    `kp-session` and `kp-waiter` carry `Secure` and `HttpOnly`.
  - Origin check: a form POST with `-H 'Origin: https://evil.example' -H 'Content-Type: application/x-www-form-urlencoded'`
    gets 403. The same request with `Origin: https://<domain>` is not refused by the origin check.
  - Body limit: a 6 MB POST gets 413 from the proxy. YOU upload a real ~4 MB plan photo in a test event and it passes.
- Why this works: `astro.config.mjs` sets `security.allowedDomains: [{ protocol: "https" }]`, so Astro trusts
  `X-Forwarded-Proto: https` and any `X-Forwarded-Host`. Node listens on `127.0.0.1:4321`, so
  the internet reaches it only through the proxy. Other local processes on the shared box can call it directly with their
  own headers, but that changes only the answer they get themselves. Caddy, or the vhost's `proxy_set_header` lines, replace whatever the client sent. The trust
  feeds `Astro.url.origin` (QR codes, guest links), the CSRF check and the cookie `Secure` flag.

## 7. Database: provision, then all 39 migrations (YOU)

Why 39 and not 22: `kp_prod` is empty. The 22 assumed the old project, which already had v1's 17. The data-changing
„Deploy order notes” in `docs/architecture/scale-and-deploy.md` (export before the retention purge, the guest-erasure
backfill, the default restaurant, reset keys, „Wydane”) act on existing data, and there is none.

- [ ] YOU, on the VPS: `sudo -u postgres psql -v ON_ERROR_STOP=1 -v db=kp_prod -f provision.sql` (copied from `db/provision.sql`;
      idempotent, its header documents the flags). It creates `kp_owner`, `kp_app` (BYPASSRLS), `kp_prod` (template0, ICU `en-US`,
      `C.UTF-8`, UTC), the `extensions` schema and pgcrypto. Set the passwords interactively with
      `sudo -u postgres psql -c '\password kp_owner'` (and `kp_app`), never in a file.
- [ ] YOU, on the laptop: open `ssh -N -L 55433:127.0.0.1:5432 <host>`, then `read -rs PGPASSWORD; export PGPASSWORD` and
      `MIGRATION_DATABASE_URL=postgres://kp_owner@127.0.0.1:55433/kp_prod npm run db:migrate -- --remote`.
      It prints the target (`kp_prod` on 127.0.0.1:55433). Confirm it before it runs. It applies all 39 in name order,
      from `20261026232057_create_event` to `20261111110000_review2_fixes`, each in its own transaction.
- [ ] CLAUDE verifies read-only (with your OK, through your tunnel):
  - `npm run db:status` shows 39/39 applied, every checksum matches, nothing pending;
  - the privilege parity of P4 (the checks of `scripts/db-parity-check.mjs`, which reads a local database; phase 5 gives the read-only command for `kp_prod`) shows `kp_app` with DML on every table, EXECUTE on every function the app calls (`baseline/rpc-inventory.md`; the 4 trigger functions have none and need none), sequence usage and `usage` on `extensions`, and `kp_app` is not the owner of anything;
  - `select current_setting('TimeZone')` = `UTC`; `datlocprovider` = `i`.

## 8. RETENTION_TOKEN and the app env (YOU)

- [ ] YOU, on the VPS: fill `/etc/kolacja/app.env` (0600 root) with `DATABASE_URL=postgres://kp_app:<pw>@127.0.0.1:5432/kp_prod`,
      `RETENTION_TOKEN=` (from `openssl rand -hex 32`, run on the VPS), `AI_PROVIDER` (`mock` or `anthropic`), optionally
      `ANTHROPIC_API_KEY`, and `AI_MODEL`. These secrets never go into the repo, the scratchpad or the chat.
- [ ] CLAUDE verifies only the shape: `sudo stat -c '%a %U' /etc/kolacja/app.env` → `600 root`, and that every variable
      name is present (`sudo cut -d= -f1 /etc/kolacja/app.env`, names only).

## 9. Deploy (YOU)

- [ ] YOU, prerequisites (finalised in P5): `.env.vps` with `VPS_SSH` and `MIGRATION_DATABASE_URL` (the 55433 tunnel from
      section 7 open; the password via `read -rs PGPASSWORD; export PGPASSWORD`, never in the file).
- [ ] YOU: `npm run deploy:vps`. It refuses when the `kp_prod` ledger lacks a repo migration. It builds, rsyncs
      `/srv/kolacja/releases/<git-sha>`, switches `/srv/kolacja/current`, restarts `kolacja.service`, checks health on
      127.0.0.1:4321 and runs the retention dryRun (exit 1 when that fails).
- [ ] YOU: `sudo systemctl enable --now kolacja-retention.timer kolacja-backup.timer` (backup only after section 11).
- [ ] CLAUDE verifies:
  - `systemctl list-timers 'kolacja-*'` shows retention at 04:15 Europe/Warsaw;
  - after the first night, `journalctl --namespace=kolacja -u kolacja-retention --since yesterday` shows a result with counts only;
  - a key route (a real organizer link) answers with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, like the local smoke;
  - an unknown key gets the identical 404.

## 10. First data (YOU)

- [ ] YOU, through the 55433 tunnel: `DATABASE_URL=postgres://kp_app@127.0.0.1:55433/kp_prod npm run platform:admin -- <email> --remote`
      → a one-time `/haslo/<token>` link. Your email stays on your machine and the VPS; CLAUDE never sends it anywhere.
- [ ] YOU: set the password, then create the restaurant in the platform panel and send the owner's invitation.
- [ ] CLAUDE verifies (with your OK): `DATABASE_URL=… npm run links` (read-only, needs no flag) or the panel lists the restaurant. No test data on
      `kp_prod`: the smoke and demo refuse it by design.

## 11. Backups (AWS check → YOUR approval → setup → drill)

- [ ] YOU: `! aws login --profile mikusia`. CLAUDE (read-only): `aws freetier get-account-plan-state --profile mikusia`.
      On the new **Free plan** the account closes after 6 months unless upgraded, and that deletes the backups. Then
      upgrade first or choose another target. On a legacy or paid account: go on.
- [ ] YOU approve the bucket and the key. Estimated cost: a few cents a month at most (dumps of one restaurant,
      14 days kept, S3 Standard in eu-central-1; an estimate, not a quote).
- [ ] After your explicit yes, CLAUDE (or YOU) runs, with `B=<bucket name>`:

```
aws s3api create-bucket --bucket $B --region eu-central-1 --create-bucket-configuration LocationConstraint=eu-central-1 --profile mikusia
aws s3api put-public-access-block --bucket $B --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true --profile mikusia
aws s3api put-bucket-encryption --bucket $B --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}' --profile mikusia
aws s3api put-bucket-lifecycle-configuration --bucket $B --lifecycle-configuration '{"Rules":[{"ID":"expire-14d","Status":"Enabled","Filter":{"Prefix":"kp_prod/"},"Expiration":{"Days":14}}]}' --profile mikusia
aws iam create-user --user-name kolacja-backup-writer --profile mikusia
aws iam put-user-policy --user-name kolacja-backup-writer --policy-name put-only --profile mikusia --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"s3:PutObject\",\"Resource\":\"arn:aws:s3:::$B/kp_prod/*\"}]}"
```

- [ ] YOU only (the secret must not pass through the chat): `aws iam create-access-key --user-name kolacja-backup-writer --profile mikusia`
      → straight into a 0600 `/etc/kolacja/backup.env` on the VPS.
- [ ] YOU: `age-keygen -o <offline place>/kolacja-backup.agekey` on the laptop. The private key stays offline (password
      manager). Only the `age1…` public key goes into `backup.env`. On the VPS: `sudo apt install -y age`.
- [ ] YOU: the first backup with `sudo systemctl start kolacja-backup.service`. CLAUDE verifies: the journal line, a new
      encrypted file in `/var/backups/kolacja/` (7 kept), and `aws s3 ls s3://$B/kp_prod/ --profile mikusia`.
- [ ] YOU, the restore drill on the laptop. The dump goes to a 0600 file outside the repo and the scratchpad:
      `aws s3 cp s3://$B/kp_prod/<file> - --profile mikusia | age -d -i <key> > <file>`, then `pg_restore --no-owner --role=kp_owner`
      into `kp_restore_local` on the local Docker Postgres. CLAUDE compares the row counts with `kp_prod`. Then YOU drop
      `kp_restore_local` and delete the file.
- [ ] After any REAL restore: `npm run retention -- --remote` and re-apply every guest erasure made after the dump time
      (ask the organizers). Otherwise erased names come back.

## 12. After deploy: the manual checklist (YOU, real devices)

Full lists: `context/foundation/overnight-report.md`, „Ręczna checklista na rano” (about lines 78–93) and „Ręczna
checklista (przebieg 2)” (about lines 190–203). The three that need real hardware:

- [ ] S-24 prints, Chrome print preview, for all four print types: A4 with no address header, cut and fold lines, the
      brand strip, the board as A3. Folded place cards and table cards readable from both sides. The demo „Wydruki” links open and print.
- [ ] S-28 pub quiz on a real TV plus a phone:
  - TV: announcement, question, reveal with counts, results, readable at 16:9;
  - phone: answer, change it, right/wrong, place, nothing of anyone else's;
  - the client page in PL/EN: preparation, the whole quiz, the ranking.
- [ ] S-27 offline on a real tablet and phone over https (needs the domain):
  - the live page, then `…/odczyt` with „Stan z …”;
  - without Wi-Fi, the last state shows; after noon the next day, nothing;
  - after logging out, the floor slot and the `/panel/obsluga/*` worker are gone.
- [ ] Publish → phone timing with a stopwatch on 3–5 devices: ≤ 5 s from „Opublikuj”. During a publish YOU watch
      `journalctl --namespace=kolacja -u kolacja -f` (no 5xx) and `top` (CPU, RAM). This replaces the CloudWatch bullet in
      `scale-and-deploy.md`. CLAUDE records the numbers there.

## 13. Demo run-through (YOU, locally)

- [ ] Locally, on `kp_local`: `AI_PROVIDER=mock npm run preview`, then `npm run demo -- --name "<restaurant>" --plan <image> --venue <json> --menu <csv>`.
      `npm run demo` refuses any non-`_local` database on purpose (fixed demo passwords must never exist on production).
- [ ] The real floor plan and menu (PRD v2 Open Question 2) and the demo date (Open Question 3). The demo event is always „today”.
- [ ] Walk steps 1–7 of `docs/scenariusz-pokazu.md`.

## 14. The lawyer (YOU)

- [ ] The S-30 points (overnight-report.md, about line 176):
  - operator identity and contact;
  - the form of the contract with the restaurant and when the terms are accepted;
  - the DPA (none yet);
  - legal bases, including diets and allergies as health data (GDPR Art. 9);
  - controller and processor roles for the staff and the per-event waiters;
  - who controls the guest data the client enters;
  - retention of staff accounts, technical logs and backups;
  - processors, regions and transfers outside the EEA;
  - cookies (information or consent);
  - the organizer's offline copy that does not expire on the device;
  - liability, complaints, governing law and the effective date.
- [ ] New facts for the lawyer (in both drafts after P6):
  - processors for the platform: the VPS provider seohost (Poland), AWS S3 eu-central-1 for encrypted backups, and Anthropic for AI topics (no guest data);
  - Supabase and AWS Lambda are no longer processors of the platform;
  - backup retention 14 days, on the VPS 7 days;
  - server logs kept 14 days;
  - the DPA with the restaurant.
    Unknown facts (legal names, addresses) stay `[…]` placeholders.

## 15. Printing (YOU, last)

- [ ] Print no QR cards and no links until the final domain is live and every check in section 6 passes. The origin is
      baked into every guest, TV, restaurant and organizer link and every QR code. A link printed against a temporary host
      stays wrong forever.

## 16. The two open decisions (recommendations)

Neither blocks the infra launch. Each is a small separate change after own-postgres: `admin-owner-guard` and `reset-keeps-rsvp`.

### a) An admin adding their own account as an owner (`admin-owner-guard`)

Facts:

- `addRestaurantOwner` (`src/lib/platform/service.ts:135-157`) calls `add_restaurant_owner`
  (`20261109160000_platform_restaurants.sql:29-61`), with no admin check and no log row.
- `ownerResult` (lines 73–98) issues a link only for an account without a password. An account with a password becomes a
  member without a `support_log` row (test `platform-restaurants.test.ts:280-295`; `m2-review.md:110`).
- A member gets writes, diets, export, keys and the floor, which read-only, logged support mode never gives.
- The team page shows no admin mark. An admin owner can remove the original owner.
- This conflicts with PRD FR-021 (`prd-v2.md:185`: every admin entry is logged and visible to the owner) and with
  `staff-panel.md:13,21` versus `:59`.

Options:

1. Leave it, with a house rule.
2. Refuse admin-flagged accounts only. That doesn't close it: the admin can add a second, unflagged account.
3. **Recommended:**
   - `add_restaurant_owner` and `addRestaurantOwner` refuse an account that is a platform admin;
   - every owner the admin adds through the platform panel gets a log row the restaurant's owners see (FR-021; e.g. a new kind in the append-only `support_log`);
   - the team page marks owners added by the admin.

   The visible log is what closes the gap.

Cost of 3: one migration (a new function version), the service, PL/EN texts, the team page marker, the tests, a smoke check and
`staff-panel.md`. About half a day.
Until it ships: you are the only admin, so the rule is "don't add your own account".

### b) The „guests” reset clearing the RSVP settings (`reset-keeps-rsvp`)

Facts:

- The latest `reset_event` (`20261111100000_rsvp_reset.sql:82-84`) makes `guests` imply `rsvp`. That deletes
  `event_rsvp_option` and sets `rsvp_deadline = null` (`:142-146`).
- The UI shows `rsvp` ticked and locked, with „wymagane przez” (`messages.ts:38,107`).
- The deadline and the options are event settings, and the `guest_rsvp` answers already cascade with the guests.
- The original design kept them (`overnight-log.md:200`). Commit e429104 changed it with no logged reason.

Options:

1. Keep the current behaviour.
2. **Recommended:** `guests` no longer implies `rsvp`. A rehearsal followed by the real guest list needs the deadline and
   the options kept, and `rsvp` stays selectable on its own to clear them.

Cost of 2:

- a new migration replacing `reset_event` without `rsvp` in the `guests` expansion;
- `RESET_IMPLIES` in `parts.ts`;
- the texts (`messages.ts:38,107`);
- the tests (`parts.test.ts:50-52,93`, `reset.test.ts:257-288`);
- smoke section 24;
- the Reset section of `docs/architecture/events.md`.

About 2–3 hours. Even on the new empty DB a new migration is the clean way, because it keeps the additive rule. Deploy the
code right after it, as with `rsvp_reset` (the reset preview's count keys).
