-- PUSH BATTLE V5.3 — anonymous random matchmaking
-- A single 25-rep pool keeps the guest queue broad. Private invite rooms stay
-- on their existing host/guest flow and are not changed by this migration.

begin;

do $preflight$
begin
  if to_regclass('public.push_battle_rooms') is null
     or to_regclass('public.push_battle_room_players') is null then
    raise exception 'PUSH BATTLE V5.3 preflight failed: expected V5 room tables are missing';
  end if;

  if (
    select count(*)
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'push_battle_rooms'
       and column_name in ('room_code', 'host_token_hash', 'guest_token_hash', 'target_count')
  ) <> 4 then
    raise exception 'PUSH BATTLE V5.3 preflight failed: expected room columns are missing';
  end if;

  if (
    select count(*)
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'push_battle_room_players'
       and column_name in ('room_code', 'player_id', 'player_name', 'seat', 'last_seen_at', 'recovery_token_hash')
  ) <> 6 then
    raise exception 'PUSH BATTLE V5.3 preflight failed: expected player columns are missing';
  end if;
end;
$preflight$;

create table push_battle_private.matchmaking_queue (
  player_id text primary key
    check (pg_catalog.length(player_id) between 8 and 80),
  player_name text not null
    check (pg_catalog.char_length(player_name) between 1 and 18),
  recovery_token_hash text not null
    check (pg_catalog.char_length(recovery_token_hash) = 32),
  status text not null default 'searching'
    check (status in ('searching', 'matched')),
  room_code text
    references public.push_battle_rooms(room_code) on delete cascade,
  seat smallint,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  last_seen_at timestamptz not null default pg_catalog.clock_timestamp(),
  constraint matchmaking_queue_seat_check check (seat is null or seat in (1, 2)),
  constraint matchmaking_queue_state_fields check (
    (status = 'searching' and room_code is null and seat is null)
    or
    (status = 'matched' and room_code is not null and seat is not null and seat in (1, 2))
  )
);

alter table push_battle_private.matchmaking_queue enable row level security;
revoke all on table push_battle_private.matchmaking_queue from public, anon, authenticated;

create index matchmaking_queue_search_order_idx
  on push_battle_private.matchmaking_queue (created_at, player_id)
  where status = 'searching';

create index matchmaking_queue_last_seen_idx
  on push_battle_private.matchmaking_queue (last_seen_at);

create or replace function public.find_push_battle_opponent_v1(
  p_player_id text,
  p_player_name text,
  p_recovery_token text
)
returns table (
  state text,
  room_code text,
  seat smallint,
  target_count integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_target_count constant integer := 25;
  v_token_hash text;
  v_player_name text;
  v_self push_battle_private.matchmaking_queue%rowtype;
  v_other push_battle_private.matchmaking_queue%rowtype;
  v_room_code text;
  v_attempt integer := 0;
  v_host_player_id text;
  v_host_player_name text;
  v_host_token_hash text;
  v_guest_player_id text;
  v_guest_player_name text;
  v_guest_token_hash text;
  v_self_seat smallint;
begin
  if coalesce(pg_catalog.length(p_player_id), 0) < 8
     or pg_catalog.length(p_player_id) > 80 then
    raise exception using errcode = '22023', message = 'invalid_player_id';
  end if;
  if coalesce(pg_catalog.length(p_recovery_token), 0) < 32
     or pg_catalog.length(p_recovery_token) > 128 then
    raise exception using errcode = '22023', message = 'invalid_recovery_token';
  end if;

  v_token_hash := pg_catalog.md5(p_recovery_token);
  v_player_name := pg_catalog.left(
    coalesce(nullif(pg_catalog.btrim(p_player_name), ''), 'Игрок'),
    18
  );

  -- Serialize queue pairing so each searching player is assigned to one room.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('push-battle-random-matchmaking-v1', 0)
  );

  -- Searches expire after missed polling; completed assignments get a little
  -- longer to let both browsers claim their seats after a network hiccup.
  delete from push_battle_private.matchmaking_queue as q
   where (q.status = 'searching'
          and q.last_seen_at < pg_catalog.clock_timestamp() - interval '45 seconds')
      or (q.status = 'matched'
          and q.last_seen_at < pg_catalog.clock_timestamp() - interval '2 minutes');

  select q.*
    into v_self
    from push_battle_private.matchmaking_queue as q
   where q.player_id = p_player_id
   for update;

  if found then
    if v_self.recovery_token_hash is distinct from v_token_hash then
      raise exception using errcode = '42501', message = 'invalid_matchmaking_token';
    end if;

    if v_self.status = 'matched' then
      update push_battle_private.matchmaking_queue as q
         set last_seen_at = pg_catalog.clock_timestamp()
       where q.player_id = p_player_id;

      return query select 'matched'::text, v_self.room_code, v_self.seat, v_target_count;
      return;
    end if;

    update push_battle_private.matchmaking_queue as q
       set player_name = v_player_name,
           recovery_token_hash = v_token_hash,
           last_seen_at = pg_catalog.clock_timestamp()
     where q.player_id = p_player_id;
  else
    insert into push_battle_private.matchmaking_queue (
      player_id, player_name, recovery_token_hash, status
    ) values (
      p_player_id, v_player_name, v_token_hash, 'searching'
    );
  end if;

  -- Do not let one browser search while its same player_id still owns a live
  -- seat in another room. An explicit leave or a stale heartbeat frees it.
  if exists (
    select 1
      from public.push_battle_room_players as rp
     where rp.player_id = p_player_id
       and rp.last_seen_at >= pg_catalog.clock_timestamp() - interval '60 seconds'
  ) then
    delete from push_battle_private.matchmaking_queue as q
     where q.player_id = p_player_id and q.status = 'searching';
    return query select 'already_in_room'::text, null::text, null::smallint, v_target_count;
    return;
  end if;

  select q.*
    into v_other
    from push_battle_private.matchmaking_queue as q
   where q.status = 'searching'
     and q.player_id <> p_player_id
     and q.last_seen_at >= pg_catalog.clock_timestamp() - interval '45 seconds'
   order by q.created_at, q.player_id
   limit 1
   for update;

  if not found then
    return query select 'searching'::text, null::text, null::smallint, v_target_count;
    return;
  end if;

  select q.*
    into v_self
    from push_battle_private.matchmaking_queue as q
   where q.player_id = p_player_id;

  if v_self.created_at < v_other.created_at
     or (v_self.created_at = v_other.created_at and v_self.player_id < v_other.player_id) then
    v_host_player_id := v_self.player_id;
    v_host_player_name := v_self.player_name;
    v_host_token_hash := v_self.recovery_token_hash;
    v_guest_player_id := v_other.player_id;
    v_guest_player_name := v_other.player_name;
    v_guest_token_hash := v_other.recovery_token_hash;
    v_self_seat := 1;
  else
    v_host_player_id := v_other.player_id;
    v_host_player_name := v_other.player_name;
    v_host_token_hash := v_other.recovery_token_hash;
    v_guest_player_id := v_self.player_id;
    v_guest_player_name := v_self.player_name;
    v_guest_token_hash := v_self.recovery_token_hash;
    v_self_seat := 2;
  end if;

  -- The existing room claim RPCs use the same per-code advisory lock.
  loop
    v_attempt := v_attempt + 1;
    if v_attempt > 16 then
      raise exception using errcode = 'P0001', message = 'matchmaking_room_code_unavailable';
    end if;
    v_room_code := pg_catalog.upper(pg_catalog.substr(pg_catalog.md5(pg_catalog.gen_random_uuid()::text), 1, 6));
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(v_room_code)::bigint);
    exit when not exists (
      select 1 from public.push_battle_rooms as r where r.room_code = v_room_code
    );
  end loop;

  insert into public.push_battle_rooms (
    room_code, host_token_hash, guest_token_hash, target_count
  ) values (
    v_room_code, v_host_token_hash, v_guest_token_hash, v_target_count
  );

  insert into public.push_battle_room_players (
    room_code, player_id, player_name, seat, last_seen_at, recovery_token_hash
  ) values
    (v_room_code, v_host_player_id, v_host_player_name, 1, pg_catalog.clock_timestamp(), v_host_token_hash),
    (v_room_code, v_guest_player_id, v_guest_player_name, 2, pg_catalog.clock_timestamp(), v_guest_token_hash);

  update push_battle_private.matchmaking_queue as q
     set status = 'matched',
         room_code = v_room_code,
         seat = case when q.player_id = v_host_player_id then 1 else 2 end,
         last_seen_at = pg_catalog.clock_timestamp()
   where q.player_id in (v_host_player_id, v_guest_player_id);

  return query select 'matched'::text, v_room_code, v_self_seat, v_target_count;
end;
$function$;

create or replace function public.cancel_push_battle_search_v1(
  p_player_id text,
  p_recovery_token text
)
returns table (
  state text,
  room_code text,
  seat smallint,
  target_count integer
)
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_self push_battle_private.matchmaking_queue%rowtype;
  v_token_hash text;
begin
  if coalesce(pg_catalog.length(p_player_id), 0) < 8
     or pg_catalog.length(p_player_id) > 80 then
    raise exception using errcode = '22023', message = 'invalid_player_id';
  end if;
  if coalesce(pg_catalog.length(p_recovery_token), 0) < 32
     or pg_catalog.length(p_recovery_token) > 128 then
    raise exception using errcode = '22023', message = 'invalid_recovery_token';
  end if;

  v_token_hash := pg_catalog.md5(p_recovery_token);
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('push-battle-random-matchmaking-v1', 0)
  );

  select q.*
    into v_self
    from push_battle_private.matchmaking_queue as q
   where q.player_id = p_player_id
   for update;

  if not found then
    return query select 'cancelled'::text, null::text, null::smallint, 25;
    return;
  end if;
  if v_self.recovery_token_hash is distinct from v_token_hash then
    raise exception using errcode = '42501', message = 'invalid_matchmaking_token';
  end if;
  if v_self.status = 'matched' then
    update push_battle_private.matchmaking_queue as q
       set last_seen_at = pg_catalog.clock_timestamp()
     where q.player_id = p_player_id;
    return query select 'matched'::text, v_self.room_code, v_self.seat, 25;
    return;
  end if;

  delete from push_battle_private.matchmaking_queue as q
   where q.player_id = p_player_id;
  return query select 'cancelled'::text, null::text, null::smallint, 25;
end;
$function$;

create or replace function public.finish_push_battle_matchmaking_v1(
  p_player_id text,
  p_room_code text,
  p_recovery_token text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room_code text;
  v_token_hash text;
  v_deleted integer;
begin
  if coalesce(pg_catalog.length(p_player_id), 0) < 8
     or pg_catalog.length(p_player_id) > 80 then
    return false;
  end if;
  if coalesce(pg_catalog.length(p_recovery_token), 0) < 32
     or pg_catalog.length(p_recovery_token) > 128 then
    return false;
  end if;

  v_room_code := pg_catalog.upper(pg_catalog.regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  v_token_hash := pg_catalog.md5(p_recovery_token);
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('push-battle-random-matchmaking-v1', 0)
  );

  delete from push_battle_private.matchmaking_queue as q
   where q.player_id = p_player_id
     and q.status = 'matched'
     and q.room_code = v_room_code
     and q.recovery_token_hash = v_token_hash;
  get diagnostics v_deleted = row_count;
  return v_deleted = 1;
end;
$function$;

revoke all on function public.find_push_battle_opponent_v1(text, text, text)
  from public, anon, authenticated;
grant execute on function public.find_push_battle_opponent_v1(text, text, text) to anon;

revoke all on function public.cancel_push_battle_search_v1(text, text)
  from public, anon, authenticated;
grant execute on function public.cancel_push_battle_search_v1(text, text) to anon;

revoke all on function public.finish_push_battle_matchmaking_v1(text, text, text)
  from public, anon, authenticated;
grant execute on function public.finish_push_battle_matchmaking_v1(text, text, text) to anon;

notify pgrst, 'reload schema';

commit;
