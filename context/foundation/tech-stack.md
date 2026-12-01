---
starter_id: 10x-astro-starter
package_manager: npm
project_name: kolacja-podwyzkowa
hints:
  language_family: js
  team_size: solo
  deployment_target: vps
  ci_provider: github-actions
  ci_default_flow: manual-deploy
  bootstrapper_confidence: first-class
  path_taken: standard
  quality_override: false
  self_check_answers: null
  has_auth: true
  has_payments: false
  has_realtime: true
  has_ai: true
  has_background_jobs: false
---

## Why this stack

Jedna osoba buduje w 13 dni aplikację webową dla jednego wieczoru (35–40 gości na telefonach, widok organizatora, widok TV), więc liczą się gotowy, typowany i dobrze znany agentom stack oraz zero pracy z infrastrukturą. 10x-astro-starter to rekomendowany domyślny wybór dla aplikacji webowej w TypeScript i przechodzi wszystkie cztery bramki agent-friendly: Astro z trasami API obsłuży trzy widoki i wywołanie AI po stronie serwera, React dostarczy interaktywne części (plan z pinezkami, losowanie, ranking), a Supabase daje Postgres na trwały stan wieczoru, magazyn plików na zrzut planu i mechanizm odświeżania na żywo. Supabase da się uruchomić lokalnie w Dockerze, więc nocny build nie wymaga kont użytkownika. Dostęp bez kont, przez klucze w linkach, oznacza brak systemu logowania; AI i aktualizacje na żywo są w zakresie. Deploy na Cloudflare Pages (domyślny dla startera), CI na GitHub Actions z auto-deployem po merge. Pewność bootstrappera to first-class, więc możliwe są pojedyncze ręczne kroki przy scaffoldzie.

## Deployment (zmiana 2026-10-30, decyzja użytkownika)

Cloudflare zastąpione przez AWS Lambda — decyzja użytkownika z 2026-10-30 (historia: od 2026-11-30 obowiązuje „Wdrożenie i baza” niżej):

- aplikacja: Astro SSR z adapterem `@astrojs/node` (standalone) jako jedna funkcja AWS Lambda (arm64, `nodejs24.x`, 1024 MB, 15 s) za Function URL (auth NONE — dostęp dają klucze w linkach); warstwa AWS Lambda Web Adapter (v1.1.0, `LambdaAdapterLayerArm64:30`) przekazuje żądania do serwera Node na porcie 8080 (`run.sh`);
- baza: hostowany projekt Supabase (plan Free) w tym samym regionie, ten sam kod co lokalnie (supabase-js + klucz service role po stronie serwera);
- tylko darmowe usługi: bez API Gateway, CloudFront, S3, ECR, VPC/NAT;
- paczka `npm run package:lambda` (serwer zbundlowany, bez `node_modules`), wdrożenie `AWS_REGION=<region> npm run deploy:aws` uruchamia użytkownik (CI niczego nie wdraża);
- konsekwencje: plan sali ≤ 4 MB (limit 6 MB ładunku Lambdy z base64), `security.allowedDomains` ufa `X-Forwarded-Proto: https` od proxy (linki gości i kody QR jako https).

## Konta personelu (zmiana 2026-11-09, F-03 staff-accounts)

(Wzmianki o Supabase i Function URL poniżej to stan z 2026-11-09; obecny stos: „Wdrożenie i baza” niżej.)

Platforma restauracji (M-2) dostała logowanie personelu — `has_auth: true`, ale bez dostawcy tożsamości i bez nowych zależności:

- własne konta w Postgresie (`staff_account`, `restaurant_member` z rolami właściciel / menedżer / kelner, `staff_session`, `staff_token`, `login_attempt`), hasła scrypt z `node:crypto`, sesja 30 dni w ciasteczku `kp-session` (HttpOnly, SameSite=Lax, Secure za proxy https), tokeny przechowywane tylko jako SHA-256;
- Supabase Auth (GoTrue) nadal wyłączone (`supabase start -x gotrue,…`): baza, REST i bramka wystarczają;
- aplikacja nie wysyła e-maili: zaproszenie i reset hasła to jednorazowe linki `/haslo/<token>`, które przekazuje człowiek; pierwszego administratora platformy zakłada `npm run platform:admin`;
- limit prób logowania w bazie (10 na 15 minut na e-mail), bez limitu po IP (za Function URL nie ma zaufanego adresu klienta);
- linki z kluczami (`/o/ /tv/ /g/ /r/`) działają jak dotąd, niezależnie od kont.

## Wdrożenie i baza (zmiana 2026-11-30)

Decyzja użytkownika z 2026-11-30: cała aplikacja i PostgreSQL 17 na jednym VPS w seohost (serwery w Polsce) zamiast AWS Lambda + Supabase (change `own-postgres`, `context/changes/own-postgres/`):

- baza: własny PostgreSQL 17, sterownik postgres.js (`postgres`, jedyna nowa zależność; wartości takie jak z `to_json` Postgresa), cały dostęp po stronie serwera jako rola `kp_app` (BYPASSRLS), migracje jako `kp_owner`; supabase-js, PostgREST i Supabase CLI usunięte;
- migracje w `db/migrations/`, własny runner `npm run db:migrate` (`--remote` dla bazy spoza `*_local`) z rejestrem sum kontrolnych `kp_meta.migration`, `npm run db:status`; `db/provision.sql` zakłada role i bazę;
- lokalnie: Docker Compose `postgres:17` (`npm run db:up`, `npm run db:setup` → baza `kp_local`); testy bazy, smoke, demo i pomiar obciążenia działają tylko na bazie o nazwie `*_local`;
- serwer: Node 24 jako usługa systemd na `127.0.0.1:4321`, za proxy Caddy (albo nginx, jeśli już jest na serwerze) z TLS, które nadpisuje nagłówki `X-Forwarded-*`; logi w journald (14 dni);
- zadania: codzienne usuwanie danych gości przez timer systemd (zamiast EventBridge Scheduler), kopie zapasowe `pg_dump` szyfrowane `age` → S3 eu-central-1 (14 dni) plus 7 kopii na serwerze;
- wdrożenie: `npm run deploy:vps` (uruchamia tylko użytkownik; `ops/vps/`, `docs/ops/vps.md`); `package:lambda` i `deploy:aws` usunięte;
- stara funkcja Lambda i hostowana baza Supabase zostają nietykalnym archiwum kolacji z 2026-11-08.
