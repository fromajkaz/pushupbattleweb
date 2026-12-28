-- PUSH BATTLE V5.1: preserve guest recovery across explicit leave and stale-session cleanup.
-- Run ONCE in Supabase SQL Editor after the existing V3/V4/V5 migrations.
-- This migration keeps the existing host RPC claim_push_battle_host_v4 unchanged.
-- It replaces claim_push_battle_guest_v5 with a version that uses the persistent
-- guest_token_hash in push_battle_rooms.

begin;

-- 1) Store the guest recovery hash with the room, not only with the temporary
--    heartbeat row. This is safe for the current model: at most one guest seat
--    exists per room.
alter table public.push_battle_rooms
  add column if not exists guest_token_hash text;

-- 2) Preserve hashes already present in active guest rows during migration.
update public.push_battle_rooms as r
   set guest_token_hash = coalesce(r.guest_token_hash, p.recovery_token_hash)
  from public.push_battle_room_players as p
 where p.room_code = r.room_code
   and p.seat = 2
   and p.recovery_token_hash is not null;

-- 3) Whenever any function deletes a guest heartbeat row (manual leave,
--    60-second cleanup, host reclaim, or guest transfer), copy its token hash
--    to the room row first. Do not overwrite an already-persisted room hash.
create or replace function public.persist_push_battle_guest_token_before_delete()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if old.seat = 2 and old.recovery_token_hash is not null then
    update public.push_battle_rooms as r
       set guest_token_hash = coalesce(r.guest_token_hash, old.recovery_token_hash)
     where r.room_code = old.room_code;
  end if;

  return old;
end;
$$;

revoke all on function public.persist_push_battle_guest_token_before_delete() from public;

 drop trigger if exists push_battle_preserve_guest_token_before_delete
   on public.push_battle_room_players;

create trigger push_battle_preserve_guest_token_before_delete
before delete on public.push_battle_room_players
for each row
execute function public.persist_push_battle_guest_token_before_delete();

-- 4) Keep the existing RPC name and return shape so the current React client
--    does not need a new Supabase API call.
create or replace function public.claim_push_battle_guest_v5(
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
set search_path = public, pg_temp
as $$
declare
  v_room_code text;
  v_token_hash text;
  v_stored_guest_hash text;
  v_target_count integer := 500;
  v_players_count integer := 0;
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

  -- Remove abandoned heartbeat rows. The BEFORE DELETE trigger preserves the
  -- guest recovery hash in push_battle_rooms before the temporary row disappears.
  delete from public.push_battle_room_players as rp
   where rp.room_code = v_room_code
     and rp.last_seen_at < now() - interval '60 seconds';

  -- A guest may enter/re-enter only while the host seat is active.
  if not exists (
    select 1
      from public.push_battle_room_players as hp
     where hp.room_code = v_room_code
       and hp.seat = 1
  ) then
    return query select false, null::smallint, 0, 'host_not_found'::text, null::integer;
    return;
  end if;

  select r.target_count, r.guest_token_hash
    into v_target_count, v_stored_guest_hash
    from public.push_battle_rooms as r
   where r.room_code = v_room_code;

  if not found then
    -- Backward compatibility for legacy rooms without a push_battle_rooms row.
    v_target_count := 500;
    v_stored_guest_hash := null;
  end if;

  v_token_hash := md5(p_guest_token);

  -- Backward compatibility: if this exact browser/player_id is already in seat 2,
  -- attach/refresh its token rather than treating it as a different participant.
  perform 1
    from public.push_battle_room_players as gp
   where gp.room_code = v_room_code
     and gp.player_id = p_player_id
     and gp.seat = 2
   for update;

  if found then
    update public.push_battle_room_players as gp
       set player_name = left(coalesce(nullif(trim(p_player_name), ''), 'Игрок'), 18),
           last_seen_at = now(),
           recovery_token_hash = v_token_hash
     where gp.room_code = v_room_code
       and gp.player_id = p_player_id
       and gp.seat = 2;
    v_reason := 'guest_rejoined';
  elsif v_stored_guest_hash = v_token_hash then
    -- The permanent room hash proves this is the previous guest, even if their
    -- heartbeat row was deleted by leave_push_battle_room or stale cleanup.
    delete from public.push_battle_room_players as gp
     where gp.room_code = v_room_code
       and gp.seat = 2;

    insert into public.push_battle_room_players (
      room_code, player_id, player_name, seat, last_seen_at, recovery_token_hash
    ) values (
      v_room_code,
      p_player_id,
      left(coalesce(nullif(trim(p_player_name), ''), 'Игрок'), 18),
      2,
      now(),
      v_token_hash
    );
    v_reason := 'guest_reclaimed';
  else
    -- A different guest may take an actually vacant seat. Their token becomes
    -- the new recovery credential for seat 2 in this room.
    if exists (
      select 1
        from public.push_battle_room_players as occupied
       where occupied.room_code = v_room_code
         and occupied.seat = 2
    ) then
      select count(*)::integer
        into v_players_count
        from public.push_battle_room_players as occupied
       where occupied.room_code = v_room_code;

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
      now(),
      v_token_hash
    );
    v_reason := 'guest_joined';
  end if;

  -- Make the room row the canonical location for the guest recovery hash.
  update public.push_battle_rooms as r
     set guest_token_hash = v_token_hash
   where r.room_code = v_room_code;

  select count(*)::integer
    into v_players_count
    from public.push_battle_room_players as cp
   where cp.room_code = v_room_code;

  return query select true, 2::smallint, v_players_count, v_reason, v_target_count;
end;
$$;

-- CREATE OR REPLACE preserves the existing function ACL. This notification asks
-- PostgREST to refresh its schema cache after the migration.
notify pgrst, 'reload schema';

commit;
