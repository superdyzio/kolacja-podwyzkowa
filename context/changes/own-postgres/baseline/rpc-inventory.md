# RPC inventory (baseline, 2026-11-30)

Generated from `pg_proc` of the freshly reset local Supabase database (all 39 migrations) plus a grep of
`.rpc("…")` in `src/` (tests excluded) and `rest("rpc/…")` in `scripts/`. Trigger functions are left out.
The helper column is the `src/lib/sql.ts` variant each call uses in phase 2. "Args needing care" lists the
arguments typed `jsonb`/`json` (pass through `json()`), arrays (a JS array becomes a Postgres array), `date` and
`timestamptz` (send the same string or ISO value the call sends today).

61 functions, 52 of them called from the app or scripts (56 call sites). Every function
is EXECUTE-granted to `service_role` and not to PUBLIC (see `privileges.tsv`); the uncalled ones are used by other
functions or by tests only.

| Function | Returns | Helper | Args needing care | Call sites |
| --- | --- | --- | --- | --- |
| `add_event_waiter` | table(waiter_id bigint, expires_at timestamp with time zone) | rpcRows |  | src/lib/event-waiters/service.ts:122 |
| `add_restaurant_member` | table(member_account_id bigint, member_created boolean, member_has_password boolean, member_exclusive boolean) | rpcRows |  | src/lib/team/service.ts:101 |
| `add_restaurant_owner` | table(owner_account_id bigint, owner_created boolean, owner_has_password boolean) | rpcRows |  | src/lib/platform/service.ts:141 |
| `ai_topic_tokens` | table(model text, input_tokens bigint, output_tokens bigint) | rpcRows |  | src/lib/ai-topics/service.ts:226 |
| `ai_topic_usage` | table(event_used integer, event_failed integer, guest_used integer, guest_busy boolean) | rpcRows |  | src/lib/ai-topics/service.ts:215 |
| `apply_venue_layout` | void | rpcVoid | p_layout jsonb | src/lib/venue/service.ts:527 |
| `apply_venue_template` | jsonb | rpcValue |  | src/lib/templates/service.ts:220 |
| `begin_login_attempt` | table(allowed boolean, retry_after_seconds integer) | rpcRows |  | src/lib/auth/service.ts:177<br>src/lib/event-waiters/service.ts:287 |
| `begin_support_access` | table(grant_id bigint, started_at timestamp with time zone, expires_at timestamp with time zone) | rpcRows |  | src/lib/support/service.ts:35 |
| `change_staff_password` | void | rpcVoid |  | src/lib/auth/service.ts:317 |
| `claim_retention_sweep` | boolean | rpcValue | p_now timestamp with time zone | src/lib/privacy/service.ts:128 |
| `close_event_rsvp` | boolean | rpcValue | p_now timestamp with time zone | src/lib/rsvp/service.ts:229 |
| `copy_event_venue` | void | — |  | not called directly |
| `create_event_from_template` | integer | rpcValue | p_date date | src/lib/templates/service.ts:165 |
| `create_guest_group` | bigint | rpcValue | p_guest_ids bigint[] | src/lib/guests/service.ts:252 |
| `create_restaurant_with_owner` | table(new_restaurant_id integer, owner_account_id bigint, owner_created boolean, owner_has_password boolean) | rpcRows |  | src/lib/platform/service.ts:113 |
| `create_venue_template` | integer | rpcValue |  | src/lib/templates/service.ts:104 |
| `delete_guest` | boolean | rpcValue |  | src/lib/guests/service.ts:233 |
| `delete_quiz_question` | void | rpcVoid |  | src/lib/quiz/service.ts:172 |
| `end_support_access` | boolean | rpcValue |  | src/lib/support/service.ts:112 |
| `event_has_guest_data` | boolean | rpcValue |  | src/lib/privacy/service.ts:274 |
| `expired_guest_data_events` | setof integer | rpcRows (setof scalar) | p_now timestamp with time zone | src/lib/privacy/service.ts:101<br>scripts/lib/platform.mjs:358 |
| `guest_data_expired` | boolean | — | p_event_date date, p_now timestamp with time zone | not called directly |
| `guest_order_lines` | jsonb | rpcValue |  | src/lib/orders/service.ts:333 |
| `guest_published_table_id` | bigint | — |  | not called directly |
| `guest_rsvp_state` | jsonb | rpcValue |  | src/lib/rsvp/service.ts:23 |
| `issue_member_link` | table(link_kind text, link_expires_at timestamp with time zone) | rpcRows | p_invite_expires_at timestamp with time zone, p_reset_expires_at timestamp with time zone | src/lib/team/service.ts:207 |
| `issue_owner_link` | table(link_kind text, link_expires_at timestamp with time zone) | rpcRows | p_invite_expires_at timestamp with time zone, p_reset_expires_at timestamp with time zone | src/lib/platform/service.ts:201 |
| `issue_staff_token` | bigint | rpcValue | p_expires_at timestamp with time zone | src/lib/auth/service.ts:97<br>scripts/lib/platform.mjs:412 |
| `platform_restaurant_list` | table(id integer, name text, created_at timestamp with time zone, disabled_at timestamp with time zone, event_count integer, member_count integer, owners jsonb) | rpcRows |  | src/lib/platform/service.ts:39 |
| `publish_seating` | bigint | rpcValue |  | src/lib/seating/service.ts:348 |
| `purge_event_guest_data` | jsonb | rpcValue | p_now timestamp with time zone | src/lib/privacy/service.ts:67<br>scripts/lib/platform.mjs:372 |
| `quiz_board` | jsonb | rpcValue |  | src/lib/quiz/service.ts:34 |
| `quiz_guest_state` | jsonb | rpcValue |  | src/lib/quiz/service.ts:253 |
| `quiz_options_valid` | boolean | — | p_options text[] | not called directly |
| `quiz_run_action` | void | rpcVoid |  | src/lib/quiz/service.ts:195 |
| `quiz_tv_state` | jsonb | rpcValue |  | src/lib/quiz/service.ts:270 |
| `quiz_tv_version` | text | rpcValue |  | src/lib/quiz/service.ts:292 |
| `record_support_access` | table(restaurant_id integer, restaurant_name text, restaurant_disabled boolean, event_id integer, event_name text, grant_id bigint, reason text, started_at timestamp with time zone, expires_at timestamp with time zone) | rpcRows |  | src/lib/support/service.ts:79 |
| `redeem_staff_token` | bigint | rpcValue | p_session_expires_at timestamp with time zone | src/lib/auth/service.ts:159 |
| `remove_restaurant_member` | void | rpcVoid |  | src/lib/team/service.ts:185 |
| `replace_seating` | void | rpcVoid | p_seats jsonb | src/lib/seating/service.ts:512 |
| `reserve_ai_topic` | bigint | rpcValue |  | src/lib/ai-topics/service.ts:70 |
| `reset_counts` | jsonb | rpcValue |  | src/lib/reset/service.ts:27 |
| `reset_event` | jsonb | rpcValue | p_parts text[], p_starter_questions jsonb | src/lib/reset/service.ts:53 |
| `retention_change_preview` | table(events integer, latest_event_date date) | rpcRows | p_now timestamp with time zone | src/lib/privacy/service.ts:211 |
| `save_guest_guess` | void | rpcVoid |  | src/lib/guesses/service.ts:184 |
| `save_guest_guess_with_place` | void | rpcVoid |  | src/lib/guesses/service.ts:185 |
| `save_guest_rsvp` | void | rpcVoid |  | src/lib/rsvp/service.ts:43 |
| `save_quiz_answer` | void | rpcVoid |  | src/lib/quiz/service.ts:230 |
| `seat_guest` | void | rpcVoid |  | src/lib/seating/service.ts:104 |
| `set_event_menu` | void | rpcVoid | p_item_ids integer[] | src/lib/menu/service.ts:209 |
| `set_event_module_unlock` | text | rpcValue |  | src/lib/modules/service.ts:132 |
| `set_event_rsvp_options` | void | rpcVoid | p_item_ids integer[] | src/lib/rsvp/service.ts:216 |
| `set_order_pieces` | void | rpcVoid | p_pieces integer[] | src/lib/orders/service.ts:284 |
| `set_restaurant_member_role` | void | rpcVoid |  | src/lib/team/service.ts:168 |
| `team_account_exclusive` | boolean | — |  | not called directly |
| `team_lock_actor` | text | — |  | not called directly |
| `team_role_invites` | boolean | — |  | not called directly |
| `team_role_manages` | boolean | — |  | not called directly |
| `team_target_role` | text | — |  | not called directly |
