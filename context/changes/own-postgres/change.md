---
change_id: own-postgres
title: Move the platform off Supabase onto our own Postgres and launch it
status: implementing
created: 2026-11-29
updated: 2026-11-30
---

## Notes

Session „launch” (2026-11-28/29). The M-2 platform (PR #4) goes live for one restaurant without any Supabase: own Postgres on the user's seohost VPS or AWS free tier, no supabase-js, no Supabase CLI, no Supabase roles in SQL. Sources: the user's launch brief in that session, context/foundation/prd-v2.md, docs/architecture/scale-and-deploy.md, context/foundation/tech-stack.md, the memory „Kroki po M-2”. Plan approved 2026-11-30. Built on `feature/own-postgres` on top of `overnight/m2`; one PR to main carries M-2 and this change (the user merges it).
