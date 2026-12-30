-- PUSH BATTLE V5.2 — persistent current match and idempotent rep events
-- Prepared migration. Review it against the live V5.1 schema before execution.
-- Preconditions:
--   * V3/V4/V4 hotfix/V5/V5.1 are already installed.
--   * public.push_battle_rooms has host_token_hash, guest_token_hash, target_count.
--   * public.push_battle_room_players has player_id, seat, player_name, last_seen_at.
--   * Current browser uses anon/publishable key and host/guest recovery tokens.
--
-- This design stores ONLY ONE current match per room (not match history).
-- Creating a new match is allowed only after the current match is completed.
-- Deleting/replacing the current match cascades its event rows.

begin;

-- ---------------------------------------------------------------------------
-- 0. Preconditions: fail closed if this is not the expected V5.1 schema.
-- ---------------------------------------------------------------------------
do $preflight$
begin
  if to_regclass('public.push_battle_rooms') is null then
    raise exception 'PUSH BATTLE V5.2 preflight failed: public.push_battle_rooms is missing';
  end if;

  if to_regclass('public.push_battle_room_players') is null then
    raise exception 'PUSH BATTLE V5.2 preflight failed: public.push_battle_room_players is missing';
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'push_battle_rooms'
      and column_name = 'guest_token_hash'
  ) then
    raise exception 'PUSH BATTLE V5.2 preflight failed: guest_token_hash missing; verify V5.1 first';
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'push_battle_rooms'
      and column_name = 'host_token_hash'
  ) then
    raise exception 'PUSH BATTLE V5.2 preflight failed: host_token_hash missing';
  end if;

  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'push_battle_room_players'
      and column_name = 'recovery_token_hash'
  ) then
    raise exception 'PUSH BATTLE V5.2 preflight failed: player recovery_token_hash missing';
  end if;

  if (
    select count(*)
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'push_battle_rooms'
      and column_name in ('room_code', 'target_count')
  ) <> 2 then
    raise exception 'PUSH BATTLE V5.2 preflight failed: expected room_code/target_count columns missing';
  end if;

  if (
    select count(*)
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'push_battle_room_players'
      and column_name in ('room_code', 'player_id', 'player_name', 'seat', 'last_seen_at')
  ) <> 5 then
    raise exception 'PUSH BATTLE V5.2 preflight failed: required player columns missing';
  end if;
end;
$preflight$;

-- ---------------------------------------------------------------------------
-- 1. Private helper schema. It is not intended to be exposed through PostgREST.
-- ---------------------------------------------------------------------------
create schema if not exists push_battle_private;
revoke all on schema push_battle_private from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Secure guest admission V6. Unlike V5, this never rotates a guest token
--    merely because an untrusted player_id matches an existing row. Existing
--    guest recovery is proven by the persistent room-level token hash.
--    The V5 RPC is kept temporarily for old deployed clients and revoked only
--    after the V5.2 browser client has been deployed.
-- ---------------------------------------------------------------------------
create or replace function public.claim_push_battle_guest_v6(
  p_room_code text,
  p_player_id text,
  p_player_name text,
  p_guest_token text
)
returns table (
  allowed boolean,
  assigned_seat smallint,
  players_count integer,
  reason text,
  target_count integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_token_hash text;
  v_stored_guest_hash text;
  v_target_count integer := 500;
  v_players_count integer := 0;
  v_existing_player_id text;
  v_guest_row_found boolean := false;
  v_reason text := 'guest_joined';
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));

  if length(v_room_code) < 4 or length(v_room_code) > 8 then
    return query select false, null::smallint, 0, 'invalid_room_code'::text, null::integer;
    return;
  end if;
  if coalesce(length(p_player_id), 0) < 8 or length(p_player_id) > 80 then
    return query select false, null::smallint, 0, 'invalid_player_id'::text, null::integer;
    return;
  end if;
  if coalesce(length(p_guest_token), 0) < 32 or length(p_guest_token) > 128 then
    return query select false, null::smallint, 0, 'invalid_guest_token'::text, null::integer;
    return;
  end if;

  perform pg_advisory_xact_lock(hashtext(v_room_code)::bigint);

  -- Expire abandoned seat rows; V5.1 trigger preserves the existing token hash.
  delete from public.push_battle_room_players as rp
   where rp.room_code = v_room_code
     and rp.last_seen_at < pg_catalog.now() - interval '60 seconds';

  if not exists (
    select 1 from public.push_battle_room_players as hp
     where hp.room_code = v_room_code and hp.seat = 1
  ) then
    return query select false, null::smallint, 0, 'host_not_found'::text, null::integer;
    return;
  end if;

  select r.target_count, r.guest_token_hash
    into v_target_count, v_stored_guest_hash
    from public.push_battle_rooms as r
   where r.room_code = v_room_code;

  if not found then
    return query select false, null::smallint, 0, 'room_not_found'::text, null::integer;
    return;
  end if;

  v_token_hash := md5(p_guest_token);

  select gp.player_id
    into v_existing_player_id
    from public.push_battle_room_players as gp
   where gp.room_code = v_room_code and gp.seat = 2
   for update;
  v_guest_row_found := found;

  if v_stored_guest_hash is not null and v_stored_guest_hash = v_token_hash then
    -- The private token proves this is the previous guest, even on a new device.
    -- Reclaiming the same token evicts the former live row and transfers the seat.
    if v_guest_row_found and v_existing_player_id = p_player_id then
      update public.push_battle_room_players as gp
         set player_name = left(coalesce(nullif(trim(p_player_name), ''), 'Игрок'), 18),
             last_seen_at = pg_catalog.now(),
             recovery_token_hash = v_token_hash
       where gp.room_code = v_room_code and gp.seat = 2;
      v_reason := 'guest_rejoined';
    else
      delete from public.push_battle_room_players as gp
       where gp.room_code = v_room_code and gp.seat = 2;

      insert into public.push_battle_room_players (
        room_code, player_id, player_name, seat, last_seen_at, recovery_token_hash
      ) values (
        v_room_code,
        p_player_id,
        left(coalesce(nullif(trim(p_player_name), ''), 'Игрок'), 18),
        2,
        pg_catalog.now(),
        v_token_hash
      );
      v_reason := 'guest_reclaimed';
    end if;
  else
    -- A different guest may take seat 2 only when it is actually vacant.
    -- A matching player_id never overrides a live seat without the old token.
    if v_guest_row_found then
      select count(*)::integer
        into v_players_count
        from public.push_battle_room_players as rp
       where rp.room_code = v_room_code;

      return query select false, null::smallint, v_players_count, 'room_full'::text, v_target_count;
      return;
    end if;

    insert into public.push_battle_room_players (
      room_code, player_id, player_name, seat, last_seen_at, recovery_token_hash
    ) values (
      v_room_code,
      p_player_id,
      left(coalesce(nullif(trim(p_player_name), ''), 'Игрок'), 18),
      2,
      pg_catalog.now(),
      v_token_hash
    );
    v_reason := 'guest_joined';
  end if;

  update public.push_battle_rooms as r
     set guest_token_hash = v_token_hash
   where r.room_code = v_room_code;

  select count(*)::integer
    into v_players_count
    from public.push_battle_room_players as rp
   where rp.room_code = v_room_code;

  return query select true, 2::smallint, v_players_count, v_reason, v_target_count;
end;
$function$;

-- ---------------------------------------------------------------------------
-- 3. One current match per room. Recovery-token hashes snapshot the participants.
--    If a new guest token replaces the old token, get_or_create starts a clean
--    current match so the new opponent cannot inherit the previous guest score.
-- ---------------------------------------------------------------------------
create table public.push_battle_matches (
  room_code text primary key
    references public.push_battle_rooms(room_code) on delete cascade,
  match_id uuid not null unique default pg_catalog.gen_random_uuid(),
  status text not null default 'waiting'
    check (status in ('waiting', 'ready', 'in_progress', 'paused', 'completed')),
  target_count integer not null check (target_count between 5 and 2000),
  host_score integer not null default 0 check (host_score >= 0),
  guest_score integer not null default 0 check (guest_score >= 0),
  host_ready boolean not null default false,
  guest_ready boolean not null default false,
  host_name text not null default 'Игрок'
    check (char_length(host_name) between 1 and 18),
  guest_name text
    check (guest_name is null or char_length(guest_name) between 1 and 18),
  host_token_hash text not null,
  guest_token_hash text,
  winner_seat smallint check (winner_seat is null or winner_seat in (1, 2)),
  winner_occurred_at timestamptz,
  version bigint not null default 1 check (version > 0),
  created_at timestamptz not null default pg_catalog.now(),
  started_at timestamptz,
  paused_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz not null default pg_catalog.now(),
  constraint push_battle_matches_host_score_limit check (host_score <= target_count),
  constraint push_battle_matches_guest_score_limit check (guest_score <= target_count),
  constraint push_battle_matches_completed_fields check (
    (status = 'completed' and completed_at is not null and winner_seat is not null)
    or
    (status <> 'completed' and completed_at is null and winner_seat is null)
  ),
  constraint push_battle_matches_started_fields check (
    status not in ('in_progress', 'paused', 'completed') or started_at is not null
  ),
  constraint push_battle_matches_paused_fields check (
    status <> 'paused' or paused_at is not null
  )
);

-- Only accepted event IDs for the CURRENT match are kept. A new match deletes
-- the previous row and cascades its event log; this is not a match-history table.
create table public.push_battle_match_events (
  match_id uuid not null
    references public.push_battle_matches(match_id) on delete cascade,
  event_id uuid not null,
  seat smallint not null check (seat in (1, 2)),
  client_occurred_at timestamptz not null,
  accepted_at timestamptz not null default pg_catalog.now(),
  counted boolean not null,
  primary key (match_id, event_id)
);

create index push_battle_match_events_match_seat_idx
  on public.push_battle_match_events (match_id, seat, accepted_at);

alter table public.push_battle_matches enable row level security;
alter table public.push_battle_match_events enable row level security;

-- Browser clients must not read or write these tables directly. All access goes
-- through narrowly scoped token-checking RPC functions below.
revoke all on table public.push_battle_matches from public, anon, authenticated;
revoke all on table public.push_battle_match_events from public, anon, authenticated;

-- Stale heartbeat cleanup and recovery seat transfers do not change match status.
-- Only leave_push_battle_room_v2 (an explicit user action) pauses an active match.

-- ---------------------------------------------------------------------------
-- 4. Private helper: authenticate the current active seat using the same
--    high-entropy recovery token and MD5 hash convention as V4/V5/V5.1.
--    player_id alone is NOT accepted as authentication.
-- ---------------------------------------------------------------------------
create or replace function push_battle_private.authorize_player(
  p_room_code text,
  p_player_id text,
  p_recovery_token text
)
returns smallint
language plpgsql
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_host_hash text;
  v_guest_hash text;
  v_token_hash text;
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));

  if length(v_room_code) < 4 or length(v_room_code) > 8 then
    raise exception using errcode = '22023', message = 'invalid_room_code';
  end if;
  if coalesce(length(p_player_id), 0) < 8 or length(p_player_id) > 80 then
    raise exception using errcode = '22023', message = 'invalid_player_id';
  end if;
  if coalesce(length(p_recovery_token), 0) < 32 or length(p_recovery_token) > 128 then
    raise exception using errcode = '42501', message = 'invalid_recovery_token';
  end if;

  select rp.seat
    into v_seat
    from public.push_battle_room_players as rp
   where rp.room_code = v_room_code
     and rp.player_id = p_player_id;

  if not found then
    raise exception using errcode = '42501', message = 'participant_not_admitted';
  end if;

  select r.host_token_hash, r.guest_token_hash
    into v_host_hash, v_guest_hash
    from public.push_battle_rooms as r
   where r.room_code = v_room_code;

  if not found then
    raise exception using errcode = 'P0002', message = 'room_not_found';
  end if;

  v_token_hash := md5(p_recovery_token);

  if v_seat = 1 and v_token_hash is distinct from v_host_hash then
    raise exception using errcode = '42501', message = 'invalid_host_recovery_token';
  elsif v_seat = 2 and v_token_hash is distinct from v_guest_hash then
    raise exception using errcode = '42501', message = 'invalid_guest_recovery_token';
  elsif v_seat not in (1, 2) then
    raise exception using errcode = '42501', message = 'invalid_room_seat';
  end if;

  return v_seat;
end;
$function$;

revoke all on function push_battle_private.authorize_player(text, text, text)
  from public, anon, authenticated;

-- Private helper: return one trusted snapshot after validating the caller and
-- optionally requiring the exact match_id expected by a queued client event.
create or replace function push_battle_private.match_snapshot(
  p_room_code text,
  p_player_id text,
  p_recovery_token text,
  p_expected_match_id uuid default null
)
returns jsonb
language plpgsql
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_state jsonb;
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  v_seat := push_battle_private.authorize_player(v_room_code, p_player_id, p_recovery_token);

  select jsonb_build_object(
    'room_code', m.room_code,
    'match_id', m.match_id,
    'status', m.status,
    'target_count', m.target_count,
    'host_score', m.host_score,
    'guest_score', m.guest_score,
    'host_ready', m.host_ready,
    'guest_ready', m.guest_ready,
    'host_name', m.host_name,
    'guest_name', m.guest_name,
    'winner_seat', m.winner_seat,
    'winner_occurred_at', m.winner_occurred_at,
    'version', m.version,
    'created_at', m.created_at,
    'started_at', m.started_at,
    'paused_at', m.paused_at,
    'completed_at', m.completed_at,
    'updated_at', m.updated_at,
    'host_connected', exists (
      select 1 from public.push_battle_room_players as hp
       where hp.room_code = v_room_code and hp.seat = 1
         and hp.last_seen_at >= pg_catalog.now() - interval '60 seconds'
    ),
    'guest_connected', exists (
      select 1 from public.push_battle_room_players as gp
       where gp.room_code = v_room_code and gp.seat = 2
         and gp.last_seen_at >= pg_catalog.now() - interval '60 seconds'
    ),
    'your_seat', v_seat
  )
    into v_state
    from public.push_battle_matches as m
   where m.room_code = v_room_code
     and (p_expected_match_id is null or m.match_id = p_expected_match_id);

  if v_state is null then
    raise exception using errcode = 'P0002', message = 'match_not_found_or_replaced';
  end if;

  return v_state;
end;
$function$;

revoke all on function push_battle_private.match_snapshot(text, text, text, uuid)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Get the current match or create it once. Token-hash mismatch means a
--    participant was replaced, so the current match and its events are reset.
-- ---------------------------------------------------------------------------
create or replace function public.get_or_create_push_battle_match_v1(
  p_room_code text,
  p_player_id text,
  p_recovery_token text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_host_hash text;
  v_guest_hash text;
  v_target integer;
  v_host_name text;
  v_guest_name text;
  v_old_host_hash text;
  v_old_guest_hash text;
  v_old_target integer;
  v_old_host_name text;
  v_old_guest_name text;
  v_match_exists boolean;
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  perform pg_advisory_xact_lock(hashtext(v_room_code)::bigint);
  v_seat := push_battle_private.authorize_player(v_room_code, p_player_id, p_recovery_token);

  select r.host_token_hash, r.guest_token_hash, r.target_count
    into v_host_hash, v_guest_hash, v_target
    from public.push_battle_rooms as r
   where r.room_code = v_room_code;

  if not found then
    raise exception using errcode = 'P0002', message = 'room_not_found';
  end if;

  select
    coalesce((select rp.player_name from public.push_battle_room_players as rp
               where rp.room_code = v_room_code and rp.seat = 1), 'Игрок'),
    (select rp.player_name from public.push_battle_room_players as rp
      where rp.room_code = v_room_code and rp.seat = 2)
    into v_host_name, v_guest_name;

  select m.host_token_hash, m.guest_token_hash, m.target_count,
         m.host_name, m.guest_name
    into v_old_host_hash, v_old_guest_hash, v_old_target,
         v_old_host_name, v_old_guest_name
    from public.push_battle_matches as m
   where m.room_code = v_room_code
   for update;

  v_match_exists := found;

  if not v_match_exists
     or v_old_host_hash is distinct from v_host_hash
     or v_old_guest_hash is distinct from v_guest_hash
     or v_old_target is distinct from v_target then

    if v_match_exists then
      delete from public.push_battle_matches where room_code = v_room_code;
    end if;

    insert into public.push_battle_matches (
      room_code, status, target_count, host_name, guest_name,
      host_token_hash, guest_token_hash
    ) values (
      v_room_code, 'waiting', v_target, v_host_name, v_guest_name,
      v_host_hash, v_guest_hash
    );
  else
    update public.push_battle_matches as m
       set host_name = v_host_name,
           guest_name = coalesce(v_guest_name, m.guest_name),
           updated_at = case
             when m.host_name is distinct from v_host_name
               or (v_guest_name is not null and m.guest_name is distinct from v_guest_name)
             then pg_catalog.now() else m.updated_at end,
           version = m.version + case
             when m.host_name is distinct from v_host_name
               or (v_guest_name is not null and m.guest_name is distinct from v_guest_name)
             then 1 else 0 end
     where m.room_code = v_room_code;
  end if;

  return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, null);
end;
$function$;

-- ---------------------------------------------------------------------------
-- 6. Persist each participant's ready flag and derive waiting/ready status.
-- ---------------------------------------------------------------------------
create or replace function public.set_push_battle_ready_v1(
  p_room_code text,
  p_player_id text,
  p_recovery_token text,
  p_match_id uuid,
  p_ready boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_match_id uuid;
  v_status text;
  v_host_ready boolean;
  v_guest_ready boolean;
  v_host_present boolean;
  v_guest_present boolean;
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  v_seat := push_battle_private.authorize_player(v_room_code, p_player_id, p_recovery_token);
  -- Detect a replacement host/guest token before applying any state change.
  -- This can reset the one-current-match row and invalidate stale match IDs.
  perform public.get_or_create_push_battle_match_v1(p_room_code, p_player_id, p_recovery_token);

  select m.match_id, m.status, m.host_ready, m.guest_ready
    into v_match_id, v_status, v_host_ready, v_guest_ready
    from public.push_battle_matches as m
   where m.room_code = v_room_code
   for update;

  if not found or v_match_id is distinct from p_match_id then
    raise exception using errcode = 'P0002', message = 'match_not_found_or_replaced';
  end if;
  if v_status not in ('waiting', 'ready') then
    raise exception using errcode = 'P0001', message = 'ready_state_not_available';
  end if;

  if v_seat = 1 then
    v_host_ready := coalesce(p_ready, false);
  else
    v_guest_ready := coalesce(p_ready, false);
  end if;

  select
    exists (select 1 from public.push_battle_room_players p
             where p.room_code = v_room_code and p.seat = 1
               and p.last_seen_at >= pg_catalog.now() - interval '60 seconds'),
    exists (select 1 from public.push_battle_room_players p
             where p.room_code = v_room_code and p.seat = 2
               and p.last_seen_at >= pg_catalog.now() - interval '60 seconds')
    into v_host_present, v_guest_present;

  update public.push_battle_matches as m
     set host_ready = v_host_ready,
         guest_ready = v_guest_ready,
         status = case
           when v_host_ready and v_guest_ready and v_host_present and v_guest_present
             then 'ready' else 'waiting' end,
         version = m.version + 1,
         updated_at = pg_catalog.now()
   where m.room_code = v_room_code;

  return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, p_match_id)
    || jsonb_build_object('changed', true);
end;
$function$;

-- ---------------------------------------------------------------------------
-- 7. Start, pause, or resume. Start/resume are host-only; either participant
--    may pause. Both seats must have a fresh heartbeat for start/resume.
-- ---------------------------------------------------------------------------
create or replace function public.set_push_battle_match_action_v1(
  p_room_code text,
  p_player_id text,
  p_recovery_token text,
  p_match_id uuid,
  p_action text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_match_id uuid;
  v_status text;
  v_host_present boolean;
  v_guest_present boolean;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  v_seat := push_battle_private.authorize_player(v_room_code, p_player_id, p_recovery_token);

  if p_action is null or p_action not in ('start', 'pause', 'resume') then
    raise exception using errcode = '22023', message = 'invalid_match_action';
  end if;

  -- Detect a replacement host/guest token before applying any state change.
  -- This can reset the one-current-match row and invalidate stale match IDs.
  perform public.get_or_create_push_battle_match_v1(p_room_code, p_player_id, p_recovery_token);

  select m.match_id, m.status
    into v_match_id, v_status
    from public.push_battle_matches as m
   where m.room_code = v_room_code
   for update;

  if not found or v_match_id is distinct from p_match_id then
    raise exception using errcode = 'P0002', message = 'match_not_found_or_replaced';
  end if;

  if p_action = 'pause' then
    if v_status <> 'in_progress' then
      raise exception using errcode = 'P0001', message = 'match_is_not_in_progress';
    end if;

    update public.push_battle_matches
       set status = 'paused', paused_at = v_now,
           version = version + 1, updated_at = v_now
     where room_code = v_room_code;

  else
    if v_seat <> 1 then
      raise exception using errcode = '42501', message = 'host_only_action';
    end if;

    select
      exists (select 1 from public.push_battle_room_players p
               where p.room_code = v_room_code and p.seat = 1
                 and p.last_seen_at >= v_now - interval '60 seconds'),
      exists (select 1 from public.push_battle_room_players p
               where p.room_code = v_room_code and p.seat = 2
                 and p.last_seen_at >= v_now - interval '60 seconds')
      into v_host_present, v_guest_present;

    if not v_host_present or not v_guest_present then
      raise exception using errcode = 'P0001', message = 'both_players_must_be_connected';
    end if;

    if p_action = 'start' then
      if v_status <> 'ready' then
        raise exception using errcode = 'P0001', message = 'both_players_must_be_ready';
      end if;

      update public.push_battle_matches
         set status = 'in_progress',
             started_at = coalesce(started_at, v_now),
             version = version + 1, updated_at = v_now
       where room_code = v_room_code;

    elsif p_action = 'resume' then
      if v_status <> 'paused' then
        raise exception using errcode = 'P0001', message = 'match_is_not_paused';
      end if;

      update public.push_battle_matches
         set status = 'in_progress',
             version = version + 1, updated_at = v_now
       where room_code = v_room_code;
    end if;
  end if;

  return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, p_match_id)
    || jsonb_build_object('changed', true, 'action', p_action);
end;
$function$;

-- ---------------------------------------------------------------------------
-- 8. Record one rep as an idempotent event.
--    client_occurred_at lets a temporarily offline device replay reps that
--    happened before an explicit pause/completion. It is NOT anti-cheat proof:
--    the current product trusts friendly participants and has no device attestation.
-- ---------------------------------------------------------------------------
create or replace function public.record_push_battle_rep_v1(
  p_room_code text,
  p_player_id text,
  p_recovery_token text,
  p_match_id uuid,
  p_event_id uuid,
  p_client_occurred_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_match_id uuid;
  v_status text;
  v_target integer;
  v_host_score integer;
  v_guest_score integer;
  v_score integer;
  v_started_at timestamptz;
  v_paused_at timestamptz;
  v_completed_at timestamptz;
  v_winner_seat smallint;
  v_winner_occurred_at timestamptz;
  v_existing_seat smallint;
  v_existing_counted boolean;
  v_counted boolean;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  v_seat := push_battle_private.authorize_player(v_room_code, p_player_id, p_recovery_token);

  if p_event_id is null or p_client_occurred_at is null then
    raise exception using errcode = '22023', message = 'event_id_and_client_time_required';
  end if;

  -- Ensure the participant-token snapshot still matches the room before replaying events.
  perform public.get_or_create_push_battle_match_v1(p_room_code, p_player_id, p_recovery_token);

  select m.match_id, m.status, m.target_count, m.host_score, m.guest_score,
         m.started_at, m.paused_at, m.completed_at,
         m.winner_seat, m.winner_occurred_at
    into v_match_id, v_status, v_target, v_host_score, v_guest_score,
         v_started_at, v_paused_at, v_completed_at,
         v_winner_seat, v_winner_occurred_at
    from public.push_battle_matches as m
   where m.room_code = v_room_code
   for update;

  if not found or v_match_id is distinct from p_match_id then
    raise exception using errcode = 'P0002', message = 'match_not_found_or_replaced';
  end if;

  -- A retry of an already accepted event is safe even if the match is now paused
  -- or completed. Reusing the same event ID from the other seat is rejected.
  select e.seat, e.counted
    into v_existing_seat, v_existing_counted
    from public.push_battle_match_events as e
   where e.match_id = p_match_id
     and e.event_id = p_event_id;

  if found then
    if v_existing_seat <> v_seat then
      raise exception using errcode = '42501', message = 'event_id_belongs_to_another_seat';
    end if;

    return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, p_match_id)
      || jsonb_build_object('accepted', true, 'duplicate', true, 'counted', v_existing_counted);
  end if;

  if v_status not in ('in_progress', 'paused', 'completed') then
    return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, p_match_id)
      || jsonb_build_object('accepted', false, 'duplicate', false, 'reason', 'match_not_started');
  end if;

  if p_client_occurred_at < v_started_at - interval '3 minutes'
     or p_client_occurred_at > v_now + interval '30 seconds' then
    raise exception using errcode = '22023', message = 'event_time_out_of_range';
  end if;

  if v_status = 'paused'
     and (v_paused_at is null or p_client_occurred_at > v_paused_at + interval '5 seconds') then
    return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, p_match_id)
      || jsonb_build_object('accepted', false, 'duplicate', false, 'reason', 'event_after_pause');
  end if;

  if v_status = 'completed'
     and (v_completed_at is null or p_client_occurred_at > v_completed_at + interval '5 seconds') then
    return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, p_match_id)
      || jsonb_build_object('accepted', false, 'duplicate', false, 'reason', 'event_after_completion');
  end if;

  if v_seat = 1 then
    v_score := v_host_score;
  else
    v_score := v_guest_score;
  end if;

  v_counted := v_score < v_target;

  insert into public.push_battle_match_events (
    match_id, event_id, seat, client_occurred_at, counted
  ) values (
    p_match_id, p_event_id, v_seat, p_client_occurred_at, v_counted
  );

  if v_counted then
    if v_seat = 1 then
      v_host_score := v_host_score + 1;
    else
      v_guest_score := v_guest_score + 1;
    end if;

    if v_score + 1 >= v_target then
      if v_status <> 'completed' then
        v_status := 'completed';
        v_completed_at := v_now;
        v_winner_seat := v_seat;
        v_winner_occurred_at := p_client_occurred_at;
      elsif v_winner_occurred_at is null or p_client_occurred_at < v_winner_occurred_at then
        -- A buffered offline event can establish that the other player reached
        -- the target earlier. This uses client time and is intentionally not a
        -- strong anti-cheat guarantee.
        v_winner_seat := v_seat;
        v_winner_occurred_at := p_client_occurred_at;
      end if;
    end if;
  end if;

  update public.push_battle_matches as m
     set host_score = v_host_score,
         guest_score = v_guest_score,
         status = v_status,
         completed_at = v_completed_at,
         winner_seat = v_winner_seat,
         winner_occurred_at = v_winner_occurred_at,
         version = m.version + 1,
         updated_at = v_now
   where m.room_code = v_room_code;

  return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, p_match_id)
    || jsonb_build_object('accepted', true, 'duplicate', false, 'counted', v_counted);
end;
$function$;

-- ---------------------------------------------------------------------------
-- 9. Start the next match only after completion. This intentionally deletes the
--    previous current-match event log; no history feature is being introduced.
-- ---------------------------------------------------------------------------
create or replace function public.create_new_push_battle_match_v1(
  p_room_code text,
  p_player_id text,
  p_recovery_token text,
  p_match_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_current_match_id uuid;
  v_status text;
  v_host_hash text;
  v_guest_hash text;
  v_previous_guest_hash text;
  v_target integer;
  v_host_name text;
  v_guest_name text;
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  v_seat := push_battle_private.authorize_player(v_room_code, p_player_id, p_recovery_token);

  if v_seat <> 1 then
    raise exception using errcode = '42501', message = 'host_only_action';
  end if;

  -- Refuse a stale match ID after a participant has been replaced.
  perform public.get_or_create_push_battle_match_v1(p_room_code, p_player_id, p_recovery_token);

  select m.match_id, m.status, m.host_name, m.guest_name, m.guest_token_hash
    into v_current_match_id, v_status, v_host_name, v_guest_name, v_previous_guest_hash
    from public.push_battle_matches as m
   where m.room_code = v_room_code
   for update;

  if not found or v_current_match_id is distinct from p_match_id then
    raise exception using errcode = 'P0002', message = 'match_not_found_or_replaced';
  end if;
  if v_status <> 'completed' then
    raise exception using errcode = 'P0001', message = 'current_match_must_be_completed_first';
  end if;

  select r.host_token_hash, r.guest_token_hash, r.target_count
    into v_host_hash, v_guest_hash, v_target
    from public.push_battle_rooms as r
   where r.room_code = v_room_code;

  if not found then
    raise exception using errcode = 'P0002', message = 'room_not_found';
  end if;

  select coalesce((select p.player_name from public.push_battle_room_players p
                    where p.room_code = v_room_code and p.seat = 1), v_host_name),
         case when v_previous_guest_hash is distinct from v_guest_hash
           then (select p.player_name from public.push_battle_room_players p
                  where p.room_code = v_room_code and p.seat = 2)
           else coalesce((select p.player_name from public.push_battle_room_players p
                           where p.room_code = v_room_code and p.seat = 2), v_guest_name)
         end
    into v_host_name, v_guest_name;

  delete from public.push_battle_matches where room_code = v_room_code;

  insert into public.push_battle_matches (
    room_code, status, target_count, host_name, guest_name,
    host_token_hash, guest_token_hash
  ) values (
    v_room_code, 'waiting', v_target, v_host_name, v_guest_name,
    v_host_hash, v_guest_hash
  );

  return push_battle_private.match_snapshot(v_room_code, p_player_id, p_recovery_token, null);
end;
$function$;

-- ---------------------------------------------------------------------------
-- 10. Token-protected heartbeat/leave RPCs for the updated client.
--    Keep old heartbeat/leave signatures during the client rollout. They will be
--    revoked in a separate follow-up migration AFTER the new client is deployed.
-- ---------------------------------------------------------------------------
create or replace function public.heartbeat_push_battle_room_v2(
  p_room_code text,
  p_player_id text,
  p_recovery_token text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_updated integer;
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  perform pg_advisory_xact_lock(hashtext(v_room_code)::bigint);
  v_seat := push_battle_private.authorize_player(v_room_code, p_player_id, p_recovery_token);

  update public.push_battle_room_players
     set last_seen_at = pg_catalog.now()
   where room_code = v_room_code
     and player_id = p_player_id
     and seat = v_seat;

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$function$;

create or replace function public.leave_push_battle_room_v2(
  p_room_code text,
  p_player_id text,
  p_recovery_token text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_seat smallint;
  v_deleted integer;
begin
  v_room_code := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  perform pg_advisory_xact_lock(hashtext(v_room_code)::bigint);
  v_seat := push_battle_private.authorize_player(v_room_code, p_player_id, p_recovery_token);

  -- An explicit leave clears that seat's ready flag and pauses a live match.
  -- Heartbeat expiry never reaches this path, so closing a tab does not pause it.
  update public.push_battle_matches as m
     set host_ready = case when v_seat = 1 then false else m.host_ready end,
         guest_ready = case when v_seat = 2 then false else m.guest_ready end,
         status = case
           when m.status = 'in_progress' then 'paused'
           when m.status = 'paused' then 'paused'
           when m.status = 'completed' then 'completed'
           else 'waiting'
         end,
         paused_at = case
           when m.status = 'in_progress' then pg_catalog.clock_timestamp()
           else m.paused_at
         end,
         version = m.version + 1,
         updated_at = pg_catalog.clock_timestamp()
   where m.room_code = v_room_code;

  delete from public.push_battle_room_players
   where room_code = v_room_code
     and player_id = p_player_id
     and seat = v_seat;

  get diagnostics v_deleted = row_count;
  return v_deleted = 1;
end;
$function$;

-- ---------------------------------------------------------------------------
revoke all on function public.claim_push_battle_guest_v6(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.claim_push_battle_guest_v6(text, text, text, text) to anon;

-- 11. Execute privileges. These RPCs are intentionally callable by anon because
--     PUSH BATTLE has no Supabase Auth. The recovery token is the credential.
--     authenticated and PUBLIC receive no direct execute grant.
-- ---------------------------------------------------------------------------
revoke all on function public.get_or_create_push_battle_match_v1(text, text, text)
  from public, anon, authenticated;
grant execute on function public.get_or_create_push_battle_match_v1(text, text, text) to anon;

revoke all on function public.set_push_battle_ready_v1(text, text, text, uuid, boolean)
  from public, anon, authenticated;
grant execute on function public.set_push_battle_ready_v1(text, text, text, uuid, boolean) to anon;

revoke all on function public.set_push_battle_match_action_v1(text, text, text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.set_push_battle_match_action_v1(text, text, text, uuid, text) to anon;

revoke all on function public.record_push_battle_rep_v1(text, text, text, uuid, uuid, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_push_battle_rep_v1(text, text, text, uuid, uuid, timestamptz) to anon;

revoke all on function public.create_new_push_battle_match_v1(text, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.create_new_push_battle_match_v1(text, text, text, uuid) to anon;

revoke all on function public.heartbeat_push_battle_room_v2(text, text, text)
  from public, anon, authenticated;
grant execute on function public.heartbeat_push_battle_room_v2(text, text, text) to anon;

revoke all on function public.leave_push_battle_room_v2(text, text, text)
  from public, anon, authenticated;
grant execute on function public.leave_push_battle_room_v2(text, text, text) to anon;

-- Legacy join/heartbeat/leave RPC hardening is deliberately deferred until
-- the V5.2 browser client is deployed. Production may still run an older cached
-- client, so do not break those RPC signatures during the first rollout.
-- After deployment, a separate finalization migration can revoke the obsolete
-- join_push_battle_room and old token-less heartbeat/leave RPCs and restrict the
-- legacy RPC exposure after confirming that active clients use the V5.2 methods.

-- Keep current V4/V5 claims and legacy heartbeat/leave working for existing
-- clients during rollout, but limit them to the intended unauthenticated role.
revoke execute on function public.claim_push_battle_host_v4(text, text, text, text, integer)
  from public, authenticated;
grant execute on function public.claim_push_battle_host_v4(text, text, text, text, integer) to anon;

revoke execute on function public.claim_push_battle_guest_v5(text, text, text, text)
  from public, authenticated;
grant execute on function public.claim_push_battle_guest_v5(text, text, text, text) to anon;

revoke execute on function public.heartbeat_push_battle_room(text, text)
  from public, authenticated;
grant execute on function public.heartbeat_push_battle_room(text, text) to anon;

revoke execute on function public.leave_push_battle_room(text, text)
  from public, authenticated;
grant execute on function public.leave_push_battle_room(text, text) to anon;

notify pgrst, 'reload schema';

commit;
