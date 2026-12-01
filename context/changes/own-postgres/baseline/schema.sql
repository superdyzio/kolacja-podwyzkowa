--
-- PostgreSQL database dump
--


-- Dumped from database version 17.11
-- Dumped by pg_dump version 17.11

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA public;


--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA public IS 'standard public schema';


--
-- Name: add_event_waiter(integer, integer, text, bigint, text, text, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.add_event_waiter(p_event_id integer, p_restaurant_id integer, p_display_name text, p_created_by bigint, p_link_hash text, p_code_hash text, p_max integer) RETURNS TABLE(waiter_id bigint, expires_at timestamp with time zone)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_date date;
  v_archived timestamptz;
  v_expires timestamptz;
  v_count integer;
  v_id bigint;
begin
  select e.event_date, e.archived_at into v_date, v_archived
  from public.event e
  where e.id = p_event_id and e.restaurant_id = p_restaurant_id and not e.is_template
  for update;
  if not found then
    raise exception 'EVENT_NOT_FOUND';
  end if;

  -- Noon of the next day in the platform's time zone (the floor window's end).
  v_expires := ((v_date + 1) + time '12:00') at time zone 'Europe/Warsaw';
  if v_archived is not null or v_expires <= now() then
    raise exception 'EVENT_CLOSED';
  end if;

  select count(*) into v_count from public.event_waiter w where w.event_id = p_event_id;
  if v_count >= p_max then
    raise exception 'TOO_MANY';
  end if;

  insert into public.event_waiter (event_id, restaurant_id, display_name, created_by, expires_at, link_hash, code_hash)
  values (p_event_id, p_restaurant_id, p_display_name, p_created_by, v_expires, p_link_hash, p_code_hash)
  returning id into v_id;

  return query select v_id, v_expires;
end;
$$;


--
-- Name: FUNCTION add_event_waiter(p_event_id integer, p_restaurant_id integer, p_display_name text, p_created_by bigint, p_link_hash text, p_code_hash text, p_max integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.add_event_waiter(p_event_id integer, p_restaurant_id integer, p_display_name text, p_created_by bigint, p_link_hash text, p_code_hash text, p_max integer) IS 'Adds a per-event waiter (S-21b) under the event row lock: EVENT_NOT_FOUND, EVENT_CLOSED (archived or window over), TOO_MANY.';


--
-- Name: add_restaurant_member(integer, bigint, text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.add_restaurant_member(p_restaurant_id integer, p_actor_id bigint, p_email text, p_display_name text, p_role text) RETURNS TABLE(member_account_id bigint, member_created boolean, member_has_password boolean, member_exclusive boolean)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
#variable_conflict use_column
declare
  v_actor_role text;
  v_account_id bigint;
  v_password_hash text;
  v_created boolean := false;
begin
  if p_role not in ('owner', 'manager', 'waiter') then
    raise exception 'INVALID_ROLE' using errcode = 'P0001';
  end if;
  v_actor_role := public.team_lock_actor(p_restaurant_id, p_actor_id);
  if not public.team_role_invites(v_actor_role, p_role) then
    raise exception 'NOT_ALLOWED' using errcode = 'P0001';
  end if;

  insert into public.staff_account (email, display_name)
  values (p_email, p_display_name)
  on conflict (email) do nothing
  returning id, password_hash into v_account_id, v_password_hash;
  if found then
    v_created := true;
  else
    select id, password_hash into v_account_id, v_password_hash from public.staff_account where email = p_email;
  end if;

  if exists (
    select 1 from public.restaurant_member where restaurant_id = p_restaurant_id and account_id = v_account_id
  ) then
    raise exception 'ALREADY_MEMBER' using errcode = 'P0001';
  end if;
  if v_password_hash is null and not public.team_account_exclusive(p_restaurant_id, v_account_id) then
    raise exception 'PENDING_ELSEWHERE' using errcode = 'P0001';
  end if;
  insert into public.restaurant_member (restaurant_id, account_id, role)
  values (p_restaurant_id, v_account_id, p_role);

  return query select
    v_account_id,
    v_created,
    v_password_hash is not null,
    public.team_account_exclusive(p_restaurant_id, v_account_id);
end;
$$;


--
-- Name: FUNCTION add_restaurant_member(p_restaurant_id integer, p_actor_id bigint, p_email text, p_display_name text, p_role text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.add_restaurant_member(p_restaurant_id integer, p_actor_id bigint, p_email text, p_display_name text, p_role text) IS 'Invites an e-mail into a restaurant within the actor''s scope (account created without a password when missing).';


--
-- Name: add_restaurant_owner(integer, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.add_restaurant_owner(p_restaurant_id integer, p_email text, p_display_name text DEFAULT NULL::text) RETURNS TABLE(owner_account_id bigint, owner_created boolean, owner_has_password boolean)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
#variable_conflict use_column
declare
  v_account_id bigint;
  v_password_hash text;
  v_created boolean := false;
begin
  perform 1 from public.restaurant where id = p_restaurant_id for share;
  if not found then
    raise exception 'RESTAURANT_NOT_FOUND' using errcode = 'P0001';
  end if;

  insert into public.staff_account (email, display_name)
  values (p_email, p_display_name)
  on conflict (email) do nothing
  returning id, password_hash into v_account_id, v_password_hash;
  if found then
    v_created := true;
  else
    select id, password_hash into v_account_id, v_password_hash from public.staff_account where email = p_email;
  end if;

  insert into public.restaurant_member (restaurant_id, account_id, role)
  values (p_restaurant_id, v_account_id, 'owner')
  on conflict (restaurant_id, account_id) do update set role = 'owner';

  return query select v_account_id, v_created, v_password_hash is not null;
end;
$$;


--
-- Name: FUNCTION add_restaurant_owner(p_restaurant_id integer, p_email text, p_display_name text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.add_restaurant_owner(p_restaurant_id integer, p_email text, p_display_name text) IS 'Makes an e-mail an owner of a restaurant (the account is created without a password when missing).';


--
-- Name: ai_topic_tokens(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.ai_topic_tokens(p_event_id integer) RETURNS TABLE(model text, input_tokens bigint, output_tokens bigint)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select
    attempt.model,
    coalesce(sum(attempt.input_tokens), 0)::bigint,
    coalesce(sum(attempt.output_tokens), 0)::bigint
  from public.ai_topic as attempt
  where attempt.event_id = p_event_id
    and (attempt.input_tokens is not null or attempt.output_tokens is not null)
  group by attempt.model
  order by attempt.model nulls first;
$$;


--
-- Name: FUNCTION ai_topic_tokens(p_event_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.ai_topic_tokens(p_event_id integer) IS 'Billed AI topic tokens of one event per model, for the cost estimate.';


--
-- Name: ai_topic_usage(integer, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.ai_topic_usage(p_event_id integer, p_guest_id bigint DEFAULT NULL::bigint) RETURNS TABLE(event_used integer, event_failed integer, guest_used integer, guest_busy boolean)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  with attempts as (
    select
      guest_id,
      status = 'succeeded' or (status = 'pending' and created_at >= now() - interval '60 seconds') as live,
      status = 'pending' and created_at >= now() - interval '60 seconds' as busy
    from public.ai_topic
    where event_id = p_event_id
  )
  select
    count(*) filter (where live)::integer,
    count(*) filter (where not live)::integer,
    count(*) filter (where live and p_guest_id is not null and guest_id = p_guest_id)::integer,
    coalesce(bool_or(busy) filter (where p_guest_id is not null and guest_id = p_guest_id), false)
  from attempts;
$$;


--
-- Name: FUNCTION ai_topic_usage(p_event_id integer, p_guest_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.ai_topic_usage(p_event_id integer, p_guest_id bigint) IS 'Counts of AI topic attempts for one event (and one guest): live (succeeded + fresh pending), failed, busy.';


--
-- Name: apply_venue_layout(integer, jsonb, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.apply_venue_layout(p_event_id integer, p_layout jsonb, p_max_tables integer) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_item jsonb;
  v_outline jsonb;
  v_pitch double precision;
begin
  perform pg_advisory_xact_lock(3003, p_event_id);

  for v_item in select * from jsonb_array_elements(coalesce(p_layout -> 'tables', '[]'::jsonb)) loop
    update public.venue_table
      set pos_x = (v_item ->> 'x')::double precision,
          pos_y = (v_item ->> 'y')::double precision,
          rotation = (v_item ->> 'rotation')::smallint
      where id = (v_item ->> 'id')::bigint and event_id = p_event_id;
    if not found then
      raise exception 'TABLE_NOT_FOUND' using errcode = 'P0001';
    end if;
  end loop;

  for v_item in select * from jsonb_array_elements(coalesce(p_layout -> 'rooms', '[]'::jsonb)) loop
    v_outline := v_item -> 'outline';
    if v_outline is null or jsonb_typeof(v_outline) = 'null' then
      update public.venue_room
        set outline_x = null, outline_y = null, outline_w = null, outline_h = null
        where id = (v_item ->> 'id')::bigint and event_id = p_event_id;
    else
      update public.venue_room
        set outline_x = (v_outline ->> 'x')::double precision,
            outline_y = (v_outline ->> 'y')::double precision,
            outline_w = (v_outline ->> 'width')::double precision,
            outline_h = (v_outline ->> 'height')::double precision
        where id = (v_item ->> 'id')::bigint and event_id = p_event_id;
    end if;
    if not found then
      raise exception 'ROOM_NOT_FOUND' using errcode = 'P0001';
    end if;
  end loop;

  for v_item in select * from jsonb_array_elements(coalesce(p_layout -> 'newTables', '[]'::jsonb)) loop
    if not exists (
      select 1 from public.venue_room where id = (v_item ->> 'roomId')::bigint and event_id = p_event_id
    ) then
      raise exception 'ROOM_NOT_FOUND' using errcode = 'P0001';
    end if;
    begin
      insert into public.venue_table (event_id, room_id, name, seat_count, shape, pos_x, pos_y, rotation)
      values (
        p_event_id,
        (v_item ->> 'roomId')::bigint,
        v_item ->> 'name',
        (v_item ->> 'seatCount')::smallint,
        v_item ->> 'shape',
        (v_item ->> 'x')::double precision,
        (v_item ->> 'y')::double precision,
        (v_item ->> 'rotation')::smallint
      );
    exception when unique_violation then
      raise exception 'DUPLICATE_NAME' using errcode = 'P0001';
    end;
  end loop;

  if (select count(*) from public.venue_table where event_id = p_event_id) > p_max_tables then
    raise exception 'TOO_MANY_TABLES' using errcode = 'P0001';
  end if;

  if jsonb_typeof(p_layout -> 'chairPitch') = 'number' then
    v_pitch := (p_layout ->> 'chairPitch')::double precision;
    update public.venue_plan set chair_pitch = v_pitch where event_id = p_event_id;
    if not found then
      raise exception 'NO_PLAN' using errcode = 'P0001';
    end if;
  end if;
end;
$$;


--
-- Name: FUNCTION apply_venue_layout(p_event_id integer, p_layout jsonb, p_max_tables integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.apply_venue_layout(p_event_id integer, p_layout jsonb, p_max_tables integer) IS 'Applies an accepted drawing proposal to one event atomically: moves/rotates tables, sets outlines and pitch, adds tables.';


--
-- Name: apply_venue_template(integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.apply_venue_template(p_event_id integer, p_template_id integer) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_restaurant integer;
  v_before integer;
  v_after integer;
  v_rooms_added integer := 0;
  v_rooms_removed integer := 0;
  v_tables_added integer := 0;
  v_tables_removed integer := 0;
  v_tables_kept integer := 0;
  v_room record;
  v_table record;
  v_room_id bigint;
begin
  select e.restaurant_id into v_restaurant from public.event e where e.id = p_event_id and not e.is_template;
  if v_restaurant is null then
    raise exception 'EVENT_NOT_FOUND';
  end if;
  perform 1 from public.event e where e.id = p_template_id and e.restaurant_id = v_restaurant and e.is_template;
  if not found then
    raise exception 'TEMPLATE_NOT_FOUND';
  end if;
  -- The event first, then the template (nothing takes them the other way round).
  perform pg_advisory_xact_lock(3003, p_event_id);
  perform pg_advisory_xact_lock(3003, p_template_id);

  select count(*) into v_before from public.seat_assignment where event_id = p_event_id;

  for v_room in select r.* from public.venue_room r where r.event_id = p_template_id order by r.id loop
    update public.venue_room
    set name = v_room.name,
        outline_x = v_room.outline_x,
        outline_y = v_room.outline_y,
        outline_w = v_room.outline_w,
        outline_h = v_room.outline_h
    where event_id = p_event_id and lower(name) = lower(v_room.name);
    if not found then
      insert into public.venue_room (event_id, name, outline_x, outline_y, outline_w, outline_h)
      values (p_event_id, v_room.name, v_room.outline_x, v_room.outline_y, v_room.outline_w, v_room.outline_h);
      v_rooms_added := v_rooms_added + 1;
    end if;
  end loop;

  delete from public.venue_table t
  where t.event_id = p_event_id
    and not exists (
      select 1 from public.venue_table s where s.event_id = p_template_id and lower(s.name) = lower(t.name)
    );
  get diagnostics v_tables_removed = row_count;

  for v_table in
    select t.*, r.name as room_name
    from public.venue_table t join public.venue_room r on r.id = t.room_id
    where t.event_id = p_template_id
    order by t.id
  loop
    select r.id into v_room_id from public.venue_room r
    where r.event_id = p_event_id and lower(r.name) = lower(v_table.room_name);
    update public.venue_table
    set room_id = v_room_id,
        name = v_table.name,
        seat_count = v_table.seat_count,
        shape = v_table.shape,
        pos_x = v_table.pos_x,
        pos_y = v_table.pos_y,
        rotation = v_table.rotation
    where event_id = p_event_id and lower(name) = lower(v_table.name);
    if found then
      v_tables_kept := v_tables_kept + 1;
    else
      insert into public.venue_table (event_id, room_id, name, seat_count, shape, pos_x, pos_y, rotation)
      values (
        p_event_id, v_room_id, v_table.name, v_table.seat_count, v_table.shape, v_table.pos_x, v_table.pos_y,
        v_table.rotation
      );
      v_tables_added := v_tables_added + 1;
    end if;
  end loop;

  delete from public.venue_room r
  where r.event_id = p_event_id
    and not exists (
      select 1 from public.venue_room s where s.event_id = p_template_id and lower(s.name) = lower(r.name)
    );
  get diagnostics v_rooms_removed = row_count;

  delete from public.venue_plan where event_id = p_event_id;
  insert into public.venue_plan (event_id, mime_type, byte_size, image_base64, chair_pitch)
  select p_event_id, p.mime_type, p.byte_size, p.image_base64, p.chair_pitch
  from public.venue_plan p where p.event_id = p_template_id;

  select count(*) into v_after from public.seat_assignment where event_id = p_event_id;

  return jsonb_build_object(
    'seatsBefore', v_before,
    'seatsAfter', v_after,
    'roomsAdded', v_rooms_added,
    'roomsRemoved', v_rooms_removed,
    'tablesAdded', v_tables_added,
    'tablesRemoved', v_tables_removed,
    'tablesKept', v_tables_kept
  );
end;
$$;


--
-- Name: FUNCTION apply_venue_template(p_event_id integer, p_template_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.apply_venue_template(p_event_id integer, p_template_id integer) IS 'venue-templates: „Zaktualizuj z szablonu” — replaces an event''s venue with its restaurant''s template (match by name).';


--
-- Name: begin_login_attempt(text, integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.begin_login_attempt(p_key_hash text, p_limit integer, p_window_seconds integer) RETURNS TABLE(allowed boolean, retry_after_seconds integer)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_window interval := make_interval(secs => p_window_seconds);
  v_count integer;
  v_oldest timestamptz;
begin
  perform pg_advisory_xact_lock(3010, hashtext(p_key_hash));

  delete from public.login_attempt where created_at < now() - interval '1 day';

  select count(*), min(created_at) into v_count, v_oldest
  from public.login_attempt
  where key_hash = p_key_hash and created_at > now() - v_window;

  if v_count >= p_limit then
    return query select false, greatest(1, ceil(extract(epoch from (v_oldest + v_window - now())))::integer);
    return;
  end if;

  insert into public.login_attempt (key_hash) values (p_key_hash);
  return query select true, 0;
end;
$$;


--
-- Name: FUNCTION begin_login_attempt(p_key_hash text, p_limit integer, p_window_seconds integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.begin_login_attempt(p_key_hash text, p_limit integer, p_window_seconds integer) IS 'Throttles password attempts per key: records and allows below the limit, else refuses with retry-after seconds.';


--
-- Name: begin_support_access(bigint, integer, text, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.begin_support_access(p_session_id bigint, p_restaurant_id integer, p_reason text, p_minutes integer) RETURNS TABLE(grant_id bigint, started_at timestamp with time zone, expires_at timestamp with time zone)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_account_id bigint;
  v_email text;
  v_name text;
  v_grant_id bigint;
  v_started_at timestamptz;
  v_expires_at timestamptz;
begin
  if p_minutes is null or p_minutes < 1 or p_minutes > 240 then
    raise exception 'INVALID_DURATION' using errcode = 'P0001';
  end if;
  -- The login session, locked so two entries of one login cannot collide on the unique pair below.
  select s.account_id, a.email, a.display_name
    into v_account_id, v_email, v_name
  from public.staff_session s
  join public.staff_account a on a.id = s.account_id
  where s.id = p_session_id and s.expires_at > now() and a.is_platform_admin
  for update of s;
  if v_account_id is null then
    raise exception 'NOT_ADMIN' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.restaurant where id = p_restaurant_id) then
    raise exception 'RESTAURANT_NOT_FOUND' using errcode = 'P0001';
  end if;

  delete from public.support_grant g
  where g.session_id = p_session_id and (g.restaurant_id = p_restaurant_id or g.expires_at <= now());

  v_started_at := now();
  v_expires_at := v_started_at + make_interval(mins => p_minutes);
  insert into public.support_grant (session_id, account_id, restaurant_id, reason, started_at, expires_at)
  values (p_session_id, v_account_id, p_restaurant_id, p_reason, v_started_at, v_expires_at)
  returning id into v_grant_id;

  insert into public.support_log (restaurant_id, grant_id, account_id, admin_email, admin_name, kind, reason, expires_at)
  values (p_restaurant_id, v_grant_id, v_account_id, v_email, v_name, 'enter', p_reason, v_expires_at);

  return query select v_grant_id, v_started_at, v_expires_at;
end;
$$;


--
-- Name: FUNCTION begin_support_access(p_session_id bigint, p_restaurant_id integer, p_reason text, p_minutes integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.begin_support_access(p_session_id bigint, p_restaurant_id integer, p_reason text, p_minutes integer) IS 'A platform administrator''s login session enters support mode in a restaurant (replaces its earlier grant there) and logs it.';


--
-- Name: change_staff_password(bigint, bigint, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.change_staff_password(p_account_id bigint, p_keep_session_id bigint, p_password_hash text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  update public.staff_account
  set password_hash = p_password_hash, password_changed_at = now()
  where id = p_account_id;
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND' using errcode = 'P0001';
  end if;
  delete from public.staff_session where account_id = p_account_id and id <> p_keep_session_id;
end;
$$;


--
-- Name: FUNCTION change_staff_password(p_account_id bigint, p_keep_session_id bigint, p_password_hash text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.change_staff_password(p_account_id bigint, p_keep_session_id bigint, p_password_hash text) IS 'Sets a new password hash and ends every session of the account except the one that changed it.';


--
-- Name: check_seat_in_range(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.check_seat_in_range() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_seat_count smallint;
begin
  select seat_count into v_seat_count from public.venue_table where id = new.table_id;
  if found and new.seat > v_seat_count then
    raise exception 'SEAT_OUT_OF_RANGE' using errcode = 'P0001';
  end if;
  return new;
end;
$$;


--
-- Name: claim_retention_sweep(timestamp with time zone, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.claim_retention_sweep(p_now timestamp with time zone, p_interval_seconds integer) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  update public.retention_sweep
    set last_run_at = p_now
    where id = 1
      and (last_run_at is null or last_run_at <= p_now - make_interval(secs => p_interval_seconds));
  return found;
end;
$$;


--
-- Name: FUNCTION claim_retention_sweep(p_now timestamp with time zone, p_interval_seconds integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.claim_retention_sweep(p_now timestamp with time zone, p_interval_seconds integer) IS 'privacy-retention: claims the lazy sweep (true) unless another caller did within the interval (false).';


--
-- Name: close_event_rsvp(integer, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.close_event_rsvp(p_event_id integer, p_now timestamp with time zone) RETURNS boolean
    LANGUAGE sql
    SET search_path TO ''
    AS $$
  with closed as (
    update public.event
    set rsvp_deadline = least(p_now, now())
    where id = p_event_id and not is_template
    returning id
  )
  select exists (select 1 from closed);
$$;


--
-- Name: FUNCTION close_event_rsvp(p_event_id integer, p_now timestamp with time zone); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.close_event_rsvp(p_event_id integer, p_now timestamp with time zone) IS 'guest-rsvp-menu: closes the answers now (the earlier of the app''s and the database''s clocks).';


--
-- Name: copy_event_venue(integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.copy_event_venue(p_from integer, p_to integer) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_room record;
  v_new_room bigint;
begin
  insert into public.venue_plan (event_id, mime_type, byte_size, image_base64, chair_pitch)
  select p_to, p.mime_type, p.byte_size, p.image_base64, p.chair_pitch
  from public.venue_plan p where p.event_id = p_from;

  for v_room in select r.* from public.venue_room r where r.event_id = p_from order by r.id loop
    insert into public.venue_room (event_id, name, outline_x, outline_y, outline_w, outline_h)
    values (p_to, v_room.name, v_room.outline_x, v_room.outline_y, v_room.outline_w, v_room.outline_h)
    returning id into v_new_room;
    insert into public.venue_table (event_id, room_id, name, seat_count, shape, pos_x, pos_y, rotation)
    select p_to, v_new_room, t.name, t.seat_count, t.shape, t.pos_x, t.pos_y, t.rotation
    from public.venue_table t where t.event_id = p_from and t.room_id = v_room.id order by t.id;
  end loop;
end;
$$;


--
-- Name: FUNCTION copy_event_venue(p_from integer, p_to integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.copy_event_venue(p_from integer, p_to integer) IS 'venue-templates (internal): copies one event row''s venue (plan, rooms, tables, drawing) into another''s empty venue.';


--
-- Name: create_event_from_template(integer, integer, text, date, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_event_from_template(p_restaurant_id integer, p_template_id integer, p_name text, p_date date, p_expected_guests integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_id integer;
begin
  perform 1 from public.event where id = p_template_id and restaurant_id = p_restaurant_id and is_template;
  if not found then
    raise exception 'TEMPLATE_NOT_FOUND';
  end if;
  perform pg_advisory_xact_lock(3003, p_template_id);
  insert into public.event (restaurant_id, name, event_date, expected_guests)
  values (p_restaurant_id, p_name, p_date, p_expected_guests)
  returning id into v_id;
  perform public.copy_event_venue(p_template_id, v_id);
  return v_id;
end;
$$;


--
-- Name: FUNCTION create_event_from_template(p_restaurant_id integer, p_template_id integer, p_name text, p_date date, p_expected_guests integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.create_event_from_template(p_restaurant_id integer, p_template_id integer, p_name text, p_date date, p_expected_guests integer) IS 'venue-templates: a new event of the restaurant with a copy of the template''s venue.';


--
-- Name: create_guest_group(integer, bigint[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_guest_group(p_event_id integer, p_guest_ids bigint[]) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_ids bigint[];
  v_count integer;
  v_group_id bigint;
begin
  select coalesce(array_agg(distinct guest_id), '{}')
    into v_ids
    from unnest(p_guest_ids) as guest_id
    where guest_id is not null;

  v_count := coalesce(array_length(v_ids, 1), 0);
  if v_count < 2 or v_count > 5 then
    raise exception 'GROUP_SIZE' using errcode = 'P0001';
  end if;

  -- Lock the members so two concurrent creations cannot both take the same guest.
  perform 1 from public.guest where id = any (v_ids) and event_id = p_event_id order by id for update;

  if (select count(*) from public.guest where id = any (v_ids) and event_id = p_event_id) <> v_count then
    raise exception 'GUEST_NOT_FOUND' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.guest where id = any (v_ids) and event_id = p_event_id and group_id is not null) then
    raise exception 'GUEST_ALREADY_GROUPED' using errcode = 'P0001';
  end if;

  insert into public.guest_group (event_id) values (p_event_id) returning id into v_group_id;
  update public.guest set group_id = v_group_id where id = any (v_ids) and event_id = p_event_id;
  return v_group_id;
end;
$$;


--
-- Name: FUNCTION create_guest_group(p_event_id integer, p_guest_ids bigint[]); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.create_guest_group(p_event_id integer, p_guest_ids bigint[]) IS 'Creates an inseparable group of 2–5 existing, ungrouped guests of one event atomically; returns the new group id.';


--
-- Name: create_restaurant_with_owner(text, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_restaurant_with_owner(p_name text, p_email text, p_display_name text DEFAULT NULL::text) RETURNS TABLE(new_restaurant_id integer, owner_account_id bigint, owner_created boolean, owner_has_password boolean)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
#variable_conflict use_column
declare
  v_restaurant_id integer;
begin
  insert into public.restaurant (name) values (p_name) returning id into v_restaurant_id;
  return query
  select v_restaurant_id, o.owner_account_id, o.owner_created, o.owner_has_password
  from public.add_restaurant_owner(v_restaurant_id, p_email, p_display_name) as o;
end;
$$;


--
-- Name: FUNCTION create_restaurant_with_owner(p_name text, p_email text, p_display_name text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.create_restaurant_with_owner(p_name text, p_email text, p_display_name text) IS 'Creates a restaurant and makes the e-mail its owner in one transaction.';


--
-- Name: create_venue_template(integer, text, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_venue_template(p_restaurant_id integer, p_name text, p_source_event_id integer) RETURNS integer
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_id integer;
begin
  perform 1 from public.restaurant where id = p_restaurant_id;
  if not found then
    raise exception 'RESTAURANT_NOT_FOUND';
  end if;
  if p_source_event_id is not null then
    perform 1 from public.event where id = p_source_event_id and restaurant_id = p_restaurant_id;
    if not found then
      raise exception 'SOURCE_NOT_FOUND';
    end if;
    -- Venue writers of the source take the same lock: the copy sees one consistent venue.
    perform pg_advisory_xact_lock(3003, p_source_event_id);
  end if;
  insert into public.event (restaurant_id, name, is_template)
  values (p_restaurant_id, p_name, true)
  returning id into v_id;
  if p_source_event_id is not null then
    perform public.copy_event_venue(p_source_event_id, v_id);
  end if;
  return v_id;
end;
$$;


--
-- Name: FUNCTION create_venue_template(p_restaurant_id integer, p_name text, p_source_event_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.create_venue_template(p_restaurant_id integer, p_name text, p_source_event_id integer) IS 'venue-templates: a new venue template of the restaurant, empty or copied from an event of the same restaurant.';


--
-- Name: delete_guest(integer, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.delete_guest(p_event_id integer, p_guest_id bigint) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  perform pg_advisory_xact_lock(3003, p_event_id);
  delete from public.guest where id = p_guest_id and event_id = p_event_id;
  return found;
end;
$$;


--
-- Name: FUNCTION delete_guest(p_event_id integer, p_guest_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.delete_guest(p_event_id integer, p_guest_id bigint) IS 'review2-fixes: deletes one guest of the event under the seating lock (3003, event) taken before the guest row, so it never deadlocks with reset_event / purge_event_guest_data (guest_erase_published locks snapshot rows); true when a row went.';


--
-- Name: delete_quiz_question(integer, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.delete_quiz_question(p_event_id integer, p_question_id bigint) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_on_tv bigint;
begin
  perform pg_advisory_xact_lock(3013, p_event_id);
  select r.question_id into v_on_tv
  from public.quiz_run r
  where r.event_id = p_event_id
  for update;

  perform 1 from public.quiz_question q where q.event_id = p_event_id and q.id = p_question_id for update;
  if not found then
    raise exception 'QUESTION_NOT_FOUND' using errcode = 'P0001';
  end if;
  if v_on_tv = p_question_id then
    raise exception 'QUESTION_ON_TV' using errcode = 'P0001';
  end if;

  delete from public.quiz_question where event_id = p_event_id and id = p_question_id;
end;
$$;


--
-- Name: FUNCTION delete_quiz_question(p_event_id integer, p_question_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.delete_quiz_question(p_event_id integer, p_question_id bigint) IS 'review-fixes: deletes a quiz question (with its answers) under the quiz lock; never the one on the TV.';


--
-- Name: dissolve_undersized_guest_group(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.dissolve_undersized_guest_group() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if old.group_id is not null and (tg_op = 'DELETE' or new.group_id is distinct from old.group_id) then
    delete from public.guest_group as g
      where g.id = old.group_id
        and (select count(*) from public.guest where group_id = old.group_id) < 2;
  end if;
  return null;
end;
$$;


--
-- Name: end_support_access(bigint, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.end_support_access(p_session_id bigint, p_restaurant_id integer) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_grant public.support_grant%rowtype;
  v_email text;
  v_name text;
begin
  delete from public.support_grant g
  where g.session_id = p_session_id and g.restaurant_id = p_restaurant_id
  returning g.* into v_grant;
  if v_grant.id is null or v_grant.expires_at <= now() then
    return false;
  end if;
  select a.email, a.display_name into v_email, v_name from public.staff_account a where a.id = v_grant.account_id;
  insert into public.support_log (restaurant_id, grant_id, account_id, admin_email, admin_name, kind)
  values (p_restaurant_id, v_grant.id, v_grant.account_id, v_email, v_name, 'exit');
  return true;
end;
$$;


--
-- Name: FUNCTION end_support_access(p_session_id bigint, p_restaurant_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.end_support_access(p_session_id bigint, p_restaurant_id integer) IS 'Ends a login session''s support mode in a restaurant; a live one is logged as exit.';


--
-- Name: event_has_guest_data(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.event_has_guest_data(p_event_id integer) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select exists (select 1 from public.guest where event_id = p_event_id)
    or exists (select 1 from public.guest_group where event_id = p_event_id)
    or exists (select 1 from public.seating_snapshot where event_id = p_event_id)
    or exists (select 1 from public.tv_spotlight where event_id = p_event_id)
    or exists (select 1 from public.event_waiter where event_id = p_event_id)
    or exists (select 1 from public.order_item where event_id = p_event_id and note is not null);
$$;


--
-- Name: FUNCTION event_has_guest_data(p_event_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.event_has_guest_data(p_event_id integer) IS 'privacy-retention: true while the event holds any guest data the purge deletes.';


--
-- Name: expired_guest_data_events(timestamp with time zone, integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.expired_guest_data_events(p_now timestamp with time zone, p_restaurant_id integer, p_limit integer) RETURNS TABLE(event_id integer)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select e.id
    from public.event e
    join public.restaurant r on r.id = e.restaurant_id
    where not e.is_template
      and (p_restaurant_id is null or e.restaurant_id = p_restaurant_id)
      and public.guest_data_expired(e.event_date, r.guest_retention_days, p_now)
      and (e.guest_data_purged_at is null or public.event_has_guest_data(e.id))
    order by e.event_date, e.id
    limit greatest(coalesce(p_limit, 0), 0);
$$;


--
-- Name: FUNCTION expired_guest_data_events(p_now timestamp with time zone, p_restaurant_id integer, p_limit integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.expired_guest_data_events(p_now timestamp with time zone, p_restaurant_id integer, p_limit integer) IS 'privacy-retention: ids of events whose guests'' data is past its term and still (or again) there, oldest first.';


--
-- Name: guest_data_expired(date, integer, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.guest_data_expired(p_event_date date, p_retention_days integer, p_now timestamp with time zone) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select p_event_date + p_retention_days < (p_now at time zone 'Europe/Warsaw')::date;
$$;


--
-- Name: FUNCTION guest_data_expired(p_event_date date, p_retention_days integer, p_now timestamp with time zone); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.guest_data_expired(p_event_date date, p_retention_days integer, p_now timestamp with time zone) IS 'privacy-retention: true once the Warsaw day of p_now is later than event_date + the retention days.';


--
-- Name: guest_erase_published(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.guest_erase_published() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_snapshots bigint[];
begin
  -- The event itself is being deleted (its cascade deletes the guests): its snapshots and spotlight go with it, and a
  -- snapshot row updated twice in this transaction would re-check its foreign key against the deleted event.
  if not exists (select 1 from public.event where id = old.event_id) then
    return old;
  end if;

  with erased as (
    delete from public.seating_snapshot_seat
    where guest_id = old.id
    returning snapshot_id
  )
  select coalesce(array_agg(distinct snapshot_id order by snapshot_id), '{}') into v_snapshots from erased;

  if cardinality(v_snapshots) > 0 then
    perform 1 from public.seating_snapshot where id = any (v_snapshots) order by id for update;
    update public.seating_snapshot set erased_seats = erased_seats + 1 where id = any (v_snapshots);
  end if;

  -- A „person” row with the guest's id goes by the foreign key's cascade; one without (old code) by the name.
  delete from public.tv_spotlight
  where event_id = old.event_id
    and kind = 'person'
    and guest_id is null
    and lower(text) = lower(old.display_name);

  return old;
end;
$$;


--
-- Name: FUNCTION guest_erase_published(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.guest_erase_published() IS 'guest-erasure: before a guest is deleted, removes their seats from every published snapshot (bumping erased_seats) and a TV „person” row showing them by name.';


--
-- Name: guest_order_lines(bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.guest_order_lines(p_guest_id bigint) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', item.id,
        'name', item.name,
        'note', item.note,
        'quantity', item.quantity,
        'own', item.guest_id is not distinct from p_guest_id,
        'pieces', coalesce(
          (
            select jsonb_agg(
              jsonb_build_object('piece', piece.piece, 'markedBy', piece.marked_by, 'guestId', piece.guest_id)
              order by piece.piece
            )
              from public.order_piece piece
              where piece.order_item_id = item.id
          ),
          '[]'::jsonb
        )
      )
      order by (item.guest_id is not distinct from p_guest_id) desc, item.id
    ),
    '[]'::jsonb
  )
    from public.order_item item
    -- The scalar sub-select has no outer reference, so it is an InitPlan: the table is looked up ONCE per call, not
    -- per order line (the function cannot be inlined: it sets search_path). „= null” is false: no table, no lines.
    where item.guest_id = p_guest_id
      or item.table_id = (select public.guest_published_table_id(p_guest_id));
$$;


--
-- Name: FUNCTION guest_order_lines(p_guest_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.guest_order_lines(p_guest_id bigint) IS 'A guest''s own order lines and their table''s lines (latest snapshot) with the marked pieces, as JSON; no prices.';


--
-- Name: guest_published_table_id(bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.guest_published_table_id(p_guest_id bigint) RETURNS bigint
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select snapshot_table.table_id
    from public.seating_snapshot_seat seat
    join public.seating_snapshot_table snapshot_table on snapshot_table.id = seat.snapshot_table_id
    where seat.guest_id = p_guest_id
      and seat.snapshot_id = (
        select max(snapshot.id)
          from public.seating_snapshot snapshot
          join public.guest guest on guest.event_id = snapshot.event_id
          where guest.id = p_guest_id
      );
$$;


--
-- Name: FUNCTION guest_published_table_id(p_guest_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.guest_published_table_id(p_guest_id bigint) IS 'The venue_table id the guest sits at in the latest published snapshot, or null (unseated, unpublished).';


--
-- Name: guest_rsvp_absence_by_organizer(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.guest_rsvp_absence_by_organizer() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  update public.guest_rsvp
  set answered_by = 'organizer', answered_at = now()
  where guest_id = new.id;
  return null;
end;
$$;


--
-- Name: guest_rsvp_state(integer, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.guest_rsvp_state(p_event_id integer, p_guest_id bigint) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'deadline', e.rsvp_deadline,
    'open', now() < e.rsvp_deadline,
    'absent', g.is_absent,
    'answered', r.guest_id is not null,
    'answeredBy', r.answered_by,
    'dish', m.name,
    'options', coalesce((
      select jsonb_agg(jsonb_build_object('name', item.name, 'course', item.course))
      from public.event_rsvp_option o
      join public.menu_item item on item.id = o.menu_item_id and item.restaurant_id = o.restaurant_id
      where o.event_id = e.id
        and (
          e.menu_mode = 'full'
          or (
            e.menu_mode = 'reduced'
            and exists (
              select 1 from public.event_menu_item emi
              where emi.event_id = e.id and emi.menu_item_id = o.menu_item_id
            )
          )
        )
    ), '[]'::jsonb)
  )
  from public.event e
  join public.guest g on g.id = p_guest_id and g.event_id = e.id
  left join public.guest_rsvp r on r.guest_id = g.id
  left join public.menu_item m on m.id = r.menu_item_id
  where e.id = p_event_id and not e.is_template and e.rsvp_deadline is not null;
$$;


--
-- Name: FUNCTION guest_rsvp_state(p_event_id integer, p_guest_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.guest_rsvp_state(p_event_id integer, p_guest_id bigint) IS 'guest-rsvp-menu: the guest''s own RSVP (deadline, open, absent, answered, author, dish, offered options) or null.';


--
-- Name: issue_member_link(integer, bigint, bigint, text, timestamp with time zone, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.issue_member_link(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint, p_token_hash text, p_invite_expires_at timestamp with time zone, p_reset_expires_at timestamp with time zone) RETURNS TABLE(link_kind text, link_expires_at timestamp with time zone)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_actor_role text;
  v_has_password boolean;
  v_kind text;
  v_expires_at timestamptz;
begin
  v_actor_role := public.team_lock_actor(p_restaurant_id, p_actor_id);
  perform public.team_target_role(p_restaurant_id, v_actor_role, p_account_id);
  if not public.team_account_exclusive(p_restaurant_id, p_account_id) then
    raise exception 'ELSEWHERE' using errcode = 'P0001';
  end if;
  select password_hash is not null into v_has_password from public.staff_account where id = p_account_id;
  v_kind := case when v_has_password then 'reset' else 'invite' end;
  v_expires_at := case when v_has_password then p_reset_expires_at else p_invite_expires_at end;
  perform public.issue_staff_token(p_account_id, v_kind, p_token_hash, v_expires_at, p_actor_id);
  return query select v_kind, v_expires_at;
end;
$$;


--
-- Name: FUNCTION issue_member_link(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint, p_token_hash text, p_invite_expires_at timestamp with time zone, p_reset_expires_at timestamp with time zone); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.issue_member_link(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint, p_token_hash text, p_invite_expires_at timestamp with time zone, p_reset_expires_at timestamp with time zone) IS 'A fresh one-time link (invite without a password, else reset) for a member within the actor''s scope.';


--
-- Name: issue_owner_link(integer, bigint, bigint, text, timestamp with time zone, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.issue_owner_link(p_restaurant_id integer, p_admin_id bigint, p_account_id bigint, p_token_hash text, p_invite_expires_at timestamp with time zone, p_reset_expires_at timestamp with time zone) RETURNS TABLE(link_kind text, link_expires_at timestamp with time zone)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_admin_email text;
  v_admin_name text;
  v_target_email text;
  v_has_password boolean;
  v_kind text;
  v_expires_at timestamptz;
begin
  select a.email, a.display_name into v_admin_email, v_admin_name
  from public.staff_account a
  where a.id = p_admin_id and a.is_platform_admin;
  if v_admin_email is null then
    raise exception 'NOT_ADMIN' using errcode = 'P0001';
  end if;

  -- review2-fixes: a platform administrator's account is never a target (its link is the operator's).
  select a.email, a.password_hash is not null into v_target_email, v_has_password
  from public.restaurant_member m
  join public.staff_account a on a.id = m.account_id
  where m.restaurant_id = p_restaurant_id
    and m.account_id = p_account_id
    and m.role = 'owner'
    and not a.is_platform_admin;
  if v_target_email is null then
    raise exception 'OWNER_NOT_FOUND' using errcode = 'P0001';
  end if;

  v_kind := case when v_has_password then 'reset' else 'invite' end;
  v_expires_at := case when v_has_password then p_reset_expires_at else p_invite_expires_at end;
  perform public.issue_staff_token(p_account_id, v_kind, p_token_hash, v_expires_at, p_admin_id);

  insert into public.support_log (
    restaurant_id, grant_id, account_id, admin_email, admin_name, kind, expires_at, link_kind, target_email
  )
  select m.restaurant_id, null, p_admin_id, v_admin_email, v_admin_name, 'link', v_expires_at, v_kind, v_target_email
  from public.restaurant_member m
  where m.account_id = p_account_id
  order by m.restaurant_id;

  return query select v_kind, v_expires_at;
end;
$$;


--
-- Name: FUNCTION issue_owner_link(p_restaurant_id integer, p_admin_id bigint, p_account_id bigint, p_token_hash text, p_invite_expires_at timestamp with time zone, p_reset_expires_at timestamp with time zone); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.issue_owner_link(p_restaurant_id integer, p_admin_id bigint, p_account_id bigint, p_token_hash text, p_invite_expires_at timestamp with time zone, p_reset_expires_at timestamp with time zone) IS 'review-fixes: the platform administrator''s one-time link (invite or reset) for a restaurant''s owner — „Nowy link” and the invitation of „Nowa restauracja” / „Dodaj właściciela” — logged as ''link'' in the support log of every restaurant of the account; never for a platform administrator''s account (review2-fixes).';


--
-- Name: issue_staff_token(bigint, text, text, timestamp with time zone, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.issue_staff_token(p_account_id bigint, p_kind text, p_token_hash text, p_expires_at timestamp with time zone, p_created_by bigint DEFAULT NULL::bigint) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_id bigint;
begin
  perform 1 from public.staff_account where id = p_account_id for update;
  if not found then
    raise exception 'ACCOUNT_NOT_FOUND' using errcode = 'P0001';
  end if;

  delete from public.staff_token where account_id = p_account_id and used_at is null;
  insert into public.staff_token (account_id, kind, token_hash, expires_at, created_by)
  values (p_account_id, p_kind, p_token_hash, p_expires_at, p_created_by)
  returning id into v_id;
  return v_id;
end;
$$;


--
-- Name: FUNCTION issue_staff_token(p_account_id bigint, p_kind text, p_token_hash text, p_expires_at timestamp with time zone, p_created_by bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.issue_staff_token(p_account_id bigint, p_kind text, p_token_hash text, p_expires_at timestamp with time zone, p_created_by bigint) IS 'Stores a new one-time link (invite or reset) for an account, replacing its unused links; returns the link id.';


--
-- Name: order_item_fit_pieces(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.order_item_fit_pieces() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  delete from public.order_piece where order_item_id = new.id and piece > new.quantity;
  new.delivered := (select count(*) from public.order_piece where order_item_id = new.id) >= new.quantity;
  return new;
end;
$$;


--
-- Name: platform_restaurant_list(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.platform_restaurant_list() RETURNS TABLE(id integer, name text, created_at timestamp with time zone, disabled_at timestamp with time zone, event_count integer, member_count integer, owners jsonb)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select
    r.id,
    r.name,
    r.created_at,
    r.disabled_at,
    (select count(*)::integer from public.event e where e.restaurant_id = r.id and not e.is_template),
    (select count(*)::integer from public.restaurant_member m where m.restaurant_id = r.id),
    coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'accountId', a.id,
            'email', a.email,
            'displayName', a.display_name,
            'hasPassword', a.password_hash is not null
          )
          order by a.email
        )
        from public.restaurant_member m
        join public.staff_account a on a.id = m.account_id
        where m.restaurant_id = r.id and m.role = 'owner'
      ),
      '[]'::jsonb
    )
  from public.restaurant r
  order by r.id;
$$;


--
-- Name: FUNCTION platform_restaurant_list(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.platform_restaurant_list() IS 'Every restaurant with its event and team counts and its owners (no hashes, no event data).';


--
-- Name: publish_seating(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.publish_seating(p_event_id integer) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_snapshot_id bigint;
  v_pitch double precision;
begin
  perform pg_advisory_xact_lock(3003, p_event_id);

  select chair_pitch into v_pitch from public.venue_plan where event_id = p_event_id;

  insert into public.seating_snapshot (event_id, chair_pitch)
    values (p_event_id, coalesce(v_pitch, 0.035))
    returning id into v_snapshot_id;

  insert into public.seating_snapshot_room (snapshot_id, room_name, outline_x, outline_y, outline_w, outline_h)
  select v_snapshot_id, r.name, r.outline_x, r.outline_y, r.outline_w, r.outline_h
    from public.venue_room as r
    where r.event_id = p_event_id and r.outline_x is not null;

  with copied_tables as (
    insert into public.seating_snapshot_table
      (snapshot_id, table_id, room_name, name, seat_count, shape, pos_x, pos_y, rotation)
    select v_snapshot_id, t.id, r.name, t.name, t.seat_count, t.shape, t.pos_x, t.pos_y, t.rotation
      from public.venue_table as t
      join public.venue_room as r on r.id = t.room_id
      where t.event_id = p_event_id
    returning id, table_id
  )
  insert into public.seating_snapshot_seat (snapshot_id, snapshot_table_id, seat, guest_id, guest_name)
  select v_snapshot_id, c.id, a.seat, a.guest_id, g.display_name
    from public.seat_assignment as a
    join copied_tables as c on c.table_id = a.table_id
    join public.guest as g on g.id = a.guest_id
    where a.event_id = p_event_id and not g.is_absent;

  return v_snapshot_id;
end;
$$;


--
-- Name: FUNCTION publish_seating(p_event_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.publish_seating(p_event_id integer) IS 'Freezes one event''s working arrangement (present guests only), tables and outlines into a new snapshot; returns its id.';


--
-- Name: purge_event_guest_data(integer, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.purge_event_guest_data(p_event_id integer, p_now timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_event record;
  v_guests integer := 0;
  v_groups integer := 0;
  v_snapshots integer := 0;
  v_spotlight integer := 0;
  v_waiters integer := 0;
  v_notes integer := 0;
  v_purged_at timestamptz;
begin
  select e.id, e.event_date, e.guest_data_purged_at, r.guest_retention_days
    into v_event
    from public.event e
    join public.restaurant r on r.id = e.restaurant_id
    where e.id = p_event_id and not e.is_template;
  if not found then
    return jsonb_build_object('status', 'not-found', 'purgedAt', null);
  end if;
  if not public.guest_data_expired(v_event.event_date, v_event.guest_retention_days, p_now) then
    return jsonb_build_object('status', 'kept', 'purgedAt', v_event.guest_data_purged_at);
  end if;
  if v_event.guest_data_purged_at is not null and not public.event_has_guest_data(p_event_id) then
    return jsonb_build_object('status', 'clean', 'purgedAt', v_event.guest_data_purged_at);
  end if;

  -- The locks of reset_event, in its order: seating and venue, AI reservations, the quiz (its answers and standings
  -- go with the guests), then the event row.
  perform pg_advisory_xact_lock(3003, p_event_id);
  perform pg_advisory_xact_lock(3008, p_event_id);
  perform pg_advisory_xact_lock(3013, p_event_id);
  -- Re-read under the row lock: a date or term changed meanwhile decides again.
  select e.id, e.event_date, e.guest_data_purged_at, r.guest_retention_days
    into v_event
    from public.event e
    join public.restaurant r on r.id = e.restaurant_id
    where e.id = p_event_id and not e.is_template
    for update of e;
  if not found then
    return jsonb_build_object('status', 'not-found', 'purgedAt', null);
  end if;
  if not public.guest_data_expired(v_event.event_date, v_event.guest_retention_days, p_now) then
    return jsonb_build_object('status', 'kept', 'purgedAt', v_event.guest_data_purged_at);
  end if;

  delete from public.tv_spotlight where event_id = p_event_id;
  get diagnostics v_spotlight = row_count;
  delete from public.seat_assignment where event_id = p_event_id;
  -- Snapshot tables, rooms and seats (with the published names) go with their snapshot (on delete cascade).
  delete from public.seating_snapshot where event_id = p_event_id;
  get diagnostics v_snapshots = row_count;
  update public.order_item set note = null where event_id = p_event_id and note is not null;
  get diagnostics v_notes = row_count;
  delete from public.event_waiter where event_id = p_event_id;
  get diagnostics v_waiters = row_count;
  delete from public.guest_group where event_id = p_event_id;
  get diagnostics v_groups = row_count;
  -- Cascades: guess, seat_assignment, guest_rsvp, quiz_answer, quiz_score; set null: ai_topic, order_item,
  -- order_piece guest ids.
  delete from public.guest where event_id = p_event_id;
  get diagnostics v_guests = row_count;

  update public.event
    set guest_data_purged_at = coalesce(guest_data_purged_at, p_now),
        guest_access_enabled = false
    where id = p_event_id
    returning guest_data_purged_at into v_purged_at;

  return jsonb_build_object(
    'status', 'purged',
    'purgedAt', v_purged_at,
    'guests', v_guests,
    'groups', v_groups,
    'snapshots', v_snapshots,
    'spotlight', v_spotlight,
    'waiters', v_waiters,
    'notes', v_notes
  );
end;
$$;


--
-- Name: FUNCTION purge_event_guest_data(p_event_id integer, p_now timestamp with time zone); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.purge_event_guest_data(p_event_id integer, p_now timestamp with time zone) IS 'privacy-retention: deletes the guests'' data of one event past its term (never a template); idempotent.';


--
-- Name: quiz_board(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.quiz_board(p_event_id integer) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'run', (
      select jsonb_build_object('phase', r.phase, 'questionId', r.question_id)
      from public.quiz_run r
      where r.event_id = e.id
    ),
    'questions', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'id', q.id,
          'text', q.text,
          'options', to_jsonb(q.options),
          'correct', q.correct_option,
          'askedAt', q.asked_at,
          'closedAt', q.closed_at,
          'counts', (
            select jsonb_agg(
              (
                select count(*) from public.quiz_answer a
                where a.question_id = q.id and a.event_id = q.event_id and a.choice = slot.n
              )
              order by slot.n
            )
            from generate_series(0, cardinality(q.options) - 1) as slot (n)
          )
        )
        order by q.id
      )
      from public.quiz_question q
      where q.event_id = e.id
    ), '[]'::jsonb),
    'standings', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'guestId', standing.guest_id,
          'name', g.display_name,
          'points', standing.points,
          'answered', standing.answered
        )
      )
      from (
        select a.guest_id,
          count(*) filter (where a.choice = q.correct_option) as points,
          count(*) as answered
        from public.quiz_answer a
        join public.quiz_question q on q.id = a.question_id and q.event_id = a.event_id
        where a.event_id = e.id and q.closed_at is not null
        group by a.guest_id
      ) as standing
      join public.guest g on g.id = standing.guest_id and g.event_id = e.id
    ), '[]'::jsonb),
    'guestCount', (select count(*) from public.guest where event_id = e.id)
  )
  from public.event e
  where e.id = p_event_id and not e.is_template;
$$;


--
-- Name: FUNCTION quiz_board(p_event_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.quiz_board(p_event_id integer) IS 'pub-quiz: the client''s quiz board (run, questions with per-option counts, live standings, guest count).';


--
-- Name: quiz_guest_state(integer, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.quiz_guest_state(p_event_id integer, p_guest_id bigint) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'phase', r.phase,
    'total', (select count(*) from public.quiz_question q where q.event_id = r.event_id),
    'closed', (
      select count(*) from public.quiz_question q where q.event_id = r.event_id and q.closed_at is not null
    ),
    'question', case
      when r.phase in ('question', 'reveal') and shown.id is not null then jsonb_build_object(
        'id', shown.id,
        'number', (
          select count(*) from public.quiz_question q where q.event_id = r.event_id and q.id <= shown.id
        ),
        'text', shown.text,
        'options', to_jsonb(shown.options),
        'correct', case when r.phase = 'reveal' then shown.correct_option end
      )
    end,
    'answer', case
      when r.phase in ('question', 'reveal') and shown.id is not null then (
        select a.choice from public.quiz_answer a where a.question_id = shown.id and a.guest_id = g.id
      )
    end,
    'points', (
      select count(*)
      from public.quiz_answer a
      join public.quiz_question q on q.id = a.question_id and q.event_id = a.event_id
      where a.guest_id = g.id and a.event_id = r.event_id and q.closed_at is not null
        and a.choice = q.correct_option
    ),
    'result', case
      when r.phase = 'results' then (
        select jsonb_build_object(
          'place', s.place,
          'players', (select count(*) from public.quiz_score other where other.event_id = r.event_id)
        )
        from public.quiz_score s
        where s.event_id = r.event_id and s.guest_id = g.id
      )
    end
  )
  from public.quiz_run r
  join public.guest g on g.id = p_guest_id and g.event_id = r.event_id
  left join public.quiz_question shown on shown.event_id = r.event_id and shown.id = r.question_id
  where r.event_id = p_event_id;
$$;


--
-- Name: FUNCTION quiz_guest_state(p_event_id integer, p_guest_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.quiz_guest_state(p_event_id integer, p_guest_id bigint) IS 'pub-quiz: the guest''s own quiz (phase, the shown question, own answer, own points, own place) or null.';


--
-- Name: quiz_options_valid(text[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.quiz_options_valid(p_options text[]) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select p_options is not null
    and array_ndims(p_options) = 1
    and cardinality(p_options) between 2 and 4
    and not exists (
      select 1 from unnest(p_options) as option_text (value)
      where option_text.value is null or char_length(option_text.value) not between 1 and 80
    )
    and (select count(distinct lower(option_text.value)) from unnest(p_options) as option_text (value))
      = cardinality(p_options);
$$;


--
-- Name: FUNCTION quiz_options_valid(p_options text[]); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.quiz_options_valid(p_options text[]) IS 'pub-quiz: 2–4 options, each 1–80 characters, distinct in any letter case (the CHECK of quiz_question.options).';


--
-- Name: quiz_question_bump_run(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.quiz_question_bump_run() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  update public.quiz_run
    set revision = nextval('public.quiz_run_revision_seq')
    where event_id = case when tg_op = 'DELETE' then old.event_id else new.event_id end;
  return null;
end;
$$;


--
-- Name: FUNCTION quiz_question_bump_run(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.quiz_question_bump_run() IS 'review-fixes: a question added or deleted while the event''s quiz runs gives the run a new revision (the TV token).';


--
-- Name: quiz_run_action(integer, text, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.quiz_run_action(p_event_id integer, p_action text, p_question_id bigint) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_phase text;
  v_question bigint;
  v_exists boolean;
  v_asked timestamptz;
begin
  if p_action is null or p_action not in ('start', 'ask', 'close', 'results', 'end') then
    raise exception 'INVALID_ACTION' using errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(3013, p_event_id);
  perform 1 from public.event where id = p_event_id and not is_template;
  if not found then
    raise exception 'EVENT_NOT_FOUND' using errcode = 'P0001';
  end if;

  select r.phase, r.question_id into v_phase, v_question
  from public.quiz_run r
  where r.event_id = p_event_id
  for update;

  if p_action = 'end' then
    if v_phase = 'question' and v_question is not null then
      update public.quiz_question set closed_at = now()
      where event_id = p_event_id and id = v_question and closed_at is null;
    end if;
    delete from public.quiz_run where event_id = p_event_id;
    return;
  end if;

  if p_action = 'close' then
    if v_phase is distinct from 'question' or v_question is null then
      raise exception 'NO_OPEN_QUESTION' using errcode = 'P0001';
    end if;
    update public.quiz_question set closed_at = now()
    where event_id = p_event_id and id = v_question and closed_at is null;
    update public.quiz_run
    set phase = 'reveal', revision = nextval('public.quiz_run_revision_seq'), updated_at = now()
    where event_id = p_event_id;
    return;
  end if;

  -- A question deleted while on the TV leaves phase 'question' without a question (FK set null): not open.
  if v_phase = 'question' and v_question is not null then
    raise exception 'QUESTION_OPEN' using errcode = 'P0001';
  end if;

  if p_action = 'ask' then
    select true, q.asked_at into v_exists, v_asked
    from public.quiz_question q
    where q.event_id = p_event_id and q.id = p_question_id
    for update;
    if v_exists is null then
      raise exception 'QUESTION_NOT_FOUND' using errcode = 'P0001';
    end if;
    if v_asked is not null then
      raise exception 'QUESTION_ASKED' using errcode = 'P0001';
    end if;
    update public.quiz_question set asked_at = now() where event_id = p_event_id and id = p_question_id;
    insert into public.quiz_run (event_id, phase, question_id, revision, updated_at)
    values (p_event_id, 'question', p_question_id, nextval('public.quiz_run_revision_seq'), now())
    on conflict (event_id) do update
      set phase = excluded.phase,
          question_id = excluded.question_id,
          revision = excluded.revision,
          updated_at = excluded.updated_at;
    return;
  end if;

  if p_action = 'results' then
    -- Players: guests with at least one answer to a closed question; 1 point per correct one; competition places.
    delete from public.quiz_score where event_id = p_event_id;
    insert into public.quiz_score (event_id, guest_id, points, place)
    select p_event_id, standing.guest_id, standing.points,
      (rank() over (order by standing.points desc))::integer
    from (
      select a.guest_id, (count(*) filter (where a.choice = q.correct_option))::integer as points
      from public.quiz_answer a
      join public.quiz_question q on q.id = a.question_id and q.event_id = a.event_id
      where a.event_id = p_event_id and q.closed_at is not null
      group by a.guest_id
    ) as standing;
  end if;

  insert into public.quiz_run (event_id, phase, question_id, revision, updated_at)
  values (
    p_event_id,
    case when p_action = 'results' then 'results' else 'intro' end,
    null,
    nextval('public.quiz_run_revision_seq'),
    now()
  )
  on conflict (event_id) do update
    set phase = excluded.phase,
        question_id = null,
        revision = excluded.revision,
        updated_at = excluded.updated_at;
end;
$$;


--
-- Name: FUNCTION quiz_run_action(p_event_id integer, p_action text, p_question_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.quiz_run_action(p_event_id integer, p_action text, p_question_id bigint) IS 'pub-quiz: start / ask / close / results / end of an event''s quiz, under the per-event quiz lock.';


--
-- Name: quiz_tv_state(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.quiz_tv_state(p_event_id integer) RETURNS jsonb
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select jsonb_build_object(
    'version', public.quiz_tv_version(r.event_id),
    'phase', r.phase,
    'total', (select count(*) from public.quiz_question q where q.event_id = r.event_id),
    'closed', (
      select count(*) from public.quiz_question q where q.event_id = r.event_id and q.closed_at is not null
    ),
    'question', case
      when r.phase in ('question', 'reveal') and shown.id is not null then jsonb_build_object(
        'number', (
          select count(*) from public.quiz_question q where q.event_id = r.event_id and q.id <= shown.id
        ),
        'text', shown.text,
        'options', to_jsonb(shown.options),
        'answered', (
          select count(*) from public.quiz_answer a where a.question_id = shown.id and a.event_id = r.event_id
        ),
        'correct', case when r.phase = 'reveal' then shown.correct_option end,
        'counts', case when r.phase = 'reveal' then (
          select jsonb_agg(
            (
              select count(*) from public.quiz_answer a
              where a.question_id = shown.id and a.event_id = r.event_id and a.choice = slot.n
            )
            order by slot.n
          )
          from generate_series(0, cardinality(shown.options) - 1) as slot (n)
        ) end
      )
    end,
    'results', case
      when r.phase = 'results' then jsonb_build_object(
        'players', (select count(*) from public.quiz_score s where s.event_id = r.event_id),
        -- Every player on places 1–3 (TV_RESULTS_PLACES); the app orders names and cuts the list.
        'top', coalesce((
          select jsonb_agg(jsonb_build_object('place', s.place, 'name', g.display_name, 'points', s.points))
          from public.quiz_score s
          join public.guest g on g.id = s.guest_id and g.event_id = s.event_id
          where s.event_id = r.event_id and s.place <= 3
        ), '[]'::jsonb)
      )
    end
  )
  from public.quiz_run r
  left join public.quiz_question shown on shown.event_id = r.event_id and shown.id = r.question_id
  where r.event_id = p_event_id;
$$;


--
-- Name: FUNCTION quiz_tv_state(p_event_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.quiz_tv_state(p_event_id integer) IS 'pub-quiz: what the TV shows of the event''s quiz (no ids; names only at the results) or null without a run.';


--
-- Name: quiz_tv_version(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.quiz_tv_version(p_event_id integer) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select r.revision::text || '-' || (
    select count(*) from public.quiz_answer a where a.event_id = r.event_id
  )::text
  from public.quiz_run r
  where r.event_id = p_event_id;
$$;


--
-- Name: FUNCTION quiz_tv_version(p_event_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.quiz_tv_version(p_event_id integer) IS 'pub-quiz: the TV token part of the event''s quiz (<revision>-<answer count>) or null without a run.';


--
-- Name: record_support_access(bigint, integer, integer, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.record_support_access(p_session_id bigint, p_restaurant_id integer, p_event_id integer, p_method text, p_path text) RETURNS TABLE(restaurant_id integer, restaurant_name text, restaurant_disabled boolean, event_id integer, event_name text, grant_id bigint, reason text, started_at timestamp with time zone, expires_at timestamp with time zone)
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_restaurant_id integer;
  v_event_name text;
  v_grant public.support_grant%rowtype;
  v_email text;
  v_name text;
  v_restaurant_name text;
  v_disabled boolean;
begin
  if (p_restaurant_id is null) = (p_event_id is null) then
    return;
  end if;
  if p_event_id is not null then
    -- venue-templates: a template is never an event (the template guard opens it through its restaurant).
    select e.restaurant_id, e.name into v_restaurant_id, v_event_name
    from public.event e where e.id = p_event_id and not e.is_template;
    if v_restaurant_id is null then
      return;
    end if;
  else
    v_restaurant_id := p_restaurant_id;
  end if;

  select g.* into v_grant
  from public.support_grant g
  join public.staff_session s on s.id = g.session_id
  join public.staff_account a on a.id = g.account_id
  where g.session_id = p_session_id
    and g.restaurant_id = v_restaurant_id
    and g.expires_at > now()
    and s.expires_at > now()
    and a.is_platform_admin;
  if v_grant.id is null then
    return;
  end if;

  select a.email, a.display_name into v_email, v_name from public.staff_account a where a.id = v_grant.account_id;
  select r.name, r.disabled_at is not null into v_restaurant_name, v_disabled
  from public.restaurant r where r.id = v_restaurant_id;

  insert into public.support_log (
    restaurant_id, grant_id, account_id, admin_email, admin_name, kind, method, path, event_id, event_name
  )
  values (
    v_restaurant_id, v_grant.id, v_grant.account_id, v_email, v_name, 'access', p_method, p_path,
    p_event_id, v_event_name
  );

  return query select
    v_restaurant_id, v_restaurant_name, v_disabled, p_event_id, v_event_name,
    v_grant.id, v_grant.reason, v_grant.started_at, v_grant.expires_at;
end;
$$;


--
-- Name: FUNCTION record_support_access(p_session_id bigint, p_restaurant_id integer, p_event_id integer, p_method text, p_path text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.record_support_access(p_session_id bigint, p_restaurant_id integer, p_event_id integer, p_method text, p_path text) IS 'The panel guard''s support check: a live grant of the session for the restaurant (or the event''s) → logs the access and returns it.';


--
-- Name: redeem_staff_token(text, text, text, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.redeem_staff_token(p_token_hash text, p_password_hash text, p_session_hash text, p_session_expires_at timestamp with time zone) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_token public.staff_token%rowtype;
begin
  select * into v_token
  from public.staff_token
  where token_hash = p_token_hash and used_at is null and expires_at > now()
  for update;
  if not found then
    raise exception 'TOKEN_INVALID' using errcode = 'P0001';
  end if;

  update public.staff_token set used_at = now() where id = v_token.id;
  delete from public.staff_token where account_id = v_token.account_id and used_at is null;
  update public.staff_account
  set password_hash = p_password_hash, password_changed_at = now()
  where id = v_token.account_id;
  delete from public.staff_session where account_id = v_token.account_id;
  insert into public.staff_session (account_id, token_hash, expires_at)
  values (v_token.account_id, p_session_hash, p_session_expires_at);
  return v_token.account_id;
end;
$$;


--
-- Name: FUNCTION redeem_staff_token(p_token_hash text, p_password_hash text, p_session_hash text, p_session_expires_at timestamp with time zone); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.redeem_staff_token(p_token_hash text, p_password_hash text, p_session_hash text, p_session_expires_at timestamp with time zone) IS 'Uses a one-time link: sets the password, ends earlier sessions, opens a new session; TOKEN_INVALID otherwise.';


--
-- Name: remove_restaurant_member(integer, bigint, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.remove_restaurant_member(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_actor_role text;
  v_target_role text;
begin
  v_actor_role := public.team_lock_actor(p_restaurant_id, p_actor_id);
  v_target_role := public.team_target_role(p_restaurant_id, v_actor_role, p_account_id);
  if v_target_role = 'owner' and (
    select count(*) from public.restaurant_member where restaurant_id = p_restaurant_id and role = 'owner'
  ) <= 1 then
    raise exception 'LAST_OWNER' using errcode = 'P0001';
  end if;
  delete from public.restaurant_member where restaurant_id = p_restaurant_id and account_id = p_account_id;
  -- Nothing left to open: a pending invitation or a just-issued reset link of the person stops working too.
  if not exists (select 1 from public.restaurant_member where account_id = p_account_id)
    and not exists (select 1 from public.staff_account where id = p_account_id and is_platform_admin) then
    delete from public.staff_token where account_id = p_account_id and used_at is null;
  end if;
end;
$$;


--
-- Name: FUNCTION remove_restaurant_member(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.remove_restaurant_member(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint) IS 'Removes a member within the actor''s scope (never the last owner); sessions stay, the membership goes.';


--
-- Name: replace_seating(integer, jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.replace_seating(p_event_id integer, p_seats jsonb) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  perform pg_advisory_xact_lock(3003, p_event_id);

  -- Lock the tables involved (stable order) so a concurrent seat-count change waits instead of racing the range
  -- check.
  perform 1 from public.venue_table
    where event_id = p_event_id
      and id in (
        select x.table_id from jsonb_to_recordset(p_seats) as x (guest_id bigint, table_id bigint, seat integer)
      )
    order by id
    for share;

  delete from public.seat_assignment where event_id = p_event_id and not is_pinned;

  insert into public.seat_assignment (event_id, guest_id, table_id, seat)
  select p_event_id, x.guest_id, x.table_id, x.seat
    from jsonb_to_recordset(p_seats) as x (guest_id bigint, table_id bigint, seat integer);
end;
$$;


--
-- Name: FUNCTION replace_seating(p_event_id integer, p_seats jsonb); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.replace_seating(p_event_id integer, p_seats jsonb) IS 'Replaces every non-pinned working seat of one event with the given rows [{guest_id, table_id, seat}] atomically.';


--
-- Name: reserve_ai_topic(integer, bigint, text, integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.reserve_ai_topic(p_event_id integer, p_guest_id bigint, p_category text, p_guest_limit integer, p_event_limit integer) RETURNS bigint
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_used integer;
  v_id bigint;
begin
  perform pg_advisory_xact_lock(3008, p_event_id);

  perform 1 from public.event where id = p_event_id;
  if not found then
    raise exception 'EVENT_NOT_FOUND' using errcode = 'P0001';
  end if;

  if p_guest_id is not null then
    perform 1 from public.guest where id = p_guest_id and event_id = p_event_id;
    if not found then
      raise exception 'GUEST_NOT_FOUND' using errcode = 'P0001';
    end if;
  end if;

  -- Dead attempts never count.
  update public.ai_topic
    set status = 'failed', finished_at = now()
    where event_id = p_event_id
      and status = 'pending'
      and created_at < now() - interval '60 seconds';

  if p_guest_id is not null then
    perform 1 from public.ai_topic where event_id = p_event_id and guest_id = p_guest_id and status = 'pending';
    if found then
      raise exception 'GUEST_BUSY' using errcode = 'P0001';
    end if;

    select count(*) into v_used
      from public.ai_topic
      where event_id = p_event_id and guest_id = p_guest_id and status in ('pending', 'succeeded');
    if v_used >= p_guest_limit then
      raise exception 'GUEST_LIMIT' using errcode = 'P0001';
    end if;
  end if;

  select count(*) into v_used
    from public.ai_topic
    where event_id = p_event_id and status in ('pending', 'succeeded');
  if v_used >= p_event_limit then
    raise exception 'EVENT_LIMIT' using errcode = 'P0001';
  end if;

  insert into public.ai_topic (event_id, requester, guest_id, category)
  values (
    p_event_id,
    case when p_guest_id is null then 'organizer' else 'guest' end,
    p_guest_id,
    p_category
  )
  returning id into v_id;
  return v_id;
end;
$$;


--
-- Name: FUNCTION reserve_ai_topic(p_event_id integer, p_guest_id bigint, p_category text, p_guest_limit integer, p_event_limit integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.reserve_ai_topic(p_event_id integer, p_guest_id bigint, p_category text, p_guest_limit integer, p_event_limit integer) IS 'Admits one AI topic attempt against the per-guest and per-event limits (atomic); returns the pending row id.';


--
-- Name: reset_counts(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.reset_counts(p_event_id integer) RETURNS jsonb
    LANGUAGE plpgsql STABLE
    SET search_path TO ''
    AS $$
declare
  v_event public.event%rowtype;
  v_ai_used integer;
begin
  select * into v_event from public.event where id = p_event_id;
  if not found then
    raise exception 'EVENT_NOT_FOUND' using errcode = 'P0001';
  end if;

  select event_used into v_ai_used from public.ai_topic_usage(p_event_id);

  return jsonb_build_object(
    'guesses', (select count(*) from public.guess where event_id = p_event_id),
    'correctAmountSet', v_event.correct_amount_grosze is not null,
    'intakeOpen', v_event.guess_intake_open,
    'aiAttempts', (select count(*) from public.ai_topic where event_id = p_event_id),
    'aiUsed', coalesce(v_ai_used, 0),
    'seats', (select count(*) from public.seat_assignment where event_id = p_event_id),
    'pinned', (select count(*) from public.seat_assignment where event_id = p_event_id and is_pinned),
    'snapshots', (select count(*) from public.seating_snapshot where event_id = p_event_id),
    'guests', (select count(*) from public.guest where event_id = p_event_id),
    'groups', (select count(*) from public.guest_group where event_id = p_event_id),
    'plan', exists (select 1 from public.venue_plan where event_id = p_event_id),
    'rooms', (select count(*) from public.venue_room where event_id = p_event_id),
    'tables', (select count(*) from public.venue_table where event_id = p_event_id),
    'orders', (select count(*) from public.order_item where event_id = p_event_id)
      + (select count(*) from public.drink_item where event_id = p_event_id),
    'questions', (select count(*) from public.question where event_id = p_event_id),
    'guestAccessEnabled', v_event.guest_access_enabled,
    'quizAnswers', (select count(*) from public.quiz_answer where event_id = p_event_id),
    'quizAsked', (select count(*) from public.quiz_question where event_id = p_event_id and asked_at is not null),
    'rsvpAnswers', (select count(*) from public.guest_rsvp where event_id = p_event_id),
    'rsvpOptions', (select count(*) from public.event_rsvp_option where event_id = p_event_id),
    'rsvpDeadlineSet', v_event.rsvp_deadline is not null
  );
end;
$$;


--
-- Name: FUNCTION reset_counts(p_event_id integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.reset_counts(p_event_id integer) IS 'Counts of what each reset part would remove (also the RSVP answers, options and whether a deadline is set).';


--
-- Name: reset_event(integer, text[], jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.reset_event(p_event_id integer, p_parts text[], p_starter_questions jsonb) RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  c_order constant text[] :=
    array['guesses', 'aiUsage', 'seating', 'guests', 'venue', 'orders', 'questions', 'guestLinks', 'quiz', 'rsvp'];
  v_parts text[];
  v_before jsonb;
  v_questions_added integer := 0;
  v_keys_replaced integer := 0;
begin
  if p_parts is null or coalesce(cardinality(p_parts), 0) = 0 then
    raise exception 'NO_PARTS' using errcode = 'P0001';
  end if;
  if exists (select 1 from unnest(p_parts) as part where part is null or part <> all (c_order)) then
    raise exception 'UNKNOWN_PART' using errcode = 'P0001';
  end if;

  -- Implications: no guests means no guesses, AI attempts, seats, quiz answers or RSVP answers (the part `rsvp` also
  -- clears the dish options and the deadline); no tables means no seats. Orders stand alone: without their guest or
  -- table they stay, unassigned.
  v_parts := p_parts;
  if 'guests' = any (v_parts) then
    v_parts := v_parts || array['guesses', 'aiUsage', 'seating', 'quiz', 'rsvp'];
  end if;
  if 'venue' = any (v_parts) then
    v_parts := v_parts || array['seating'];
  end if;
  select array_agg(part order by ord) into v_parts
    from unnest(c_order) with ordinality as o (part, ord)
    where part = any (v_parts);

  if 'questions' = any (v_parts) and (
    p_starter_questions is null
    or jsonb_typeof(p_starter_questions) <> 'array'
    or jsonb_array_length(p_starter_questions) = 0
  ) then
    raise exception 'NO_STARTER_QUESTIONS' using errcode = 'P0001';
  end if;

  perform pg_advisory_xact_lock(3003, p_event_id);
  perform pg_advisory_xact_lock(3008, p_event_id);
  perform pg_advisory_xact_lock(3013, p_event_id);
  perform 1 from public.event where id = p_event_id for update;
  if not found then
    raise exception 'EVENT_NOT_FOUND' using errcode = 'P0001';
  end if;

  v_before := public.reset_counts(p_event_id);

  -- Dependents first: guesses, AI attempts, seats, quiz answers and order lines before the guests and tables they
  -- point at.
  if 'guesses' = any (v_parts) then
    update public.event
      set correct_amount_grosze = null, guess_intake_open = true
      where id = p_event_id;
    delete from public.guess where event_id = p_event_id;
  end if;

  if 'aiUsage' = any (v_parts) then
    delete from public.ai_topic where event_id = p_event_id;
  end if;

  if 'seating' = any (v_parts) then
    delete from public.seat_assignment where event_id = p_event_id;
    -- Snapshot tables and seats go with their snapshot (on delete cascade).
    delete from public.seating_snapshot where event_id = p_event_id;
  end if;

  if 'quiz' = any (v_parts) then
    delete from public.quiz_run where event_id = p_event_id;
    delete from public.quiz_score where event_id = p_event_id;
    delete from public.quiz_answer where event_id = p_event_id;
    update public.quiz_question
      set asked_at = null, closed_at = null
      where event_id = p_event_id and (asked_at is not null or closed_at is not null);
  end if;

  -- RSVP: the answers, the client's dish options and the deadline (RSVP off). Attendance is guest.is_absent, the guest
  -- list's own state (the draw and the publish honour it), so it stays as it is: a guest who answered „no” stays
  -- absent (and now counts as marked by the organizer). The event row is already locked, so no guest's save
  -- (save_guest_rsvp takes it `for share`) lands half before and half after.
  if 'rsvp' = any (v_parts) then
    delete from public.guest_rsvp where event_id = p_event_id;
    delete from public.event_rsvp_option where event_id = p_event_id;
    update public.event set rsvp_deadline = null where id = p_event_id and rsvp_deadline is not null;
  end if;

  if 'orders' = any (v_parts) then
    delete from public.order_item where event_id = p_event_id;
    delete from public.drink_item where event_id = p_event_id;
  end if;

  if 'guests' = any (v_parts) then
    delete from public.guest_group where event_id = p_event_id;
    delete from public.guest where event_id = p_event_id;
  end if;

  if 'venue' = any (v_parts) then
    delete from public.venue_plan where event_id = p_event_id;
    delete from public.venue_table where event_id = p_event_id;
    delete from public.venue_room where event_id = p_event_id;
  end if;

  if 'questions' = any (v_parts) then
    delete from public.question where event_id = p_event_id;
    insert into public.question (event_id, category, text)
    select p_event_id, x.category, x.text
      from rows from (jsonb_to_recordset(p_starter_questions) as (category text, text text))
        with ordinality as x (category, text, ord)
      order by x.ord
    on conflict (event_id, text_key) do nothing;
    get diagnostics v_questions_added = row_count;
  end if;

  if 'guestLinks' = any (v_parts) then
    -- The same expression as the column default (S-05): 18 random bytes in base64url.
    update public.guest
      set access_key = translate(encode(extensions.gen_random_bytes(18), 'base64'), '+/', '-_')
      where event_id = p_event_id;
    get diagnostics v_keys_replaced = row_count;
    update public.event set guest_access_enabled = false where id = p_event_id;
  end if;

  return jsonb_build_object(
    'parts', to_jsonb(v_parts),
    'before', v_before,
    'questionsAdded', v_questions_added,
    'guestKeysReplaced', v_keys_replaced
  );
end;
$$;


--
-- Name: FUNCTION reset_event(p_event_id integer, p_parts text[], p_starter_questions jsonb); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.reset_event(p_event_id integer, p_parts text[], p_starter_questions jsonb) IS 'Resets the chosen parts of one event in one transaction (implied parts added; parts up to quiz and rsvp).';


--
-- Name: retention_change_preview(integer, integer, timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.retention_change_preview(p_restaurant_id integer, p_days integer, p_now timestamp with time zone) RETURNS TABLE(events integer, latest_event_date date)
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select count(*)::integer, max(e.event_date)
    from public.event e
    join public.restaurant r on r.id = e.restaurant_id
    where e.restaurant_id = p_restaurant_id
      and not e.is_template
      and public.guest_data_expired(e.event_date, p_days, p_now)
      and not public.guest_data_expired(e.event_date, r.guest_retention_days, p_now)
      and public.event_has_guest_data(e.id);
$$;


--
-- Name: FUNCTION retention_change_preview(p_restaurant_id integer, p_days integer, p_now timestamp with time zone); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.retention_change_preview(p_restaurant_id integer, p_days integer, p_now timestamp with time zone) IS 'retention-preview: how many events of the restaurant (no templates) with guest data a term of p_days would purge at once that the current term keeps, and the latest such event''s date.';


--
-- Name: save_guest_guess(integer, bigint, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.save_guest_guess(p_event_id integer, p_guest_id bigint, p_amount_grosze integer) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if not exists (select 1 from public.guest where id = p_guest_id and event_id = p_event_id) then
    raise exception 'GUEST_NOT_FOUND' using errcode = 'P0001';
  end if;

  -- Holds the event row against a concurrent close until this transaction ends.
  perform 1 from public.event where id = p_event_id and guess_intake_open for share;
  if not found then
    raise exception 'INTAKE_CLOSED' using errcode = 'P0001';
  end if;

  insert into public.guess (guest_id, event_id, amount_grosze, entered_by, updated_at)
  values (p_guest_id, p_event_id, p_amount_grosze, 'guest', now())
  on conflict (guest_id) do update
    set amount_grosze = excluded.amount_grosze,
        entered_by = 'guest',
        updated_at = now();
end;
$$;


--
-- Name: FUNCTION save_guest_guess(p_event_id integer, p_guest_id bigint, p_amount_grosze integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.save_guest_guess(p_event_id integer, p_guest_id bigint, p_amount_grosze integer) IS 'Saves or replaces a guest''s own guess while their event''s intake is open (atomic against a concurrent close).';


--
-- Name: save_guest_guess_with_place(integer, bigint, integer, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.save_guest_guess_with_place(p_event_id integer, p_guest_id bigint, p_amount_grosze integer, p_predicted_place integer) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if not exists (select 1 from public.guest where id = p_guest_id and event_id = p_event_id) then
    raise exception 'GUEST_NOT_FOUND' using errcode = 'P0001';
  end if;

  perform 1 from public.event where id = p_event_id and guess_intake_open for share;
  if not found then
    raise exception 'INTAKE_CLOSED' using errcode = 'P0001';
  end if;

  insert into public.guess (guest_id, event_id, amount_grosze, predicted_place, entered_by, updated_at)
  values (p_guest_id, p_event_id, p_amount_grosze, p_predicted_place, 'guest', now())
  on conflict (guest_id) do update
    set amount_grosze = excluded.amount_grosze,
        predicted_place = excluded.predicted_place,
        entered_by = 'guest',
        updated_at = now();
end;
$$;


--
-- Name: FUNCTION save_guest_guess_with_place(p_event_id integer, p_guest_id bigint, p_amount_grosze integer, p_predicted_place integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.save_guest_guess_with_place(p_event_id integer, p_guest_id bigint, p_amount_grosze integer, p_predicted_place integer) IS 'Saves or replaces a guest''s own guess and place prediction while intake is open (atomic against a close).';


--
-- Name: save_guest_rsvp(integer, bigint, boolean, text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.save_guest_rsvp(p_event_id integer, p_guest_id bigint, p_attending boolean, p_dish text, p_by text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_restaurant integer;
  v_deadline timestamptz;
  v_mode text;
  v_item integer;
begin
  if p_by is null or p_by not in ('guest', 'organizer') or (p_by = 'guest' and p_attending is null)
    or (p_dish is not null and p_attending is distinct from true) then
    raise exception 'INVALID_ANSWER' using errcode = 'P0001';
  end if;

  select e.restaurant_id, e.rsvp_deadline, e.menu_mode into v_restaurant, v_deadline, v_mode
  from public.event e
  where e.id = p_event_id and not e.is_template
  for share;
  if v_restaurant is null then
    raise exception 'EVENT_NOT_FOUND' using errcode = 'P0001';
  end if;

  if not exists (select 1 from public.guest where id = p_guest_id and event_id = p_event_id) then
    raise exception 'GUEST_NOT_FOUND' using errcode = 'P0001';
  end if;

  if p_by = 'guest' and (v_deadline is null or now() >= v_deadline) then
    raise exception 'RSVP_CLOSED' using errcode = 'P0001';
  end if;

  if p_dish is not null then
    select item.id into v_item
    from public.event_rsvp_option o
    join public.menu_item item on item.id = o.menu_item_id and item.restaurant_id = o.restaurant_id
    where o.event_id = p_event_id
      and lower(item.name) = lower(btrim(p_dish))
      and (
        v_mode = 'full'
        or (
          v_mode = 'reduced'
          and exists (
            select 1 from public.event_menu_item emi
            where emi.event_id = p_event_id and emi.menu_item_id = o.menu_item_id
          )
        )
      );
    if v_item is null then
      raise exception 'DISH_NOT_OFFERED' using errcode = 'P0001';
    end if;
  end if;

  update public.guest
  set is_absent = coalesce(not p_attending, false)
  where id = p_guest_id and event_id = p_event_id;

  if p_attending is null then
    delete from public.guest_rsvp where guest_id = p_guest_id;
  else
    insert into public.guest_rsvp (guest_id, event_id, restaurant_id, menu_item_id, answered_by, answered_at)
    values (p_guest_id, p_event_id, v_restaurant, v_item, p_by, now())
    on conflict (guest_id) do update
      set menu_item_id = excluded.menu_item_id,
          answered_by = excluded.answered_by,
          answered_at = excluded.answered_at;
  end if;
end;
$$;


--
-- Name: FUNCTION save_guest_rsvp(p_event_id integer, p_guest_id bigint, p_attending boolean, p_dish text, p_by text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.save_guest_rsvp(p_event_id integer, p_guest_id bigint, p_attending boolean, p_dish text, p_by text) IS 'guest-rsvp-menu: saves a guest''s answer (attendance = guest.is_absent, the dish among the offered options).';


--
-- Name: save_quiz_answer(integer, bigint, bigint, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.save_quiz_answer(p_event_id integer, p_guest_id bigint, p_question_id bigint, p_choice integer) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_phase text;
  v_question bigint;
  v_options integer;
begin
  select r.phase, r.question_id into v_phase, v_question
  from public.quiz_run r
  where r.event_id = p_event_id
  for share;
  if v_phase is distinct from 'question' or v_question is null or v_question is distinct from p_question_id then
    raise exception 'QUIZ_CLOSED' using errcode = 'P0001';
  end if;

  if not exists (select 1 from public.guest where id = p_guest_id and event_id = p_event_id) then
    raise exception 'GUEST_NOT_FOUND' using errcode = 'P0001';
  end if;

  select cardinality(q.options) into v_options
  from public.quiz_question q
  where q.event_id = p_event_id and q.id = p_question_id;
  if p_choice is null or v_options is null or p_choice < 0 or p_choice >= v_options then
    raise exception 'OPTION_OUT_OF_RANGE' using errcode = 'P0001';
  end if;

  insert into public.quiz_answer (question_id, guest_id, event_id, choice, answered_at)
  values (p_question_id, p_guest_id, p_event_id, p_choice, now())
  on conflict (question_id, guest_id) do update
    set choice = excluded.choice, answered_at = excluded.answered_at;
end;
$$;


--
-- Name: FUNCTION save_quiz_answer(p_event_id integer, p_guest_id bigint, p_question_id bigint, p_choice integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.save_quiz_answer(p_event_id integer, p_guest_id bigint, p_question_id bigint, p_choice integer) IS 'pub-quiz: saves a guest''s answer to the event''s open question (QUIZ_CLOSED for every other question id).';


--
-- Name: seat_guest(integer, bigint, bigint, integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.seat_guest(p_event_id integer, p_guest_id bigint, p_table_id bigint, p_seat integer) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_seat_count smallint;
  v_mine public.seat_assignment%rowtype;
  v_other public.seat_assignment%rowtype;
  v_has_mine boolean;
  v_has_other boolean;
begin
  perform pg_advisory_xact_lock(3003, p_event_id);

  if not exists (select 1 from public.guest where id = p_guest_id and event_id = p_event_id) then
    raise exception 'GUEST_NOT_FOUND' using errcode = 'P0001';
  end if;

  select seat_count into v_seat_count from public.venue_table where id = p_table_id and event_id = p_event_id;
  if not found then
    raise exception 'TABLE_NOT_FOUND' using errcode = 'P0001';
  end if;
  if p_seat is null or p_seat < 1 or p_seat > v_seat_count then
    raise exception 'SEAT_OUT_OF_RANGE' using errcode = 'P0001';
  end if;

  select * into v_mine from public.seat_assignment where guest_id = p_guest_id and event_id = p_event_id;
  v_has_mine := found;
  if v_has_mine and v_mine.table_id = p_table_id and v_mine.seat = p_seat then
    return;
  end if;
  if v_has_mine and v_mine.is_pinned then
    raise exception 'GUEST_PINNED' using errcode = 'P0001';
  end if;

  select * into v_other
    from public.seat_assignment
    where table_id = p_table_id and seat = p_seat and event_id = p_event_id;
  v_has_other := found;
  if v_has_other and v_other.is_pinned then
    raise exception 'SEAT_PINNED' using errcode = 'P0001';
  end if;

  -- Lock the tables involved (stable order) so a concurrent seat-count change waits instead of deadlocking.
  perform 1 from public.venue_table
    where event_id = p_event_id and (id = p_table_id or (v_has_mine and id = v_mine.table_id))
    order by id
    for share;

  delete from public.seat_assignment where event_id = p_event_id and guest_id in (p_guest_id, v_other.guest_id);
  insert into public.seat_assignment (event_id, guest_id, table_id, seat)
    values (p_event_id, p_guest_id, p_table_id, p_seat);
  if v_has_other and v_has_mine then
    insert into public.seat_assignment (event_id, guest_id, table_id, seat)
      values (p_event_id, v_other.guest_id, v_mine.table_id, v_mine.seat);
  end if;
end;
$$;


--
-- Name: FUNCTION seat_guest(p_event_id integer, p_guest_id bigint, p_table_id bigint, p_seat integer); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.seat_guest(p_event_id integer, p_guest_id bigint, p_table_id bigint, p_seat integer) IS 'Seats a guest on (table, seat) inside one event: move, swap or replace atomically; refuses to move pinned guests.';


--
-- Name: set_event_menu(integer, text, integer[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_event_menu(p_event_id integer, p_mode text, p_item_ids integer[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_restaurant integer;
  v_ids integer[] := coalesce(p_item_ids, '{}');
begin
  if p_mode is null or p_mode not in ('off', 'full', 'reduced') then
    raise exception 'INVALID_MODE';
  end if;
  select e.restaurant_id into v_restaurant
  from public.event e
  where e.id = p_event_id and not e.is_template
  for update;
  if v_restaurant is null then
    raise exception 'EVENT_NOT_FOUND';
  end if;
  if p_mode = 'reduced' and exists (
    select 1
    from unnest(v_ids) as wanted(id)
    where not exists (
      select 1 from public.menu_item m where m.id = wanted.id and m.restaurant_id = v_restaurant
    )
  ) then
    raise exception 'ITEM_NOT_FOUND';
  end if;
  update public.event set menu_mode = p_mode where id = p_event_id;
  delete from public.event_menu_item where event_id = p_event_id;
  if p_mode = 'reduced' then
    insert into public.event_menu_item (event_id, restaurant_id, menu_item_id)
    select distinct p_event_id, v_restaurant, wanted.id from unnest(v_ids) as wanted(id);
  end if;
end;
$$;


--
-- Name: set_event_module_unlock(bigint, integer, text, boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_event_module_unlock(p_session_id bigint, p_event_id integer, p_module text, p_unlocked boolean) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_restaurant_id integer;
  v_event_name text;
  v_unlocked text[];
  v_grant public.support_grant%rowtype;
  v_email text;
  v_name text;
begin
  if p_module is null or p_unlocked is null
    or not (p_module = any (array['questions', 'aiTopics', 'guessing', 'seatingDraw', 'tvSpotlight', 'pubQuiz'])) then
    return 'not-found';
  end if;

  select e.restaurant_id, e.name, e.modules_unlocked into v_restaurant_id, v_event_name, v_unlocked
  from public.event e
  where e.id = p_event_id and not e.is_template
  for update;
  if v_restaurant_id is null then
    return 'not-found';
  end if;

  select g.* into v_grant
  from public.support_grant g
  join public.staff_session s on s.id = g.session_id
  join public.staff_account a on a.id = g.account_id
  where g.session_id = p_session_id
    and g.restaurant_id = v_restaurant_id
    and g.expires_at > now()
    and s.expires_at > now()
    and a.is_platform_admin;
  if v_grant.id is null then
    return 'not-found';
  end if;

  if (p_module = any (v_unlocked)) = p_unlocked then
    return 'unchanged';
  end if;

  update public.event
  set modules_unlocked = case
    when p_unlocked then array_append(v_unlocked, p_module)
    else array_remove(v_unlocked, p_module)
  end
  where id = p_event_id;

  select a.email, a.display_name into v_email, v_name from public.staff_account a where a.id = v_grant.account_id;
  insert into public.support_log (
    restaurant_id, grant_id, account_id, admin_email, admin_name, kind, event_id, event_name, module
  )
  values (
    v_restaurant_id, v_grant.id, v_grant.account_id, v_email, v_name,
    case when p_unlocked then 'unlock' else 'lock' end,
    p_event_id, v_event_name, p_module
  );
  return 'changed';
end;
$$;


--
-- Name: FUNCTION set_event_module_unlock(p_session_id bigint, p_event_id integer, p_module text, p_unlocked boolean); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.set_event_module_unlock(p_session_id bigint, p_event_id integer, p_module text, p_unlocked boolean) IS 'event-modules: the platform administrator unlocks (or locks again) a paid module of one event, only inside a live support visit of the session to its restaurant; logs unlock/lock for the owner.';


--
-- Name: set_event_rsvp_options(integer, integer[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_event_rsvp_options(p_event_id integer, p_item_ids integer[]) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_restaurant integer;
  v_ids integer[] := coalesce(p_item_ids, '{}');
begin
  select e.restaurant_id into v_restaurant
  from public.event e
  where e.id = p_event_id and not e.is_template
  for update;
  if v_restaurant is null then
    raise exception 'EVENT_NOT_FOUND' using errcode = 'P0001';
  end if;
  if exists (
    select 1
    from unnest(v_ids) as wanted(id)
    where not exists (
      select 1 from public.menu_item m where m.id = wanted.id and m.restaurant_id = v_restaurant
    )
  ) then
    raise exception 'ITEM_NOT_FOUND' using errcode = 'P0001';
  end if;
  delete from public.event_rsvp_option where event_id = p_event_id;
  insert into public.event_rsvp_option (event_id, restaurant_id, menu_item_id)
  select distinct p_event_id, v_restaurant, wanted.id from unnest(v_ids) as wanted(id);
end;
$$;


--
-- Name: FUNCTION set_event_rsvp_options(p_event_id integer, p_item_ids integer[]); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.set_event_rsvp_options(p_event_id integer, p_item_ids integer[]) IS 'guest-rsvp-menu: replaces the dishes guests pick from (items of the event''s restaurant).';


--
-- Name: set_order_pieces(integer, bigint, integer[], boolean, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_order_pieces(p_event_id integer, p_item_id bigint, p_pieces integer[], p_delivered boolean, p_guest_id bigint) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_item record;
  v_pieces integer[];
begin
  select id, event_id, quantity, guest_id, table_id into v_item
    from public.order_item
    where id = p_item_id and event_id = p_event_id
    for update;
  if not found then
    raise exception 'ITEM_NOT_FOUND' using errcode = 'P0001';
  end if;

  if p_guest_id is not null and not (
    v_item.guest_id is not distinct from p_guest_id
    or (v_item.table_id is not null and v_item.table_id is not distinct from public.guest_published_table_id(p_guest_id))
  ) then
    raise exception 'ITEM_NOT_FOUND' using errcode = 'P0001';
  end if;

  -- null = every piece of the line („Wydane” for the whole line).
  v_pieces := coalesce(p_pieces, array(select generate_series(1, v_item.quantity)));
  if cardinality(v_pieces) = 0
    or exists (select 1 from unnest(v_pieces) as wanted (n) where n is null or n < 1 or n > v_item.quantity) then
    raise exception 'PIECE_OUT_OF_RANGE' using errcode = 'P0001';
  end if;

  if p_delivered then
    insert into public.order_piece (order_item_id, piece, event_id, marked_by, guest_id)
    select distinct v_item.id, wanted.n, v_item.event_id,
        case when p_guest_id is null then 'organizer' else 'guest' end, p_guest_id
      from unnest(v_pieces) as wanted (n)
    on conflict (order_item_id, piece) do nothing;
  else
    if p_guest_id is not null and exists (
      select 1 from public.order_piece
        where order_item_id = v_item.id and piece = any (v_pieces) and marked_by = 'organizer'
    ) then
      raise exception 'MARKED_BY_ORGANIZER' using errcode = 'P0001';
    end if;
    delete from public.order_piece where order_item_id = v_item.id and piece = any (v_pieces);
  end if;

  update public.order_item
    set delivered = (select count(*) from public.order_piece where order_item_id = v_item.id) >= v_item.quantity,
        updated_at = now()
    where id = v_item.id;
end;
$$;


--
-- Name: FUNCTION set_order_pieces(p_event_id integer, p_item_id bigint, p_pieces integer[], p_delivered boolean, p_guest_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.set_order_pieces(p_event_id integer, p_item_id bigint, p_pieces integer[], p_delivered boolean, p_guest_id bigint) IS 'Marks (or unmarks) pieces of one event''s order line as delivered by the organizer (p_guest_id null) or a guest.';


--
-- Name: set_restaurant_member_role(integer, bigint, bigint, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_restaurant_member_role(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint, p_role text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_actor_role text;
  v_target_role text;
begin
  if p_role not in ('owner', 'manager', 'waiter') then
    raise exception 'INVALID_ROLE' using errcode = 'P0001';
  end if;
  v_actor_role := public.team_lock_actor(p_restaurant_id, p_actor_id);
  v_target_role := public.team_target_role(p_restaurant_id, v_actor_role, p_account_id);
  if not public.team_role_manages(v_actor_role, p_role) then
    raise exception 'NOT_ALLOWED' using errcode = 'P0001';
  end if;
  if v_target_role = p_role then
    return;
  end if;
  if v_target_role = 'owner' and (
    select count(*) from public.restaurant_member where restaurant_id = p_restaurant_id and role = 'owner'
  ) <= 1 then
    raise exception 'LAST_OWNER' using errcode = 'P0001';
  end if;
  update public.restaurant_member set role = p_role
  where restaurant_id = p_restaurant_id and account_id = p_account_id;
end;
$$;


--
-- Name: FUNCTION set_restaurant_member_role(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint, p_role text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.set_restaurant_member_role(p_restaurant_id integer, p_actor_id bigint, p_account_id bigint, p_role text) IS 'Changes a member''s role within the actor''s scope; never demotes the last owner.';


--
-- Name: support_log_append_only(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.support_log_append_only() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from public.restaurant where id = old.restaurant_id) then
    return old;
  end if;
  raise exception 'SUPPORT_LOG_APPEND_ONLY' using errcode = 'P0001';
end;
$$;


--
-- Name: FUNCTION support_log_append_only(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.support_log_append_only() IS 'support_log is append-only: no update, no delete (except the cascade of a deleted restaurant), no truncate.';


--
-- Name: team_account_exclusive(integer, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.team_account_exclusive(p_restaurant_id integer, p_account_id bigint) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO ''
    AS $$
  select not exists (
    select 1 from public.staff_account a where a.id = p_account_id and a.is_platform_admin
  ) and not exists (
    select 1 from public.restaurant_member m where m.account_id = p_account_id and m.restaurant_id <> p_restaurant_id
  );
$$;


--
-- Name: FUNCTION team_account_exclusive(p_restaurant_id integer, p_account_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.team_account_exclusive(p_restaurant_id integer, p_account_id bigint) IS 'True when the account belongs to this restaurant alone and is not a platform administrator.';


--
-- Name: team_drop_team_links(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.team_drop_team_links() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if exists (
    select 1 from public.restaurant_member m
    where m.account_id = new.account_id and m.restaurant_id <> new.restaurant_id
  ) then
    delete from public.staff_token t
    where t.account_id = new.account_id
      and t.used_at is null
      and t.created_by is not null
      and not exists (select 1 from public.staff_account a where a.id = t.created_by and a.is_platform_admin);
  end if;
  return null;
end;
$$;


--
-- Name: FUNCTION team_drop_team_links(); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.team_drop_team_links() IS 'An account joining a second restaurant loses its unused links issued by a restaurant''s team.';


--
-- Name: team_lock_actor(integer, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.team_lock_actor(p_restaurant_id integer, p_actor_id bigint) RETURNS text
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
declare
  v_role text;
begin
  perform 1 from public.restaurant where id = p_restaurant_id for update;
  if not found then
    raise exception 'RESTAURANT_NOT_FOUND' using errcode = 'P0001';
  end if;
  select role into v_role from public.restaurant_member
  where restaurant_id = p_restaurant_id and account_id = p_actor_id;
  if v_role is null then
    raise exception 'NOT_ALLOWED' using errcode = 'P0001';
  end if;
  return v_role;
end;
$$;


--
-- Name: FUNCTION team_lock_actor(p_restaurant_id integer, p_actor_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.team_lock_actor(p_restaurant_id integer, p_actor_id bigint) IS 'Locks the restaurant row for a team change and returns the actor''s role (NOT_ALLOWED when not a member).';


--
-- Name: team_role_invites(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.team_role_invites(p_actor_role text, p_role text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select case p_actor_role
    when 'owner' then p_role in ('manager', 'waiter')
    when 'manager' then p_role = 'waiter'
    else false
  end;
$$;


--
-- Name: FUNCTION team_role_invites(p_actor_role text, p_role text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.team_role_invites(p_actor_role text, p_role text) IS 'Who may invite as what: an owner invites managers and waiters, a manager waiters.';


--
-- Name: team_role_manages(text, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.team_role_manages(p_actor_role text, p_target_role text) RETURNS boolean
    LANGUAGE sql IMMUTABLE
    SET search_path TO ''
    AS $$
  select case p_actor_role
    when 'owner' then p_target_role in ('owner', 'manager', 'waiter')
    when 'manager' then p_target_role = 'waiter'
    else false
  end;
$$;


--
-- Name: FUNCTION team_role_manages(p_actor_role text, p_target_role text); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.team_role_manages(p_actor_role text, p_target_role text) IS 'The team matrix: an owner manages every role, a manager only waiters, a waiter nobody.';


--
-- Name: team_target_role(integer, text, bigint); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.team_target_role(p_restaurant_id integer, p_actor_role text, p_account_id bigint) RETURNS text
    LANGUAGE plpgsql STABLE
    SET search_path TO ''
    AS $$
declare
  v_role text;
begin
  select role into v_role from public.restaurant_member
  where restaurant_id = p_restaurant_id and account_id = p_account_id;
  if v_role is null then
    raise exception 'MEMBER_NOT_FOUND' using errcode = 'P0001';
  end if;
  if not public.team_role_manages(p_actor_role, v_role) then
    raise exception 'NOT_ALLOWED' using errcode = 'P0001';
  end if;
  return v_role;
end;
$$;


--
-- Name: FUNCTION team_target_role(p_restaurant_id integer, p_actor_role text, p_account_id bigint); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.team_target_role(p_restaurant_id integer, p_actor_role text, p_account_id bigint) IS 'The role of a member the actor may act on; MEMBER_NOT_FOUND or NOT_ALLOWED otherwise.';


--
-- Name: unseat_beyond_seat_count(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.unseat_beyond_seat_count() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO ''
    AS $$
begin
  if new.seat_count < old.seat_count then
    delete from public.seat_assignment where table_id = new.id and seat > new.seat_count;
  end if;
  return null;
end;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: ai_topic; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ai_topic (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    requester text NOT NULL,
    guest_id bigint,
    category text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    finished_at timestamp with time zone,
    model text,
    input_tokens integer,
    output_tokens integer,
    failure_kind text,
    http_status smallint,
    CONSTRAINT ai_topic_category_known CHECK ((category = ANY (ARRAY['kontrowersyjne'::text, 'generyczne'::text, 'refleksyjne'::text]))),
    CONSTRAINT ai_topic_organizer_has_no_guest CHECK (((requester = 'guest'::text) OR (guest_id IS NULL))),
    CONSTRAINT ai_topic_requester_known CHECK ((requester = ANY (ARRAY['guest'::text, 'organizer'::text]))),
    CONSTRAINT ai_topic_status_known CHECK ((status = ANY (ARRAY['pending'::text, 'succeeded'::text, 'failed'::text]))),
    CONSTRAINT ai_topic_tokens_not_negative CHECK ((((input_tokens IS NULL) OR (input_tokens >= 0)) AND ((output_tokens IS NULL) OR (output_tokens >= 0))))
);


--
-- Name: TABLE ai_topic; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.ai_topic IS 'AI topic generation attempts (pending → succeeded | failed); counts drive the per-guest and per-evening limits. No topic text.';


--
-- Name: ai_topic_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.ai_topic ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.ai_topic_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: drink_item; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.drink_item (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    name text NOT NULL,
    quantity integer NOT NULL,
    unit_price_grosze integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT drink_item_name_length CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT drink_item_price_range CHECK (((unit_price_grosze >= 0) AND (unit_price_grosze <= 10000000))),
    CONSTRAINT drink_item_quantity_range CHECK (((quantity >= 1) AND (quantity <= 999)))
);


--
-- Name: TABLE drink_item; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.drink_item IS 'Drinks on the restaurant''s bill (organizer only, for checking the bill): name, unit price (grosze), quantity.';


--
-- Name: drink_item_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.drink_item ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.drink_item_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: event; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event (
    id integer NOT NULL,
    name text NOT NULL,
    organizer_key text DEFAULT translate(encode(extensions.gen_random_bytes(18), 'base64'::text), '+/'::text, '-_'::text) NOT NULL,
    tv_key text DEFAULT translate(encode(extensions.gen_random_bytes(18), 'base64'::text), '+/'::text, '-_'::text) NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    guest_access_enabled boolean DEFAULT false NOT NULL,
    guess_intake_open boolean DEFAULT true NOT NULL,
    correct_amount_grosze integer,
    restaurant_key text DEFAULT translate(encode(extensions.gen_random_bytes(18), 'base64'::text), '+/'::text, '-_'::text) NOT NULL,
    restaurant_id integer NOT NULL,
    event_date date DEFAULT ((now() AT TIME ZONE 'Europe/Warsaw'::text))::date NOT NULL,
    expected_guests integer,
    archived_at timestamp with time zone,
    venue_leads boolean DEFAULT false NOT NULL,
    is_template boolean DEFAULT false NOT NULL,
    menu_mode text DEFAULT 'full'::text NOT NULL,
    modules_available text[] DEFAULT '{questions,aiTopics,guessing,seatingDraw,tvSpotlight,pubQuiz}'::text[] NOT NULL,
    modules_enabled text[] DEFAULT '{questions,seatingDraw,tvSpotlight}'::text[] NOT NULL,
    modules_unlocked text[] DEFAULT '{}'::text[] NOT NULL,
    brand_name text,
    rsvp_deadline timestamp with time zone,
    guest_data_purged_at timestamp with time zone,
    CONSTRAINT event_brand_name_length CHECK (((brand_name IS NULL) OR ((char_length(brand_name) >= 1) AND (char_length(brand_name) <= 80)))),
    CONSTRAINT event_correct_amount_range CHECK (((correct_amount_grosze IS NULL) OR ((correct_amount_grosze >= 0) AND (correct_amount_grosze <= 1000000000)))),
    CONSTRAINT event_date_range CHECK (((event_date >= '2000-01-01'::date) AND (event_date <= '2100-12-31'::date))),
    CONSTRAINT event_expected_guests_range CHECK (((expected_guests IS NULL) OR ((expected_guests >= 1) AND (expected_guests <= 1000)))),
    CONSTRAINT event_keys_distinct CHECK ((organizer_key <> tv_key)),
    CONSTRAINT event_menu_mode_check CHECK ((menu_mode = ANY (ARRAY['off'::text, 'full'::text, 'reduced'::text]))),
    CONSTRAINT event_modules_available_known CHECK ((modules_available <@ ARRAY['questions'::text, 'aiTopics'::text, 'guessing'::text, 'seatingDraw'::text, 'tvSpotlight'::text, 'pubQuiz'::text])),
    CONSTRAINT event_modules_enabled_known CHECK ((modules_enabled <@ ARRAY['questions'::text, 'aiTopics'::text, 'guessing'::text, 'seatingDraw'::text, 'tvSpotlight'::text, 'pubQuiz'::text])),
    CONSTRAINT event_modules_unlocked_known CHECK ((modules_unlocked <@ ARRAY['questions'::text, 'aiTopics'::text, 'guessing'::text, 'seatingDraw'::text, 'tvSpotlight'::text, 'pubQuiz'::text])),
    CONSTRAINT event_name_format CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 120)) AND (name = btrim(name)))),
    CONSTRAINT event_organizer_key_format CHECK ((organizer_key ~ '^[A-Za-z0-9_-]{24}$'::text)),
    CONSTRAINT event_restaurant_key_distinct CHECK (((restaurant_key <> organizer_key) AND (restaurant_key <> tv_key))),
    CONSTRAINT event_restaurant_key_format CHECK ((restaurant_key ~ '^[A-Za-z0-9_-]{24}$'::text)),
    CONSTRAINT event_template_no_guest_access CHECK (((NOT is_template) OR (NOT guest_access_enabled))),
    CONSTRAINT event_tv_key_format CHECK ((tv_key ~ '^[A-Za-z0-9_-]{24}$'::text))
);


--
-- Name: TABLE event; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.event IS 'An event of a restaurant with its link keys (organizer, TV, restaurant); every child row belongs to one event.';


--
-- Name: COLUMN event.guest_access_enabled; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.guest_access_enabled IS 'Guest access switch (FR-012): guest links open nothing while false (the default).';


--
-- Name: COLUMN event.guess_intake_open; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.guess_intake_open IS 'Guess intake switch (FR-019): guests may save or change their guess only while true (the default).';


--
-- Name: COLUMN event.correct_amount_grosze; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.correct_amount_grosze IS 'The correct raise amount in grosze (FR-020), null until entered; the organizer-only ranking is measured from it.';


--
-- Name: COLUMN event.restaurant_key; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.restaurant_key IS 'Restaurant link key (/r/<key>): 18 random bytes in base64url (24 chars); replaced by „Wymień link”.';


--
-- Name: COLUMN event.restaurant_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.restaurant_id IS 'The restaurant the event belongs to.';


--
-- Name: COLUMN event.event_date; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.event_date IS 'The day of the event (Europe/Warsaw calendar date); defaults to today there.';


--
-- Name: COLUMN event.expected_guests; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.expected_guests IS 'How many guests the restaurant expects (1–1000), null = not given.';


--
-- Name: COLUMN event.archived_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.archived_at IS 'NULL = active; set = archived at that time (only moves it between the panel''s lists; its links keep working).';


--
-- Name: COLUMN event.venue_leads; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.venue_leads IS 'S-14 „Lokal prowadzi”: true = the restaurant staff edit the client''s work in the panel and the organizer link is view-only.';


--
-- Name: COLUMN event.is_template; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.is_template IS 'venue-templates: true = a restaurant''s venue template (only its venue rows are used; never opens through a key, never listed or counted as an event; retention/export must skip it).';


--
-- Name: COLUMN event.modules_available; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.modules_available IS 'event-modules: the modules the venue offers for this event (owner, manager).';


--
-- Name: COLUMN event.modules_enabled; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.modules_enabled IS 'event-modules: the modules the client switched on among the available ones.';


--
-- Name: COLUMN event.modules_unlocked; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.modules_unlocked IS 'event-modules: the paid modules the platform administrator unlocked for this event.';


--
-- Name: COLUMN event.rsvp_deadline; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.rsvp_deadline IS 'guest-rsvp-menu: null = RSVP off; set = guests answer until this instant (later read-only; the client edits always).';


--
-- Name: COLUMN event.guest_data_purged_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.event.guest_data_purged_at IS 'privacy-retention: when the guests'' data of this event was deleted after its term (null = never).';


--
-- Name: event_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.event ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.event_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: event_logo; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_logo (
    event_id integer NOT NULL,
    mime_type text NOT NULL,
    byte_size integer NOT NULL,
    image_base64 text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT event_logo_byte_size_check CHECK (((byte_size >= 1) AND (byte_size <= 524288))),
    CONSTRAINT event_logo_image_base64_check CHECK (((char_length(image_base64) >= 4) AND (char_length(image_base64) <= 699052))),
    CONSTRAINT event_logo_mime_type_check CHECK ((mime_type = ANY (ARRAY['image/png'::text, 'image/jpeg'::text, 'image/webp'::text])))
);


--
-- Name: event_menu_item; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_menu_item (
    event_id integer NOT NULL,
    restaurant_id integer NOT NULL,
    menu_item_id integer NOT NULL
);


--
-- Name: event_rsvp_option; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_rsvp_option (
    event_id integer NOT NULL,
    restaurant_id integer NOT NULL,
    menu_item_id integer NOT NULL
);


--
-- Name: TABLE event_rsvp_option; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.event_rsvp_option IS 'guest-rsvp-menu: the dishes guests pick from (the client''s choice among the items the event''s menu offers).';


--
-- Name: event_waiter; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.event_waiter (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    restaurant_id integer NOT NULL,
    display_name text NOT NULL,
    created_by bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    link_hash text,
    code_hash text,
    session_hash text,
    redeemed_at timestamp with time zone,
    CONSTRAINT event_waiter_code_hash_check CHECK ((code_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT event_waiter_display_name_check CHECK (((char_length(display_name) >= 1) AND (char_length(display_name) <= 40))),
    CONSTRAINT event_waiter_link_hash_check CHECK ((link_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT event_waiter_one_time CHECK ((((redeemed_at IS NULL) = ((link_hash IS NOT NULL) AND (code_hash IS NOT NULL))) AND ((session_hash IS NULL) OR (redeemed_at IS NOT NULL)))),
    CONSTRAINT event_waiter_session_hash_check CHECK ((session_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: TABLE event_waiter; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.event_waiter IS 'Per-event waiters (S-21b): a one-time link and code (SHA-256 only) for one event''s floor until noon after it.';


--
-- Name: event_waiter_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.event_waiter ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.event_waiter_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: guess; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guess (
    guest_id bigint NOT NULL,
    event_id integer NOT NULL,
    amount_grosze integer NOT NULL,
    entered_by text DEFAULT 'guest'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    predicted_place integer,
    CONSTRAINT guess_amount_range CHECK (((amount_grosze >= 0) AND (amount_grosze <= 1000000000))),
    CONSTRAINT guess_entered_by_known CHECK ((entered_by = ANY (ARRAY['guest'::text, 'organizer'::text]))),
    CONSTRAINT guess_predicted_place_range CHECK (((predicted_place IS NULL) OR ((predicted_place >= 1) AND (predicted_place <= 150))))
);


--
-- Name: TABLE guess; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.guess IS 'One guess of the final raise amount per guest, in integer grosze; entered by the guest or by the organizer.';


--
-- Name: COLUMN guess.predicted_place; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.guess.predicted_place IS 'The guest''s optional prediction of their own final place in the ranking (1 … number of guests), null = none.';


--
-- Name: guest; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    display_name text NOT NULL,
    is_absent boolean DEFAULT false NOT NULL,
    group_id bigint,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    access_key text DEFAULT translate(encode(extensions.gen_random_bytes(18), 'base64'::text), '+/'::text, '-_'::text) NOT NULL,
    diets text[] DEFAULT '{}'::text[] NOT NULL,
    diet_note text,
    CONSTRAINT guest_access_key_format CHECK ((access_key ~ '^[A-Za-z0-9_-]{24}$'::text)),
    CONSTRAINT guest_diet_note_length CHECK (((diet_note IS NULL) OR ((char_length(diet_note) >= 1) AND (char_length(diet_note) <= 120)))),
    CONSTRAINT guest_diets_known CHECK ((diets <@ ARRAY['vegetarian'::text, 'vegan'::text, 'gluten-free'::text, 'lactose-free'::text, 'nut-allergy'::text, 'seafood-allergy'::text, 'halal'::text, 'no-pork'::text])),
    CONSTRAINT guest_diets_size CHECK ((cardinality(diets) <= 8)),
    CONSTRAINT guest_display_name_format CHECK ((((char_length(display_name) >= 1) AND (char_length(display_name) <= 40)) AND (display_name !~ '^[[:space:]]'::text) AND (display_name !~ '[[:space:]]$'::text) AND (display_name !~ '[[:space:]]{2}'::text) AND (display_name !~ '[\t\n\r]'::text)))
);


--
-- Name: TABLE guest; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.guest IS 'Dinner guest: display name (unique per event, case-insensitive), absence and optional group.';


--
-- Name: COLUMN guest.access_key; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.guest.access_key IS 'Personal guest link key (/g/<key>): 18 random bytes in base64url (24 chars); replaced when the link is revoked.';


--
-- Name: COLUMN guest.diets; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.guest.diets IS 'guest-import-diets: diet and allergy tags (health data; never in snapshots, guest or TV answers, or AI prompts).';


--
-- Name: COLUMN guest.diet_note; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.guest.diet_note IS 'guest-import-diets: a note for the kitchen and the staff, 1–120 characters (health data; same rules as diets).';


--
-- Name: guest_group; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_group (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: TABLE guest_group; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.guest_group IS 'Inseparable group of 2–5 guests; members point to it via guest.group_id.';


--
-- Name: guest_group_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.guest_group ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.guest_group_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: guest_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.guest ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.guest_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: guest_rsvp; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.guest_rsvp (
    guest_id bigint NOT NULL,
    event_id integer NOT NULL,
    restaurant_id integer NOT NULL,
    menu_item_id integer,
    answered_by text NOT NULL,
    answered_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT guest_rsvp_answered_by_check CHECK ((answered_by = ANY (ARRAY['guest'::text, 'organizer'::text])))
);


--
-- Name: TABLE guest_rsvp; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.guest_rsvp IS 'guest-rsvp-menu: that a guest answered, the chosen dish (null = none or deleted), who answered and when. Attendance itself is guest.is_absent.';


--
-- Name: login_attempt; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.login_attempt (
    id bigint NOT NULL,
    key_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT login_attempt_key_hash_format CHECK ((key_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: TABLE login_attempt; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.login_attempt IS 'Password attempts per typed e-mail (hashed key), counted as failures until a successful login clears them.';


--
-- Name: login_attempt_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.login_attempt ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.login_attempt_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: menu_item; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.menu_item (
    id integer NOT NULL,
    restaurant_id integer NOT NULL,
    name text NOT NULL,
    course text NOT NULL,
    price_grosze integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT menu_item_course_check CHECK ((course = ANY (ARRAY['starter'::text, 'soup'::text, 'main'::text, 'dessert'::text, 'drinks'::text]))),
    CONSTRAINT menu_item_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT menu_item_price_grosze_check CHECK (((price_grosze >= 0) AND (price_grosze <= 10000000)))
);


--
-- Name: menu_item_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.menu_item ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.menu_item_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: order_item; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.order_item (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    name text NOT NULL,
    note text,
    quantity integer NOT NULL,
    unit_price_grosze integer NOT NULL,
    guest_id bigint,
    table_id bigint,
    delivered boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    course text,
    menu_item_id integer,
    CONSTRAINT order_item_course_check CHECK (((course IS NULL) OR (course = ANY (ARRAY['starter'::text, 'soup'::text, 'main'::text, 'dessert'::text, 'drinks'::text])))),
    CONSTRAINT order_item_name_length CHECK (((char_length(name) >= 1) AND (char_length(name) <= 80))),
    CONSTRAINT order_item_note_length CHECK (((note IS NULL) OR ((char_length(note) >= 1) AND (char_length(note) <= 120)))),
    CONSTRAINT order_item_one_place CHECK ((num_nonnulls(guest_id, table_id) <= 1)),
    CONSTRAINT order_item_price_range CHECK (((unit_price_grosze >= 0) AND (unit_price_grosze <= 10000000))),
    CONSTRAINT order_item_quantity_range CHECK (((quantity >= 1) AND (quantity <= 99)))
);


--
-- Name: TABLE order_item; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.order_item IS 'The evening''s food order: dish, unit price (grosze), quantity, note, for a guest or a table (or nobody), delivered.';


--
-- Name: order_item_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.order_item ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.order_item_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: order_piece; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.order_piece (
    order_item_id bigint NOT NULL,
    piece smallint NOT NULL,
    event_id integer NOT NULL,
    marked_by text NOT NULL,
    guest_id bigint,
    marked_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT order_piece_guest_marks_only CHECK (((marked_by = 'guest'::text) OR (guest_id IS NULL))),
    CONSTRAINT order_piece_marked_by CHECK ((marked_by = ANY (ARRAY['guest'::text, 'organizer'::text]))),
    CONSTRAINT order_piece_piece_range CHECK (((piece >= 1) AND (piece <= 99)))
);


--
-- Name: TABLE order_piece; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.order_piece IS 'A delivered piece of an order line (1 … quantity), who marked it (organizer or a guest) and when.';


--
-- Name: question; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.question (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    category text NOT NULL,
    text text NOT NULL,
    text_key text GENERATED ALWAYS AS (lower(text)) STORED,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT question_category_known CHECK ((category = ANY (ARRAY['kontrowersyjne'::text, 'generyczne'::text, 'refleksyjne'::text]))),
    CONSTRAINT question_text_format CHECK ((((char_length(text) >= 5) AND (char_length(text) <= 300)) AND (text !~ '^[[:space:]]'::text) AND (text !~ '[[:space:]]$'::text) AND (text !~ '[[:space:]]{2}'::text) AND (text !~ '[\t\n\r]'::text)))
);


--
-- Name: TABLE question; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.question IS 'Conversation question with one category; unique per event case-insensitively (text_key) across categories.';


--
-- Name: COLUMN question.text_key; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.question.text_key IS 'lower(text): the uniqueness key and the on_conflict target for idempotent inserts.';


--
-- Name: question_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.question ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.question_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: quiz_answer; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.quiz_answer (
    question_id bigint NOT NULL,
    guest_id bigint NOT NULL,
    event_id integer NOT NULL,
    choice smallint NOT NULL,
    answered_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT quiz_answer_choice_range CHECK (((choice >= 0) AND (choice <= 3)))
);


--
-- Name: TABLE quiz_answer; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.quiz_answer IS 'pub-quiz: a guest''s answer (option index) to one question; changeable while the question is open.';


--
-- Name: quiz_question; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.quiz_question (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    text text NOT NULL,
    options text[] NOT NULL,
    correct_option smallint NOT NULL,
    asked_at timestamp with time zone,
    closed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT quiz_question_closed_after_asked CHECK (((closed_at IS NULL) OR (asked_at IS NOT NULL))),
    CONSTRAINT quiz_question_correct_in_range CHECK (((correct_option >= 0) AND (correct_option < cardinality(options)))),
    CONSTRAINT quiz_question_options_valid CHECK (public.quiz_options_valid(options)),
    CONSTRAINT quiz_question_text_length CHECK (((char_length(text) >= 1) AND (char_length(text) <= 200)))
);


--
-- Name: TABLE quiz_question; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.quiz_question IS 'pub-quiz: the client''s questions (2–4 options, one correct); asked_at = shown (locked), closed_at = answers count.';


--
-- Name: quiz_question_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.quiz_question ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.quiz_question_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: quiz_run_revision_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.quiz_run_revision_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: quiz_run; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.quiz_run (
    event_id integer NOT NULL,
    phase text NOT NULL,
    question_id bigint,
    revision bigint DEFAULT nextval('public.quiz_run_revision_seq'::regclass) NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT quiz_run_phase_known CHECK ((phase = ANY (ARRAY['intro'::text, 'question'::text, 'reveal'::text, 'results'::text])))
);


--
-- Name: TABLE quiz_run; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.quiz_run IS 'pub-quiz: the running quiz of an event (phase, the question on the TV, revision = TV token part; never reused).';


--
-- Name: quiz_score; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.quiz_score (
    event_id integer NOT NULL,
    guest_id bigint NOT NULL,
    points integer NOT NULL,
    place integer NOT NULL,
    CONSTRAINT quiz_score_place_range CHECK ((place >= 1)),
    CONSTRAINT quiz_score_points_range CHECK ((points >= 0))
);


--
-- Name: TABLE quiz_score; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.quiz_score IS 'pub-quiz: points and competition place per player, computed when the client shows the results.';


--
-- Name: restaurant; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.restaurant (
    id integer NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    disabled_at timestamp with time zone,
    brand_color text,
    guest_retention_days integer DEFAULT 30 NOT NULL,
    CONSTRAINT restaurant_brand_color_format CHECK (((brand_color IS NULL) OR (brand_color ~ '^#[0-9a-f]{6}$'::text))),
    CONSTRAINT restaurant_guest_retention_days CHECK (((guest_retention_days >= 1) AND (guest_retention_days <= 365))),
    CONSTRAINT restaurant_name_format CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 80)) AND (name = btrim(name))))
);


--
-- Name: TABLE restaurant; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.restaurant IS 'A restaurant on the platform; every event belongs to exactly one.';


--
-- Name: COLUMN restaurant.disabled_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.restaurant.disabled_at IS 'NULL = active; set = switched off by the platform administrator (its staff get no access; event links keep working).';


--
-- Name: COLUMN restaurant.guest_retention_days; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.restaurant.guest_retention_days IS 'privacy-retention: the guests'' data of an event is deleted once the Warsaw day is later than event_date + this.';


--
-- Name: restaurant_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.restaurant ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.restaurant_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: restaurant_logo; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.restaurant_logo (
    restaurant_id integer NOT NULL,
    mime_type text NOT NULL,
    byte_size integer NOT NULL,
    image_base64 text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT restaurant_logo_byte_size_check CHECK (((byte_size >= 1) AND (byte_size <= 524288))),
    CONSTRAINT restaurant_logo_image_base64_check CHECK (((char_length(image_base64) >= 4) AND (char_length(image_base64) <= 699052))),
    CONSTRAINT restaurant_logo_mime_type_check CHECK ((mime_type = ANY (ARRAY['image/png'::text, 'image/jpeg'::text, 'image/webp'::text])))
);


--
-- Name: restaurant_member; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.restaurant_member (
    restaurant_id integer NOT NULL,
    account_id bigint NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT restaurant_member_role CHECK ((role = ANY (ARRAY['owner'::text, 'manager'::text, 'waiter'::text])))
);


--
-- Name: TABLE restaurant_member; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.restaurant_member IS 'A staff account''s role in a restaurant: owner, manager or waiter.';


--
-- Name: retention_sweep; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.retention_sweep (
    id smallint DEFAULT 1 NOT NULL,
    last_run_at timestamp with time zone,
    CONSTRAINT retention_sweep_singleton CHECK ((id = 1))
);


--
-- Name: TABLE retention_sweep; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.retention_sweep IS 'privacy-retention: the lazy sweep''s single row; claim_retention_sweep lets one caller per interval run it.';


--
-- Name: seat_assignment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.seat_assignment (
    guest_id bigint NOT NULL,
    event_id integer NOT NULL,
    table_id bigint NOT NULL,
    seat smallint NOT NULL,
    is_pinned boolean DEFAULT false NOT NULL,
    CONSTRAINT seat_assignment_seat_positive CHECK ((seat >= 1))
);


--
-- Name: TABLE seat_assignment; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.seat_assignment IS 'Working seating arrangement: a guest on a seat (table, 1..seat_count); is_pinned locks the guest to that seat.';


--
-- Name: seating_snapshot; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.seating_snapshot (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    published_at timestamp with time zone DEFAULT now() NOT NULL,
    chair_pitch double precision,
    erased_seats integer DEFAULT 0 NOT NULL,
    CONSTRAINT seating_snapshot_chair_pitch CHECK (((chair_pitch IS NULL) OR ((chair_pitch >= (0.005)::double precision) AND (chair_pitch <= (0.2)::double precision)))),
    CONSTRAINT seating_snapshot_erased_seats CHECK ((erased_seats >= 0))
);


--
-- Name: TABLE seating_snapshot; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.seating_snapshot IS 'A published seating arrangement (immutable except for erasure: a deleted guest''s seats are removed and erased_seats grows); id = published version, the highest id is what the TV shows.';


--
-- Name: COLUMN seating_snapshot.erased_seats; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.seating_snapshot.erased_seats IS 'guest-erasure: seats erased from this snapshot since its publish (a deleted guest); part of the TV and guest tokens.';


--
-- Name: seating_snapshot_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.seating_snapshot ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.seating_snapshot_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: seating_snapshot_room; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.seating_snapshot_room (
    id bigint NOT NULL,
    snapshot_id bigint NOT NULL,
    room_name text NOT NULL,
    outline_x double precision NOT NULL,
    outline_y double precision NOT NULL,
    outline_w double precision NOT NULL,
    outline_h double precision NOT NULL
);


--
-- Name: TABLE seating_snapshot_room; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.seating_snapshot_room IS 'Outline of a room at publish time (only rooms that had one), so a snapshot draws without the live venue.';


--
-- Name: seating_snapshot_room_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.seating_snapshot_room ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.seating_snapshot_room_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: seating_snapshot_seat; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.seating_snapshot_seat (
    snapshot_id bigint NOT NULL,
    snapshot_table_id bigint NOT NULL,
    seat smallint NOT NULL,
    guest_id bigint,
    guest_name text NOT NULL,
    CONSTRAINT seating_snapshot_seat_positive CHECK ((seat >= 1))
);


--
-- Name: TABLE seating_snapshot_seat; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.seating_snapshot_seat IS 'Who sat where in a published snapshot, with the display name at publish time; a deleted guest''s rows are deleted (guest-erasure).';


--
-- Name: seating_snapshot_table; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.seating_snapshot_table (
    id bigint NOT NULL,
    snapshot_id bigint NOT NULL,
    table_id bigint,
    room_name text NOT NULL,
    name text NOT NULL,
    seat_count smallint NOT NULL,
    shape text NOT NULL,
    pos_x double precision NOT NULL,
    pos_y double precision NOT NULL,
    rotation smallint,
    CONSTRAINT seating_snapshot_table_pos_x CHECK (((pos_x >= (0)::double precision) AND (pos_x <= (1)::double precision))),
    CONSTRAINT seating_snapshot_table_pos_y CHECK (((pos_y >= (0)::double precision) AND (pos_y <= (1)::double precision))),
    CONSTRAINT seating_snapshot_table_rotation CHECK (((rotation IS NULL) OR ((rotation >= 0) AND (rotation <= 359)))),
    CONSTRAINT seating_snapshot_table_seat_count CHECK (((seat_count >= 2) AND (seat_count <= 30))),
    CONSTRAINT seating_snapshot_table_shape CHECK ((shape = ANY (ARRAY['round'::text, 'rectangular'::text])))
);


--
-- Name: TABLE seating_snapshot_table; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.seating_snapshot_table IS 'Copy of a venue table at publish time (renders without the live venue); table_id is null once the table is gone.';


--
-- Name: seating_snapshot_table_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.seating_snapshot_table ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.seating_snapshot_table_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: staff_account; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.staff_account (
    id bigint NOT NULL,
    email text NOT NULL,
    display_name text,
    password_hash text,
    is_platform_admin boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    password_changed_at timestamp with time zone,
    CONSTRAINT staff_account_display_name_format CHECK (((display_name IS NULL) OR (((char_length(display_name) >= 1) AND (char_length(display_name) <= 80)) AND (display_name = btrim(display_name))))),
    CONSTRAINT staff_account_email_format CHECK (((email = lower(btrim(email))) AND ((char_length(email) >= 3) AND (char_length(email) <= 254)) AND (POSITION(('@'::text) IN (email)) > 1))),
    CONSTRAINT staff_account_password_hash_format CHECK (((password_hash IS NULL) OR (password_hash ~~ 'scrypt$%'::text)))
);


--
-- Name: TABLE staff_account; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.staff_account IS 'Staff accounts (platform admin, owners, managers, waiters): e-mail login, scrypt password hash (NULL until set).';


--
-- Name: staff_account_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.staff_account ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.staff_account_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: staff_session; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.staff_session (
    id bigint NOT NULL,
    account_id bigint NOT NULL,
    token_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT staff_session_token_hash_format CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: TABLE staff_session; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.staff_session IS 'A login on one device: SHA-256 of the random session token, fixed 30-day expiry.';


--
-- Name: staff_session_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.staff_session ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.staff_session_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: staff_token; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.staff_token (
    id bigint NOT NULL,
    account_id bigint NOT NULL,
    kind text NOT NULL,
    token_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    used_at timestamp with time zone,
    created_by bigint,
    CONSTRAINT staff_token_kind CHECK ((kind = ANY (ARRAY['invite'::text, 'reset'::text]))),
    CONSTRAINT staff_token_token_hash_format CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);


--
-- Name: TABLE staff_token; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.staff_token IS 'One-time links (invitation or password reset): SHA-256 of the token, valid once until expires_at.';


--
-- Name: staff_token_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.staff_token ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.staff_token_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: support_grant; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.support_grant (
    id bigint NOT NULL,
    session_id bigint NOT NULL,
    account_id bigint NOT NULL,
    restaurant_id integer NOT NULL,
    reason text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT support_grant_reason_format CHECK ((((char_length(reason) >= 3) AND (char_length(reason) <= 300)) AND (reason = btrim(reason))))
);


--
-- Name: TABLE support_grant; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.support_grant IS 'Support mode of a platform administrator''s login session in one restaurant: read-only, with a reason, until expires_at.';


--
-- Name: support_grant_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.support_grant ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.support_grant_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: support_log; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.support_log (
    id bigint NOT NULL,
    restaurant_id integer NOT NULL,
    grant_id bigint,
    account_id bigint NOT NULL,
    admin_email text NOT NULL,
    admin_name text,
    kind text NOT NULL,
    reason text,
    expires_at timestamp with time zone,
    method text,
    path text,
    event_id integer,
    event_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    module text,
    link_kind text,
    target_email text,
    CONSTRAINT support_log_access_fields CHECK (((kind <> 'access'::text) OR ((method IS NOT NULL) AND (path IS NOT NULL)))),
    CONSTRAINT support_log_enter_fields CHECK (((kind <> 'enter'::text) OR ((reason IS NOT NULL) AND (expires_at IS NOT NULL)))),
    CONSTRAINT support_log_event_fields CHECK (((event_id IS NULL) = (event_name IS NULL))),
    CONSTRAINT support_log_grant CHECK (((kind = 'link'::text) OR (grant_id IS NOT NULL))),
    CONSTRAINT support_log_kind CHECK ((kind = ANY (ARRAY['enter'::text, 'access'::text, 'exit'::text, 'unlock'::text, 'lock'::text, 'link'::text]))),
    CONSTRAINT support_log_link_expiry CHECK (((kind <> 'link'::text) OR (expires_at IS NOT NULL))),
    CONSTRAINT support_log_link_fields CHECK ((((kind = 'link'::text) = (link_kind IS NOT NULL)) AND ((kind = 'link'::text) = (target_email IS NOT NULL)))),
    CONSTRAINT support_log_link_kind CHECK (((link_kind IS NULL) OR (link_kind = ANY (ARRAY['invite'::text, 'reset'::text])))),
    CONSTRAINT support_log_method_format CHECK (((method IS NULL) OR (method ~ '^[A-Z]{1,10}$'::text))),
    CONSTRAINT support_log_module_event CHECK (((module IS NULL) OR (event_id IS NOT NULL))),
    CONSTRAINT support_log_module_fields CHECK (((kind = ANY (ARRAY['unlock'::text, 'lock'::text])) = (module IS NOT NULL))),
    CONSTRAINT support_log_path_format CHECK (((path IS NULL) OR ((path ~~ '/%'::text) AND (char_length(path) <= 300))))
);


--
-- Name: TABLE support_log; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.support_log IS 'Append-only record of a platform administrator''s support access to a restaurant (enter, every access, exit), for its owner.';


--
-- Name: COLUMN support_log.link_kind; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.support_log.link_kind IS 'review-fixes: the kind of a ''link'' entry (invite | reset), the platform administrator''s „Nowy link” for an owner.';


--
-- Name: COLUMN support_log.target_email; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.support_log.target_email IS 'review-fixes: the e-mail of the account a ''link'' entry''s one-time link was issued for (snapshot).';


--
-- Name: support_log_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.support_log ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.support_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: tv_spotlight; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tv_spotlight (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    kind text NOT NULL,
    text text NOT NULL,
    shown_at timestamp with time zone DEFAULT now() NOT NULL,
    guest_id bigint,
    CONSTRAINT tv_spotlight_guest_person CHECK (((guest_id IS NULL) OR (kind = 'person'::text))),
    CONSTRAINT tv_spotlight_kind_known CHECK ((kind = ANY (ARRAY['question'::text, 'topic'::text, 'person'::text]))),
    CONSTRAINT tv_spotlight_text_length CHECK (((char_length(text) >= 1) AND (char_length(text) <= 300)))
);


--
-- Name: TABLE tv_spotlight; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.tv_spotlight IS 'What the organizer shows on the TV over the seating (question, AI topic or drawn guest); newest row wins, id = TV token part.';


--
-- Name: COLUMN tv_spotlight.guest_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tv_spotlight.guest_id IS 'guest-erasure: the guest a ''person'' row shows (the row goes with the guest); null for questions and topics.';


--
-- Name: tv_spotlight_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.tv_spotlight ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.tv_spotlight_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: venue_plan; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.venue_plan (
    event_id integer NOT NULL,
    mime_type text NOT NULL,
    byte_size integer NOT NULL,
    image_base64 text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    chair_pitch double precision DEFAULT 0.035 NOT NULL,
    CONSTRAINT venue_plan_base64_length CHECK ((char_length(image_base64) = (((byte_size + 2) / 3) * 4))),
    CONSTRAINT venue_plan_byte_size CHECK (((byte_size >= 1) AND (byte_size <= 5242880))),
    CONSTRAINT venue_plan_chair_pitch CHECK (((chair_pitch >= (0.005)::double precision) AND (chair_pitch <= (0.2)::double precision))),
    CONSTRAINT venue_plan_mime_type CHECK ((mime_type = ANY (ARRAY['image/png'::text, 'image/jpeg'::text, 'image/webp'::text])))
);


--
-- Name: TABLE venue_plan; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.venue_plan IS 'The venue floor plan screenshot (singleton per event), base64 PNG/JPEG/WebP up to 5 MB.';


--
-- Name: venue_room; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.venue_room (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    outline_x double precision,
    outline_y double precision,
    outline_w double precision,
    outline_h double precision,
    CONSTRAINT venue_room_name_format CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 40)) AND (name !~ '^[[:space:]]'::text) AND (name !~ '[[:space:]]$'::text) AND (name !~ '[[:space:]]{2}'::text) AND (name !~ '[\t\n\r]'::text))),
    CONSTRAINT venue_room_outline CHECK ((((outline_x IS NULL) AND (outline_y IS NULL) AND (outline_w IS NULL) AND (outline_h IS NULL)) OR (((outline_x >= (0)::double precision) AND (outline_x <= (1)::double precision)) AND ((outline_y >= (0)::double precision) AND (outline_y <= (1)::double precision)) AND (outline_w > (0)::double precision) AND (outline_w <= (1)::double precision) AND (outline_h > (0)::double precision) AND (outline_h <= (1)::double precision))))
);


--
-- Name: TABLE venue_room; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.venue_room IS 'Named room of the venue (unique per event, case-insensitive); its tables are deleted with it.';


--
-- Name: venue_room_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.venue_room ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.venue_room_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: venue_table; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.venue_table (
    id bigint NOT NULL,
    event_id integer NOT NULL,
    room_id bigint NOT NULL,
    name text NOT NULL,
    seat_count smallint NOT NULL,
    shape text NOT NULL,
    pos_x double precision NOT NULL,
    pos_y double precision NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    rotation smallint DEFAULT 0 NOT NULL,
    CONSTRAINT venue_table_name_format CHECK ((((char_length(name) >= 1) AND (char_length(name) <= 24)) AND (name !~ '^[[:space:]]'::text) AND (name !~ '[[:space:]]$'::text) AND (name !~ '[[:space:]]{2}'::text) AND (name !~ '[\t\n\r]'::text))),
    CONSTRAINT venue_table_pos_x CHECK (((pos_x >= (0)::double precision) AND (pos_x <= (1)::double precision))),
    CONSTRAINT venue_table_pos_y CHECK (((pos_y >= (0)::double precision) AND (pos_y <= (1)::double precision))),
    CONSTRAINT venue_table_rotation CHECK (((rotation >= 0) AND (rotation <= 359))),
    CONSTRAINT venue_table_seat_count CHECK (((seat_count >= 2) AND (seat_count <= 30))),
    CONSTRAINT venue_table_shape CHECK ((shape = ANY (ARRAY['round'::text, 'rectangular'::text])))
);


--
-- Name: TABLE venue_table; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.venue_table IS 'Table in a room: name (unique per event, case-insensitive), 2–20 seats, round/rectangular, pin as 0–1 fractions of the plan image.';


--
-- Name: venue_table_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.venue_table ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.venue_table_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: ai_topic ai_topic_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_topic
    ADD CONSTRAINT ai_topic_pkey PRIMARY KEY (id);


--
-- Name: drink_item drink_item_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drink_item
    ADD CONSTRAINT drink_item_pkey PRIMARY KEY (id);


--
-- Name: event event_id_restaurant_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_id_restaurant_id_key UNIQUE (id, restaurant_id);


--
-- Name: event_logo event_logo_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_logo
    ADD CONSTRAINT event_logo_pkey PRIMARY KEY (event_id);


--
-- Name: event_menu_item event_menu_item_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_menu_item
    ADD CONSTRAINT event_menu_item_pkey PRIMARY KEY (event_id, menu_item_id);


--
-- Name: event event_organizer_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_organizer_key_key UNIQUE (organizer_key);


--
-- Name: event event_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_pkey PRIMARY KEY (id);


--
-- Name: event_rsvp_option event_rsvp_option_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_rsvp_option
    ADD CONSTRAINT event_rsvp_option_pkey PRIMARY KEY (event_id, menu_item_id);


--
-- Name: event event_tv_key_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_tv_key_key UNIQUE (tv_key);


--
-- Name: event_waiter event_waiter_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_waiter
    ADD CONSTRAINT event_waiter_pkey PRIMARY KEY (id);


--
-- Name: guess guess_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guess
    ADD CONSTRAINT guess_pkey PRIMARY KEY (guest_id);


--
-- Name: guest guest_event_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest
    ADD CONSTRAINT guest_event_id_id_key UNIQUE (event_id, id);


--
-- Name: guest_group guest_group_event_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_group
    ADD CONSTRAINT guest_group_event_id_id_key UNIQUE (event_id, id);


--
-- Name: guest_group guest_group_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_group
    ADD CONSTRAINT guest_group_pkey PRIMARY KEY (id);


--
-- Name: guest guest_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest
    ADD CONSTRAINT guest_pkey PRIMARY KEY (id);


--
-- Name: guest_rsvp guest_rsvp_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_rsvp
    ADD CONSTRAINT guest_rsvp_pkey PRIMARY KEY (guest_id);


--
-- Name: login_attempt login_attempt_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.login_attempt
    ADD CONSTRAINT login_attempt_pkey PRIMARY KEY (id);


--
-- Name: menu_item menu_item_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.menu_item
    ADD CONSTRAINT menu_item_pkey PRIMARY KEY (id);


--
-- Name: menu_item menu_item_restaurant_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.menu_item
    ADD CONSTRAINT menu_item_restaurant_id_id_key UNIQUE (restaurant_id, id);


--
-- Name: order_item order_item_event_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_item
    ADD CONSTRAINT order_item_event_id_id_key UNIQUE (event_id, id);


--
-- Name: order_item order_item_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_item
    ADD CONSTRAINT order_item_pkey PRIMARY KEY (id);


--
-- Name: order_piece order_piece_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_piece
    ADD CONSTRAINT order_piece_pkey PRIMARY KEY (order_item_id, piece);


--
-- Name: question question_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question
    ADD CONSTRAINT question_pkey PRIMARY KEY (id);


--
-- Name: question question_text_unique; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question
    ADD CONSTRAINT question_text_unique UNIQUE (event_id, text_key);


--
-- Name: quiz_answer quiz_answer_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_answer
    ADD CONSTRAINT quiz_answer_pkey PRIMARY KEY (question_id, guest_id);


--
-- Name: quiz_question quiz_question_event_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_question
    ADD CONSTRAINT quiz_question_event_id_id_key UNIQUE (event_id, id);


--
-- Name: quiz_question quiz_question_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_question
    ADD CONSTRAINT quiz_question_pkey PRIMARY KEY (id);


--
-- Name: quiz_run quiz_run_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_run
    ADD CONSTRAINT quiz_run_pkey PRIMARY KEY (event_id);


--
-- Name: quiz_score quiz_score_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_score
    ADD CONSTRAINT quiz_score_pkey PRIMARY KEY (event_id, guest_id);


--
-- Name: restaurant_logo restaurant_logo_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.restaurant_logo
    ADD CONSTRAINT restaurant_logo_pkey PRIMARY KEY (restaurant_id);


--
-- Name: restaurant_member restaurant_member_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.restaurant_member
    ADD CONSTRAINT restaurant_member_pkey PRIMARY KEY (restaurant_id, account_id);


--
-- Name: restaurant restaurant_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.restaurant
    ADD CONSTRAINT restaurant_pkey PRIMARY KEY (id);


--
-- Name: retention_sweep retention_sweep_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.retention_sweep
    ADD CONSTRAINT retention_sweep_pkey PRIMARY KEY (id);


--
-- Name: seat_assignment seat_assignment_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seat_assignment
    ADD CONSTRAINT seat_assignment_pkey PRIMARY KEY (guest_id);


--
-- Name: seat_assignment seat_assignment_seat_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seat_assignment
    ADD CONSTRAINT seat_assignment_seat_key UNIQUE (table_id, seat);


--
-- Name: seating_snapshot seating_snapshot_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot
    ADD CONSTRAINT seating_snapshot_pkey PRIMARY KEY (id);


--
-- Name: seating_snapshot_room seating_snapshot_room_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_room
    ADD CONSTRAINT seating_snapshot_room_pkey PRIMARY KEY (id);


--
-- Name: seating_snapshot_seat seating_snapshot_seat_guest_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_seat
    ADD CONSTRAINT seating_snapshot_seat_guest_key UNIQUE (snapshot_id, guest_id);


--
-- Name: seating_snapshot_seat seating_snapshot_seat_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_seat
    ADD CONSTRAINT seating_snapshot_seat_pkey PRIMARY KEY (snapshot_table_id, seat);


--
-- Name: seating_snapshot_table seating_snapshot_table_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_table
    ADD CONSTRAINT seating_snapshot_table_pkey PRIMARY KEY (id);


--
-- Name: staff_account staff_account_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_account
    ADD CONSTRAINT staff_account_pkey PRIMARY KEY (id);


--
-- Name: staff_session staff_session_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_session
    ADD CONSTRAINT staff_session_pkey PRIMARY KEY (id);


--
-- Name: staff_token staff_token_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_token
    ADD CONSTRAINT staff_token_pkey PRIMARY KEY (id);


--
-- Name: support_grant support_grant_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_grant
    ADD CONSTRAINT support_grant_pkey PRIMARY KEY (id);


--
-- Name: support_grant support_grant_session_restaurant_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_grant
    ADD CONSTRAINT support_grant_session_restaurant_key UNIQUE (session_id, restaurant_id);


--
-- Name: support_log support_log_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_log
    ADD CONSTRAINT support_log_pkey PRIMARY KEY (id);


--
-- Name: tv_spotlight tv_spotlight_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tv_spotlight
    ADD CONSTRAINT tv_spotlight_pkey PRIMARY KEY (id);


--
-- Name: venue_plan venue_plan_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_plan
    ADD CONSTRAINT venue_plan_pkey PRIMARY KEY (event_id);


--
-- Name: venue_room venue_room_event_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_room
    ADD CONSTRAINT venue_room_event_id_id_key UNIQUE (event_id, id);


--
-- Name: venue_room venue_room_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_room
    ADD CONSTRAINT venue_room_pkey PRIMARY KEY (id);


--
-- Name: venue_table venue_table_event_id_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_table
    ADD CONSTRAINT venue_table_event_id_id_key UNIQUE (event_id, id);


--
-- Name: venue_table venue_table_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_table
    ADD CONSTRAINT venue_table_pkey PRIMARY KEY (id);


--
-- Name: ai_topic_event_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ai_topic_event_status_idx ON public.ai_topic USING btree (event_id, status);


--
-- Name: ai_topic_guest_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ai_topic_guest_status_idx ON public.ai_topic USING btree (guest_id, status);


--
-- Name: drink_item_event_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX drink_item_event_id_idx ON public.drink_item USING btree (event_id, id);


--
-- Name: event_menu_item_menu_item_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX event_menu_item_menu_item_idx ON public.event_menu_item USING btree (restaurant_id, menu_item_id);


--
-- Name: event_restaurant_id_date_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX event_restaurant_id_date_idx ON public.event USING btree (restaurant_id, event_date);


--
-- Name: event_restaurant_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX event_restaurant_id_idx ON public.event USING btree (restaurant_id);


--
-- Name: event_restaurant_key_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX event_restaurant_key_key ON public.event USING btree (restaurant_key);


--
-- Name: event_restaurant_template_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX event_restaurant_template_idx ON public.event USING btree (restaurant_id) WHERE is_template;


--
-- Name: event_rsvp_option_menu_item_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX event_rsvp_option_menu_item_idx ON public.event_rsvp_option USING btree (restaurant_id, menu_item_id);


--
-- Name: event_waiter_event_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX event_waiter_event_idx ON public.event_waiter USING btree (event_id);


--
-- Name: event_waiter_link_hash_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX event_waiter_link_hash_key ON public.event_waiter USING btree (link_hash);


--
-- Name: event_waiter_session_hash_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX event_waiter_session_hash_key ON public.event_waiter USING btree (session_hash);


--
-- Name: guess_event_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guess_event_id_idx ON public.guess USING btree (event_id);


--
-- Name: guest_access_key_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX guest_access_key_key ON public.guest USING btree (access_key);


--
-- Name: guest_display_name_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX guest_display_name_key ON public.guest USING btree (event_id, lower(display_name));


--
-- Name: guest_group_event_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_group_event_id_idx ON public.guest_group USING btree (event_id);


--
-- Name: guest_group_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_group_id_idx ON public.guest USING btree (group_id);


--
-- Name: guest_rsvp_event_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_rsvp_event_idx ON public.guest_rsvp USING btree (event_id);


--
-- Name: guest_rsvp_menu_item_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX guest_rsvp_menu_item_idx ON public.guest_rsvp USING btree (restaurant_id, menu_item_id);


--
-- Name: login_attempt_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX login_attempt_created_at_idx ON public.login_attempt USING btree (created_at);


--
-- Name: login_attempt_key_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX login_attempt_key_created_idx ON public.login_attempt USING btree (key_hash, created_at);


--
-- Name: menu_item_restaurant_name_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX menu_item_restaurant_name_key ON public.menu_item USING btree (restaurant_id, lower(name));


--
-- Name: order_item_event_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_item_event_id_idx ON public.order_item USING btree (event_id, id);


--
-- Name: order_item_guest_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_item_guest_id_idx ON public.order_item USING btree (guest_id);


--
-- Name: order_item_menu_item_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_item_menu_item_idx ON public.order_item USING btree (menu_item_id);


--
-- Name: order_item_table_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_item_table_id_idx ON public.order_item USING btree (table_id);


--
-- Name: order_piece_event_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_piece_event_id_idx ON public.order_piece USING btree (event_id);


--
-- Name: order_piece_guest_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX order_piece_guest_id_idx ON public.order_piece USING btree (guest_id);


--
-- Name: question_event_category_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX question_event_category_idx ON public.question USING btree (event_id, category);


--
-- Name: quiz_answer_event_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX quiz_answer_event_idx ON public.quiz_answer USING btree (event_id);


--
-- Name: quiz_answer_guest_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX quiz_answer_guest_idx ON public.quiz_answer USING btree (guest_id);


--
-- Name: restaurant_member_account_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX restaurant_member_account_id_idx ON public.restaurant_member USING btree (account_id);


--
-- Name: seat_assignment_event_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX seat_assignment_event_id_idx ON public.seat_assignment USING btree (event_id);


--
-- Name: seating_snapshot_event_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX seating_snapshot_event_id_idx ON public.seating_snapshot USING btree (event_id, id);


--
-- Name: seating_snapshot_room_snapshot_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX seating_snapshot_room_snapshot_id_idx ON public.seating_snapshot_room USING btree (snapshot_id);


--
-- Name: seating_snapshot_seat_guest_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX seating_snapshot_seat_guest_id_idx ON public.seating_snapshot_seat USING btree (guest_id);


--
-- Name: seating_snapshot_table_snapshot_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX seating_snapshot_table_snapshot_id_idx ON public.seating_snapshot_table USING btree (snapshot_id);


--
-- Name: seating_snapshot_table_table_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX seating_snapshot_table_table_id_idx ON public.seating_snapshot_table USING btree (table_id);


--
-- Name: staff_account_email_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX staff_account_email_key ON public.staff_account USING btree (email);


--
-- Name: staff_session_account_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_session_account_id_idx ON public.staff_session USING btree (account_id);


--
-- Name: staff_session_token_hash_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX staff_session_token_hash_key ON public.staff_session USING btree (token_hash);


--
-- Name: staff_token_account_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_token_account_id_idx ON public.staff_token USING btree (account_id);


--
-- Name: staff_token_created_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX staff_token_created_by_idx ON public.staff_token USING btree (created_by);


--
-- Name: staff_token_token_hash_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX staff_token_token_hash_key ON public.staff_token USING btree (token_hash);


--
-- Name: support_grant_account_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX support_grant_account_id_idx ON public.support_grant USING btree (account_id);


--
-- Name: support_grant_restaurant_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX support_grant_restaurant_id_idx ON public.support_grant USING btree (restaurant_id);


--
-- Name: support_log_restaurant_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX support_log_restaurant_id_idx ON public.support_log USING btree (restaurant_id, id DESC);


--
-- Name: tv_spotlight_event_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tv_spotlight_event_id_idx ON public.tv_spotlight USING btree (event_id, id DESC);


--
-- Name: venue_room_name_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX venue_room_name_key ON public.venue_room USING btree (event_id, lower(name));


--
-- Name: venue_table_name_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX venue_table_name_key ON public.venue_table USING btree (event_id, lower(name));


--
-- Name: venue_table_room_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX venue_table_room_id_idx ON public.venue_table USING btree (room_id);


--
-- Name: guest guest_dissolve_undersized_group; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER guest_dissolve_undersized_group AFTER DELETE OR UPDATE OF group_id ON public.guest FOR EACH ROW EXECUTE FUNCTION public.dissolve_undersized_guest_group();


--
-- Name: guest guest_erase_published; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER guest_erase_published BEFORE DELETE ON public.guest FOR EACH ROW EXECUTE FUNCTION public.guest_erase_published();


--
-- Name: guest guest_rsvp_absence_by_organizer; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER guest_rsvp_absence_by_organizer AFTER UPDATE OF is_absent ON public.guest FOR EACH ROW WHEN ((old.is_absent IS DISTINCT FROM new.is_absent)) EXECUTE FUNCTION public.guest_rsvp_absence_by_organizer();


--
-- Name: order_item order_item_fit_pieces; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER order_item_fit_pieces BEFORE UPDATE OF quantity ON public.order_item FOR EACH ROW WHEN ((new.quantity IS DISTINCT FROM old.quantity)) EXECUTE FUNCTION public.order_item_fit_pieces();


--
-- Name: quiz_question quiz_question_bump_run; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER quiz_question_bump_run AFTER INSERT OR DELETE ON public.quiz_question FOR EACH ROW EXECUTE FUNCTION public.quiz_question_bump_run();


--
-- Name: restaurant_member restaurant_member_team_links; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER restaurant_member_team_links AFTER INSERT ON public.restaurant_member FOR EACH ROW EXECUTE FUNCTION public.team_drop_team_links();


--
-- Name: seat_assignment seat_assignment_seat_in_range; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER seat_assignment_seat_in_range BEFORE INSERT OR UPDATE OF table_id, seat ON public.seat_assignment FOR EACH ROW EXECUTE FUNCTION public.check_seat_in_range();


--
-- Name: support_log support_log_append_only; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER support_log_append_only BEFORE DELETE OR UPDATE ON public.support_log FOR EACH ROW EXECUTE FUNCTION public.support_log_append_only();


--
-- Name: support_log support_log_no_truncate; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER support_log_no_truncate BEFORE TRUNCATE ON public.support_log FOR EACH STATEMENT EXECUTE FUNCTION public.support_log_append_only();


--
-- Name: venue_table venue_table_unseat_beyond_seat_count; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER venue_table_unseat_beyond_seat_count AFTER UPDATE OF seat_count ON public.venue_table FOR EACH ROW EXECUTE FUNCTION public.unseat_beyond_seat_count();


--
-- Name: ai_topic ai_topic_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_topic
    ADD CONSTRAINT ai_topic_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: ai_topic ai_topic_guest_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ai_topic
    ADD CONSTRAINT ai_topic_guest_id_fkey FOREIGN KEY (event_id, guest_id) REFERENCES public.guest(event_id, id) ON DELETE SET NULL (guest_id);


--
-- Name: drink_item drink_item_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.drink_item
    ADD CONSTRAINT drink_item_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: event_logo event_logo_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_logo
    ADD CONSTRAINT event_logo_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: event_menu_item event_menu_item_event_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_menu_item
    ADD CONSTRAINT event_menu_item_event_fkey FOREIGN KEY (event_id, restaurant_id) REFERENCES public.event(id, restaurant_id) ON DELETE CASCADE;


--
-- Name: event_menu_item event_menu_item_menu_item_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_menu_item
    ADD CONSTRAINT event_menu_item_menu_item_fkey FOREIGN KEY (restaurant_id, menu_item_id) REFERENCES public.menu_item(restaurant_id, id) ON DELETE CASCADE;


--
-- Name: event event_restaurant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event
    ADD CONSTRAINT event_restaurant_id_fkey FOREIGN KEY (restaurant_id) REFERENCES public.restaurant(id);


--
-- Name: event_rsvp_option event_rsvp_option_event_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_rsvp_option
    ADD CONSTRAINT event_rsvp_option_event_fkey FOREIGN KEY (event_id, restaurant_id) REFERENCES public.event(id, restaurant_id) ON DELETE CASCADE;


--
-- Name: event_rsvp_option event_rsvp_option_menu_item_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_rsvp_option
    ADD CONSTRAINT event_rsvp_option_menu_item_fkey FOREIGN KEY (restaurant_id, menu_item_id) REFERENCES public.menu_item(restaurant_id, id) ON DELETE CASCADE;


--
-- Name: event_waiter event_waiter_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_waiter
    ADD CONSTRAINT event_waiter_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.staff_account(id) ON DELETE SET NULL;


--
-- Name: event_waiter event_waiter_event_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.event_waiter
    ADD CONSTRAINT event_waiter_event_fkey FOREIGN KEY (event_id, restaurant_id) REFERENCES public.event(id, restaurant_id) ON DELETE CASCADE;


--
-- Name: guess guess_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guess
    ADD CONSTRAINT guess_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: guess guess_guest_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guess
    ADD CONSTRAINT guess_guest_id_fkey FOREIGN KEY (guest_id) REFERENCES public.guest(id) ON DELETE CASCADE;


--
-- Name: guest guest_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest
    ADD CONSTRAINT guest_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: guest_group guest_group_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_group
    ADD CONSTRAINT guest_group_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: guest guest_group_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest
    ADD CONSTRAINT guest_group_id_fkey FOREIGN KEY (event_id, group_id) REFERENCES public.guest_group(event_id, id) ON DELETE SET NULL (group_id);


--
-- Name: guest_rsvp guest_rsvp_event_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_rsvp
    ADD CONSTRAINT guest_rsvp_event_fkey FOREIGN KEY (event_id, restaurant_id) REFERENCES public.event(id, restaurant_id) ON DELETE CASCADE;


--
-- Name: guest_rsvp guest_rsvp_guest_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_rsvp
    ADD CONSTRAINT guest_rsvp_guest_fkey FOREIGN KEY (event_id, guest_id) REFERENCES public.guest(event_id, id) ON DELETE CASCADE;


--
-- Name: guest_rsvp guest_rsvp_menu_item_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.guest_rsvp
    ADD CONSTRAINT guest_rsvp_menu_item_fkey FOREIGN KEY (restaurant_id, menu_item_id) REFERENCES public.menu_item(restaurant_id, id) ON DELETE SET NULL (menu_item_id);


--
-- Name: menu_item menu_item_restaurant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.menu_item
    ADD CONSTRAINT menu_item_restaurant_id_fkey FOREIGN KEY (restaurant_id) REFERENCES public.restaurant(id) ON DELETE CASCADE;


--
-- Name: order_item order_item_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_item
    ADD CONSTRAINT order_item_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: order_item order_item_guest_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_item
    ADD CONSTRAINT order_item_guest_id_fkey FOREIGN KEY (event_id, guest_id) REFERENCES public.guest(event_id, id) ON DELETE SET NULL (guest_id);


--
-- Name: order_item order_item_menu_item_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_item
    ADD CONSTRAINT order_item_menu_item_id_fkey FOREIGN KEY (menu_item_id) REFERENCES public.menu_item(id) ON DELETE SET NULL;


--
-- Name: order_item order_item_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_item
    ADD CONSTRAINT order_item_table_id_fkey FOREIGN KEY (event_id, table_id) REFERENCES public.venue_table(event_id, id) ON DELETE SET NULL (table_id);


--
-- Name: order_piece order_piece_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_piece
    ADD CONSTRAINT order_piece_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: order_piece order_piece_guest_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_piece
    ADD CONSTRAINT order_piece_guest_id_fkey FOREIGN KEY (event_id, guest_id) REFERENCES public.guest(event_id, id) ON DELETE SET NULL (guest_id);


--
-- Name: order_piece order_piece_order_item_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.order_piece
    ADD CONSTRAINT order_piece_order_item_id_fkey FOREIGN KEY (event_id, order_item_id) REFERENCES public.order_item(event_id, id) ON DELETE CASCADE;


--
-- Name: question question_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.question
    ADD CONSTRAINT question_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: quiz_answer quiz_answer_guest_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_answer
    ADD CONSTRAINT quiz_answer_guest_fkey FOREIGN KEY (event_id, guest_id) REFERENCES public.guest(event_id, id) ON DELETE CASCADE;


--
-- Name: quiz_answer quiz_answer_question_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_answer
    ADD CONSTRAINT quiz_answer_question_fkey FOREIGN KEY (event_id, question_id) REFERENCES public.quiz_question(event_id, id) ON DELETE CASCADE;


--
-- Name: quiz_question quiz_question_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_question
    ADD CONSTRAINT quiz_question_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: quiz_run quiz_run_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_run
    ADD CONSTRAINT quiz_run_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: quiz_run quiz_run_question_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_run
    ADD CONSTRAINT quiz_run_question_fkey FOREIGN KEY (event_id, question_id) REFERENCES public.quiz_question(event_id, id) ON DELETE SET NULL (question_id);


--
-- Name: quiz_score quiz_score_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_score
    ADD CONSTRAINT quiz_score_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: quiz_score quiz_score_guest_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.quiz_score
    ADD CONSTRAINT quiz_score_guest_fkey FOREIGN KEY (event_id, guest_id) REFERENCES public.guest(event_id, id) ON DELETE CASCADE;


--
-- Name: restaurant_logo restaurant_logo_restaurant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.restaurant_logo
    ADD CONSTRAINT restaurant_logo_restaurant_id_fkey FOREIGN KEY (restaurant_id) REFERENCES public.restaurant(id) ON DELETE CASCADE;


--
-- Name: restaurant_member restaurant_member_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.restaurant_member
    ADD CONSTRAINT restaurant_member_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.staff_account(id) ON DELETE CASCADE;


--
-- Name: restaurant_member restaurant_member_restaurant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.restaurant_member
    ADD CONSTRAINT restaurant_member_restaurant_id_fkey FOREIGN KEY (restaurant_id) REFERENCES public.restaurant(id) ON DELETE CASCADE;


--
-- Name: seat_assignment seat_assignment_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seat_assignment
    ADD CONSTRAINT seat_assignment_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: seat_assignment seat_assignment_guest_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seat_assignment
    ADD CONSTRAINT seat_assignment_guest_id_fkey FOREIGN KEY (event_id, guest_id) REFERENCES public.guest(event_id, id) ON DELETE CASCADE;


--
-- Name: seat_assignment seat_assignment_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seat_assignment
    ADD CONSTRAINT seat_assignment_table_id_fkey FOREIGN KEY (event_id, table_id) REFERENCES public.venue_table(event_id, id) ON DELETE CASCADE;


--
-- Name: seating_snapshot seating_snapshot_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot
    ADD CONSTRAINT seating_snapshot_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: seating_snapshot_room seating_snapshot_room_snapshot_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_room
    ADD CONSTRAINT seating_snapshot_room_snapshot_id_fkey FOREIGN KEY (snapshot_id) REFERENCES public.seating_snapshot(id) ON DELETE CASCADE;


--
-- Name: seating_snapshot_seat seating_snapshot_seat_guest_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_seat
    ADD CONSTRAINT seating_snapshot_seat_guest_id_fkey FOREIGN KEY (guest_id) REFERENCES public.guest(id) ON DELETE SET NULL;


--
-- Name: seating_snapshot_seat seating_snapshot_seat_snapshot_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_seat
    ADD CONSTRAINT seating_snapshot_seat_snapshot_id_fkey FOREIGN KEY (snapshot_id) REFERENCES public.seating_snapshot(id) ON DELETE CASCADE;


--
-- Name: seating_snapshot_seat seating_snapshot_seat_snapshot_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_seat
    ADD CONSTRAINT seating_snapshot_seat_snapshot_table_id_fkey FOREIGN KEY (snapshot_table_id) REFERENCES public.seating_snapshot_table(id) ON DELETE CASCADE;


--
-- Name: seating_snapshot_table seating_snapshot_table_snapshot_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_table
    ADD CONSTRAINT seating_snapshot_table_snapshot_id_fkey FOREIGN KEY (snapshot_id) REFERENCES public.seating_snapshot(id) ON DELETE CASCADE;


--
-- Name: seating_snapshot_table seating_snapshot_table_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.seating_snapshot_table
    ADD CONSTRAINT seating_snapshot_table_table_id_fkey FOREIGN KEY (table_id) REFERENCES public.venue_table(id) ON DELETE SET NULL;


--
-- Name: staff_session staff_session_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_session
    ADD CONSTRAINT staff_session_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.staff_account(id) ON DELETE CASCADE;


--
-- Name: staff_token staff_token_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_token
    ADD CONSTRAINT staff_token_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.staff_account(id) ON DELETE CASCADE;


--
-- Name: staff_token staff_token_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.staff_token
    ADD CONSTRAINT staff_token_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.staff_account(id) ON DELETE SET NULL;


--
-- Name: support_grant support_grant_account_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_grant
    ADD CONSTRAINT support_grant_account_id_fkey FOREIGN KEY (account_id) REFERENCES public.staff_account(id) ON DELETE CASCADE;


--
-- Name: support_grant support_grant_restaurant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_grant
    ADD CONSTRAINT support_grant_restaurant_id_fkey FOREIGN KEY (restaurant_id) REFERENCES public.restaurant(id) ON DELETE CASCADE;


--
-- Name: support_grant support_grant_session_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_grant
    ADD CONSTRAINT support_grant_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.staff_session(id) ON DELETE CASCADE;


--
-- Name: support_log support_log_restaurant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.support_log
    ADD CONSTRAINT support_log_restaurant_id_fkey FOREIGN KEY (restaurant_id) REFERENCES public.restaurant(id) ON DELETE CASCADE;


--
-- Name: tv_spotlight tv_spotlight_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tv_spotlight
    ADD CONSTRAINT tv_spotlight_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: tv_spotlight tv_spotlight_guest_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tv_spotlight
    ADD CONSTRAINT tv_spotlight_guest_fkey FOREIGN KEY (event_id, guest_id) REFERENCES public.guest(event_id, id) ON DELETE CASCADE;


--
-- Name: venue_plan venue_plan_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_plan
    ADD CONSTRAINT venue_plan_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: venue_room venue_room_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_room
    ADD CONSTRAINT venue_room_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: venue_table venue_table_event_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_table
    ADD CONSTRAINT venue_table_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.event(id) ON DELETE CASCADE;


--
-- Name: venue_table venue_table_room_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.venue_table
    ADD CONSTRAINT venue_table_room_id_fkey FOREIGN KEY (event_id, room_id) REFERENCES public.venue_room(event_id, id) ON DELETE CASCADE;


--
-- Name: ai_topic; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.ai_topic ENABLE ROW LEVEL SECURITY;

--
-- Name: drink_item; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.drink_item ENABLE ROW LEVEL SECURITY;

--
-- Name: event; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.event ENABLE ROW LEVEL SECURITY;

--
-- Name: event_logo; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.event_logo ENABLE ROW LEVEL SECURITY;

--
-- Name: event_menu_item; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.event_menu_item ENABLE ROW LEVEL SECURITY;

--
-- Name: event_rsvp_option; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.event_rsvp_option ENABLE ROW LEVEL SECURITY;

--
-- Name: event_waiter; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.event_waiter ENABLE ROW LEVEL SECURITY;

--
-- Name: guess; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.guess ENABLE ROW LEVEL SECURITY;

--
-- Name: guest; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.guest ENABLE ROW LEVEL SECURITY;

--
-- Name: guest_group; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.guest_group ENABLE ROW LEVEL SECURITY;

--
-- Name: guest_rsvp; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.guest_rsvp ENABLE ROW LEVEL SECURITY;

--
-- Name: login_attempt; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.login_attempt ENABLE ROW LEVEL SECURITY;

--
-- Name: menu_item; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.menu_item ENABLE ROW LEVEL SECURITY;

--
-- Name: order_item; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.order_item ENABLE ROW LEVEL SECURITY;

--
-- Name: order_piece; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.order_piece ENABLE ROW LEVEL SECURITY;

--
-- Name: question; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.question ENABLE ROW LEVEL SECURITY;

--
-- Name: quiz_answer; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.quiz_answer ENABLE ROW LEVEL SECURITY;

--
-- Name: quiz_question; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.quiz_question ENABLE ROW LEVEL SECURITY;

--
-- Name: quiz_run; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.quiz_run ENABLE ROW LEVEL SECURITY;

--
-- Name: quiz_score; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.quiz_score ENABLE ROW LEVEL SECURITY;

--
-- Name: restaurant; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.restaurant ENABLE ROW LEVEL SECURITY;

--
-- Name: restaurant_logo; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.restaurant_logo ENABLE ROW LEVEL SECURITY;

--
-- Name: restaurant_member; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.restaurant_member ENABLE ROW LEVEL SECURITY;

--
-- Name: retention_sweep; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.retention_sweep ENABLE ROW LEVEL SECURITY;

--
-- Name: seat_assignment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.seat_assignment ENABLE ROW LEVEL SECURITY;

--
-- Name: seating_snapshot; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.seating_snapshot ENABLE ROW LEVEL SECURITY;

--
-- Name: seating_snapshot_room; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.seating_snapshot_room ENABLE ROW LEVEL SECURITY;

--
-- Name: seating_snapshot_seat; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.seating_snapshot_seat ENABLE ROW LEVEL SECURITY;

--
-- Name: seating_snapshot_table; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.seating_snapshot_table ENABLE ROW LEVEL SECURITY;

--
-- Name: staff_account; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.staff_account ENABLE ROW LEVEL SECURITY;

--
-- Name: staff_session; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.staff_session ENABLE ROW LEVEL SECURITY;

--
-- Name: staff_token; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.staff_token ENABLE ROW LEVEL SECURITY;

--
-- Name: support_grant; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.support_grant ENABLE ROW LEVEL SECURITY;

--
-- Name: support_log; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.support_log ENABLE ROW LEVEL SECURITY;

--
-- Name: tv_spotlight; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tv_spotlight ENABLE ROW LEVEL SECURITY;

--
-- Name: venue_plan; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.venue_plan ENABLE ROW LEVEL SECURITY;

--
-- Name: venue_room; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.venue_room ENABLE ROW LEVEL SECURITY;

--
-- Name: venue_table; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.venue_table ENABLE ROW LEVEL SECURITY;

--
-- PostgreSQL database dump complete
--


