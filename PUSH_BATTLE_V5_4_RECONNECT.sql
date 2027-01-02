-- Recover a vacant seat without replacing a new opponent or taking over a
-- device that opened the private transfer link. Reuse the V5.2 room lock.
create or replace function public.restore_push_battle_seat_v1(
  p_room_code text,
  p_player_id text,
  p_recovery_token text,
  p_player_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_room text := upper(regexp_replace(coalesce(p_room_code, ''), '[^A-Z0-9]', '', 'g'));
  v_hash text := md5(p_recovery_token);
  v_seat smallint;
begin
  if length(v_room) not between 4 and 8
     or coalesce(length(p_player_id), 0) not between 8 and 80
     or coalesce(length(p_recovery_token), 0) not between 32 and 128 then
    return jsonb_build_object('reason', 'invalid');
  end if;

  perform pg_advisory_xact_lock(hashtext(v_room)::bigint);
  select case when r.host_token_hash = v_hash then 1
              when r.guest_token_hash = v_hash then 2 end
    into v_seat
    from public.push_battle_rooms r
    join public.push_battle_matches m on m.room_code = r.room_code
   where r.room_code = v_room
     and m.host_token_hash = r.host_token_hash
     and m.guest_token_hash is not distinct from r.guest_token_hash;
  if v_seat is null then
    return jsonb_build_object('reason', 'invalid');
  end if;

  if exists (select 1 from public.push_battle_room_players p
              where p.room_code = v_room and p.seat = v_seat and p.player_id <> p_player_id) then
    return jsonb_build_object('reason', 'moved');
  end if;
  if exists (select 1 from public.push_battle_room_players p
              where p.room_code = v_room and p.player_id = p_player_id and p.seat <> v_seat) then
    return jsonb_build_object('reason', 'invalid');
  end if;

  update public.push_battle_room_players
     set last_seen_at = now()
   where room_code = v_room and seat = v_seat and player_id = p_player_id;
  if not found then
    insert into public.push_battle_room_players
      (room_code, player_id, seat, player_name, last_seen_at, recovery_token_hash)
    values (v_room, p_player_id, v_seat, left(coalesce(nullif(trim(p_player_name), ''), 'Player'), 18), now(), v_hash);
  end if;
  return push_battle_private.match_snapshot(v_room, p_player_id, p_recovery_token, null);
end;
$function$;

revoke all on function public.restore_push_battle_seat_v1(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.restore_push_battle_seat_v1(text, text, text, text) to anon;
