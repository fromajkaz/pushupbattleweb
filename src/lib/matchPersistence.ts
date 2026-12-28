import type { SupabaseClient } from '@supabase/supabase-js'
import type { PendingRepEvent } from './repQueue'

export type MatchStatus = 'waiting' | 'ready' | 'in_progress' | 'paused' | 'completed'

export type MatchSnapshot = {
  room_code: string
  match_id: string
  status: MatchStatus
  target_count: number
  host_score: number
  guest_score: number
  host_ready: boolean
  guest_ready: boolean
  host_name: string
  guest_name: string | null
  winner_seat: 1 | 2 | null
  winner_occurred_at: string | null
  version: number
  created_at: string
  started_at: string | null
  paused_at: string | null
  completed_at: string | null
  updated_at: string
  your_seat: 1 | 2
}

export type MatchAction = 'start' | 'pause' | 'resume'

export type RepResult = MatchSnapshot & {
  accepted: boolean
  duplicate: boolean
  counted?: boolean
  reason?: string
}

type RpcResult<T> = { data: T | null; error: { message: string } | null }

function unwrap<T>(result: RpcResult<T>, operation: string): T {
  if (result.error) throw new Error(`${operation}: ${result.error.message}`)
  if (result.data === null) throw new Error(`${operation}: сервер не вернул данные`)
  return result.data
}

export async function getOrCreateMatch(
  client: SupabaseClient,
  roomCode: string,
  playerId: string,
  recoveryToken: string,
): Promise<MatchSnapshot> {
  const result = await client.rpc('get_or_create_push_battle_match_v1', {
    p_room_code: roomCode,
    p_player_id: playerId,
    p_recovery_token: recoveryToken,
  }) as RpcResult<MatchSnapshot>
  return unwrap(result, 'Не удалось загрузить матч')
}

export async function setMatchReady(
  client: SupabaseClient,
  roomCode: string,
  playerId: string,
  recoveryToken: string,
  matchId: string,
  ready: boolean,
): Promise<MatchSnapshot> {
  const result = await client.rpc('set_push_battle_ready_v1', {
    p_room_code: roomCode,
    p_player_id: playerId,
    p_recovery_token: recoveryToken,
    p_match_id: matchId,
    p_ready: ready,
  }) as RpcResult<MatchSnapshot>
  return unwrap(result, 'Не удалось изменить готовность')
}

export async function setMatchAction(
  client: SupabaseClient,
  roomCode: string,
  playerId: string,
  recoveryToken: string,
  matchId: string,
  action: MatchAction,
): Promise<MatchSnapshot> {
  const result = await client.rpc('set_push_battle_match_action_v1', {
    p_room_code: roomCode,
    p_player_id: playerId,
    p_recovery_token: recoveryToken,
    p_match_id: matchId,
    p_action: action,
  }) as RpcResult<MatchSnapshot>
  return unwrap(result, 'Не удалось изменить состояние матча')
}

export async function recordMatchRep(
  client: SupabaseClient,
  event: PendingRepEvent,
  recoveryToken: string,
): Promise<RepResult> {
  const result = await client.rpc('record_push_battle_rep_v1', {
    p_room_code: event.room_code,
    p_player_id: event.player_id,
    p_recovery_token: recoveryToken,
    p_match_id: event.match_id,
    p_event_id: event.event_id,
    p_client_occurred_at: event.client_occurred_at,
  }) as RpcResult<RepResult>
  return unwrap(result, 'Не удалось сохранить повторение')
}

export async function heartbeatMatchSeat(
  client: SupabaseClient,
  roomCode: string,
  playerId: string,
  recoveryToken: string,
): Promise<boolean> {
  const result = await client.rpc('heartbeat_push_battle_room_v2', {
    p_room_code: roomCode,
    p_player_id: playerId,
    p_recovery_token: recoveryToken,
  }) as RpcResult<boolean>
  return unwrap(result, 'Не удалось обновить подключение')
}

export async function leaveMatchSeat(
  client: SupabaseClient,
  roomCode: string,
  playerId: string,
  recoveryToken: string,
): Promise<boolean> {
  const result = await client.rpc('leave_push_battle_room_v2', {
    p_room_code: roomCode,
    p_player_id: playerId,
    p_recovery_token: recoveryToken,
  }) as RpcResult<boolean>
  return unwrap(result, 'Не удалось покинуть комнату')
}
