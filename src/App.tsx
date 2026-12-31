import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, Camera, Check, Copy, Dumbbell, LoaderCircle, Pause,
  Download, LockKeyhole, Play, RefreshCw, Share2, ShieldCheck, Trophy, Users, VideoOff,
  Wifi, WifiOff, SwitchCamera,
} from 'lucide-react'
import type { PoseLandmarker } from '@mediapipe/tasks-vision'
import { createPoseLandmarker, PushupRepCounter } from './lib/poseCounter'
import { isSupabaseConfigured, supabase, type BattleChannel, type PlayerState } from './lib/supabase'
import { clearRepEventsForRoom, enqueueRepEvent, getRepEventsForRoom, removeRepEvent } from './lib/repOutbox'

type View = 'home' | 'join' | 'room' | 'full' | 'matchmaking'
type RemotePlayer = PlayerState | null
type MatchStatus = 'waiting' | 'ready' | 'in_progress' | 'paused' | 'completed'
type MatchmakingResult = {
  state: 'searching' | 'matched' | 'cancelled' | 'already_in_room'
  room_code: string | null
  seat: number | null
  target_count: number
}
type MatchSnapshot = {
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
  host_connected: boolean
  guest_connected: boolean
  winner_seat: number | null
  version: number
  your_seat: number
}

const asSnapshot = (value: unknown): MatchSnapshot | null => {
  const row = Array.isArray(value) ? value[0] : value
  if (!row || typeof row !== 'object' || !('match_id' in row)) return null
  return row as MatchSnapshot
}

const asMatchmakingResult = (value: unknown): MatchmakingResult | null => {
  const row = Array.isArray(value) ? value[0] : value
  if (!row || typeof row !== 'object' || !('state' in row)) return null
  return row as MatchmakingResult
}

const DEFAULT_TARGET = 500
const MIN_TARGET = 5
const MAX_TARGET = 2000

// A persistent ID lets the same browser reclaim its seat after a tab is closed.
// Different devices/browsers receive different IDs. Each participant also has
// a separate high-entropy recovery token for transferring their own seat.
const makeId = () => {
  const existing = localStorage.getItem('push-battle-player-id') || sessionStorage.getItem('push-battle-player-id')
  if (existing) {
    localStorage.setItem('push-battle-player-id', existing)
    return existing
  }
  const id = crypto.randomUUID()
  localStorage.setItem('push-battle-player-id', id)
  return id
}

const getInviteCode = () => new URLSearchParams(window.location.search).get('room')?.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || ''

const getChallengeTarget = () => {
  const params = new URLSearchParams(window.location.search)
  if (params.get('challenge') !== '1' || params.has('room')) return null
  const target = Number(params.get('target') || DEFAULT_TARGET)
  if (!Number.isFinite(target)) return DEFAULT_TARGET
  return Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.trunc(target)))
}

const getHostRecoveryToken = (roomCode: string) => {
  if (!roomCode) return ''
  const fromUrl = new URLSearchParams(window.location.search).get('host') || ''
  return fromUrl || localStorage.getItem(`push-battle-host-token:${roomCode}`) || ''
}

const getGuestRecoveryToken = (roomCode: string) => {
  if (!roomCode) return ''
  const params = new URLSearchParams(window.location.search)
  const urlRoom = (params.get('room') || '').toUpperCase()
  const fromUrl = urlRoom === roomCode ? (params.get('guest') || '') : ''
  return fromUrl || localStorage.getItem(`push-battle-guest-token:${roomCode}`) || ''
}

const getLastStoredRoomCode = () => {
  const saved = (localStorage.getItem('push-battle-last-room-code') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
  if (saved) return saved
  for (let index = localStorage.length - 1; index >= 0; index -= 1) {
    const key = localStorage.key(index) || ''
    const prefix = key.startsWith('push-battle-host-token:')
      ? 'push-battle-host-token:'
      : key.startsWith('push-battle-guest-token:')
        ? 'push-battle-guest-token:'
        : ''
    if (prefix) {
      const code = key.slice(prefix.length).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
      if (code) return code
    }
  }
  return ''
}

const makeRecoveryToken = () => `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, '')
const makeRoomCode = () => Math.random().toString(36).slice(2, 8).toUpperCase()
const cleanName = (name: string) => name.trim().slice(0, 18) || 'Игрок'

export default function App() {
  const playerId = useMemo(makeId, [])
  const initialInviteCode = useMemo(getInviteCode, [])
  const initialChallengeTarget = useMemo(getChallengeTarget, [])
  const initialHostToken = useMemo(() => getHostRecoveryToken(initialInviteCode), [initialInviteCode])
  const initialGuestToken = useMemo(() => getGuestRecoveryToken(initialInviteCode), [initialInviteCode])
  const savedName = localStorage.getItem('push-battle-name') || ''
  const initialMatchmakingToken = localStorage.getItem('push-battle-matchmaking-token') || ''
  const [view, setView] = useState<View>(() => initialInviteCode
    ? (savedName.trim() ? 'room' : 'join')
    : initialMatchmakingToken && savedName.trim() ? 'matchmaking' : 'home')
  const [playerName, setPlayerName] = useState(savedName)
  const [roomInput, setRoomInput] = useState(initialInviteCode)
  const [lastRoomCode, setLastRoomCode] = useState(getLastStoredRoomCode)
  const [matchmakingToken, setMatchmakingToken] = useState(initialMatchmakingToken)
  const [matchmakingError, setMatchmakingError] = useState('')
  const [matchmakingRetry, setMatchmakingRetry] = useState(0)
  const [matchmakingCancelling, setMatchmakingCancelling] = useState(false)
  const [challengeTarget, setChallengeTarget] = useState<number | null>(initialChallengeTarget)
  const [targetInput, setTargetInput] = useState(String(initialChallengeTarget ?? DEFAULT_TARGET))
  const [matchTarget, setMatchTarget] = useState(DEFAULT_TARGET)
  const [roomCode, setRoomCode] = useState(initialInviteCode && savedName.trim() ? initialInviteCode : '')
  const [hostToken, setHostToken] = useState(initialHostToken)
  const [guestToken, setGuestToken] = useState(initialGuestToken)
  const [isHost, setIsHost] = useState(Boolean(initialHostToken || (!initialGuestToken && initialInviteCode && (sessionStorage.getItem(`push-battle-host:${initialInviteCode}`) === '1' || localStorage.getItem(`push-battle-host:${initialInviteCode}`) === '1'))))
  const [roomAdmitted, setRoomAdmitted] = useState(false)
  const [remote, setRemote] = useState<RemotePlayer>(null)
  const [remoteName, setRemoteName] = useState('')
  const [localReady, setLocalReady] = useState(false)
  const [remoteReady, setRemoteReady] = useState(false)
  const [matchStatus, setMatchStatus] = useState<MatchStatus>('waiting')
  const [matchId, setMatchId] = useState('')
  const [staleOutboxCount, setStaleOutboxCount] = useState(0)
  const [localScore, setLocalScore] = useState(0)
  const [remoteScore, setRemoteScore] = useState(0)
  const [connection, setConnection] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle')
  const [message, setMessage] = useState('')
  const [copied, setCopied] = useState(false)
  const [recoveryCopied, setRecoveryCopied] = useState(false)
  const channelRef = useRef<BattleChannel | null>(null)
  const matchmakingCancelRequestedRef = useRef(false)
  const matchmakingPollRef = useRef<Promise<void> | null>(null)
  const matchmakingTimeoutRef = useRef<number | null>(null)
  const matchTargetRef = useRef(matchTarget)
  const matchIdRef = useRef('')
  const localScoreRef = useRef(0)
  const repAppendRef = useRef<Promise<void>>(Promise.resolve())
  const flushInFlightRef = useRef<Promise<void> | null>(null)
  const syncMatchRef = useRef<() => Promise<MatchSnapshot | null>>(async () => null)
  const flushOutboxRef = useRef<() => Promise<void>>(async () => undefined)

  const started = matchStatus === 'in_progress' || matchStatus === 'paused' || matchStatus === 'completed'
  const isLive = matchStatus === 'in_progress'
  const displayName = cleanName(playerName)

  useEffect(() => { matchTargetRef.current = matchTarget }, [matchTarget])

  useEffect(() => {
    if (!roomCode || isHost || guestToken) return
    const token = makeRecoveryToken()
    localStorage.setItem(`push-battle-guest-token:${roomCode}`, token)
    setGuestToken(token)
  }, [roomCode, isHost, guestToken])

  useEffect(() => {
    if (roomCode && !isHost && guestToken) localStorage.setItem(`push-battle-guest-token:${roomCode}`, guestToken)
  }, [roomCode, isHost, guestToken])

  useEffect(() => {
    if (!roomCode) return
    localStorage.setItem('push-battle-last-room-code', roomCode)
    setLastRoomCode(roomCode)
  }, [roomCode])

  // Remove private bearer tokens from the address bar after reading them.
  useEffect(() => {
    if (!roomCode) return
    const params = new URLSearchParams(window.location.search)
    if (params.has('host') || params.has('guest')) window.history.replaceState({}, '', `${window.location.pathname}?room=${roomCode}`)
  }, [roomCode])

  // The invitation link is public to share with the opponent. Each participant
  // also has a private recovery link with their own bearer token; never share it.
  const shareUrl = roomCode ? `${window.location.origin}${window.location.pathname}?room=${roomCode}` : ''
  const recoveryUrl = roomCode
    ? isHost && hostToken
      ? `${window.location.origin}${window.location.pathname}?room=${roomCode}&host=${encodeURIComponent(hostToken)}`
      : !isHost && guestToken
        ? `${window.location.origin}${window.location.pathname}?room=${roomCode}&guest=${encodeURIComponent(guestToken)}`
        : ''
    : ''

  const broadcast = useCallback(async (event: string, payload: Record<string, unknown> = {}) => {
    const channel = channelRef.current
    if (channel) await channel.send({ type: 'broadcast', event, payload })
  }, [])

  const applySnapshot = useCallback((snapshot: MatchSnapshot, pendingCount = 0) => {
    const nextTarget = Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.trunc(snapshot.target_count || DEFAULT_TARGET)))
    const localServerScore = snapshot.your_seat === 1 ? snapshot.host_score : snapshot.guest_score
    const opponentServerScore = snapshot.your_seat === 1 ? snapshot.guest_score : snapshot.host_score
    const localReadyValue = snapshot.your_seat === 1 ? snapshot.host_ready : snapshot.guest_ready
    const opponentReadyValue = snapshot.your_seat === 1 ? snapshot.guest_ready : snapshot.host_ready
    const opponentName = snapshot.your_seat === 1 ? snapshot.guest_name : snapshot.host_name
    const opponentConnected = snapshot.your_seat === 1 ? snapshot.guest_connected : snapshot.host_connected

    matchIdRef.current = snapshot.match_id
    localScoreRef.current = Math.min(nextTarget, localServerScore + pendingCount)
    setMatchId(snapshot.match_id)
    setMatchStatus(snapshot.status)
    setMatchTarget(nextTarget)
    matchTargetRef.current = nextTarget
    setLocalScore(localScoreRef.current)
    setRemoteScore(opponentServerScore)
    setLocalReady(localReadyValue)
    setRemoteReady(opponentConnected && opponentReadyValue)
    setRemote(opponentConnected && opponentName ? {
      playerId: `seat-${snapshot.your_seat === 1 ? 2 : 1}`,
      name: opponentName,
      score: opponentServerScore,
      ready: opponentReadyValue,
      target: nextTarget,
      isHost: snapshot.your_seat === 2,
      updatedAt: Date.now(),
    } : null)
    if (opponentName) setRemoteName(opponentName)
  }, [])

  const syncMatch = useCallback(async (): Promise<MatchSnapshot | null> => {
    if (!supabase || !roomCode) return null
    const token = isHost ? hostToken : guestToken
    const { data, error } = await supabase.rpc('get_or_create_push_battle_match_v1', {
      p_room_code: roomCode,
      p_player_id: playerId,
      p_recovery_token: token,
    })
    const snapshot = !error ? asSnapshot(data) : null
    if (!snapshot) {
      if (error) setMessage(`Не удалось прочитать сохранённый матч: ${error.message}`)
      return null
    }

    try {
      const events = await getRepEventsForRoom(roomCode)
      const stale = events.filter((event) => event.playerId === playerId && event.matchId !== snapshot.match_id)
      const pending = events.filter((event) => event.playerId === playerId && event.matchId === snapshot.match_id)
      setStaleOutboxCount(stale.length)
      applySnapshot(snapshot, pending.length)
      if (stale.length) setMessage(`В локальной очереди осталось ${stale.length} отжиманий для предыдущего раунда. Их нельзя перенести автоматически.`)
    } catch (error) {
      applySnapshot(snapshot)
      setMessage(error instanceof Error ? error.message : 'Не удалось прочитать локальную очередь повторений.')
    }
    return snapshot
  }, [applySnapshot, guestToken, hostToken, isHost, playerId, roomCode])

  useEffect(() => { syncMatchRef.current = syncMatch }, [syncMatch])

  const flushOutbox = useCallback(() => {
    if (flushInFlightRef.current) return flushInFlightRef.current
    const run = async () => {
      if (!supabase || !roomCode || !matchId || !roomAdmitted || connection !== 'connected') return
      let acceptedAny = false
      try {
        const events = await getRepEventsForRoom(roomCode)
        const stale = events.filter((event) => event.playerId === playerId && event.matchId !== matchId)
        const current = events.filter((event) => event.playerId === playerId && event.matchId === matchId)
        setStaleOutboxCount(stale.length)
        for (const event of current) {
          const { data, error } = await supabase.rpc('record_push_battle_rep_v1', {
            p_room_code: roomCode,
            p_player_id: playerId,
            p_recovery_token: isHost ? hostToken : guestToken,
            p_match_id: event.matchId,
            p_event_id: event.eventId,
            p_client_occurred_at: event.clientOccurredAt,
          })
          if (error) {
            setMessage('Не удалось отправить часть счёта. Очередь сохранена на этом устройстве и будет отправлена при следующем подключении.')
            return
          }
          const result = data as { accepted?: boolean; reason?: string } | null
          await removeRepEvent(event.eventId)
          if (result?.accepted) acceptedAny = true
          else setMessage(`Одно отжимание не засчитано сервером (${result?.reason || 'проверь состояние матча'}).`)
        }
        const snapshot = await syncMatchRef.current()
        if (acceptedAny && snapshot) await broadcast('match_updated', { matchId: snapshot.match_id, version: snapshot.version })
      } catch (error) {
        setMessage(error instanceof Error ? `Очередь повторений сохранена локально: ${error.message}` : 'Очередь повторений сохранена локально.')
      }
    }
    const running = run().finally(() => {
      if (flushInFlightRef.current === running) flushInFlightRef.current = null
    })
    flushInFlightRef.current = running
    return running
  }, [broadcast, connection, guestToken, hostToken, isHost, matchId, playerId, roomAdmitted, roomCode])

  useEffect(() => { flushOutboxRef.current = flushOutbox }, [flushOutbox])

  const recordLocalRep = useCallback(() => {
    const queuedSession = {
      roomCode,
      matchId: matchIdRef.current,
      status: matchStatus,
      target: matchTargetRef.current,
      eventId: crypto.randomUUID(),
      clientOccurredAt: new Date().toISOString(),
    }
    const task = repAppendRef.current.then(async () => {
      if (!queuedSession.roomCode || !queuedSession.matchId || queuedSession.status !== 'in_progress') return
      const previousScore = localScoreRef.current
      if (previousScore >= queuedSession.target) return
      const event = {
        eventId: queuedSession.eventId,
        roomCode: queuedSession.roomCode,
        matchId: queuedSession.matchId,
        playerId,
        clientOccurredAt: queuedSession.clientOccurredAt,
      }
      try {
        await enqueueRepEvent(event)
      } catch (error) {
        setMessage(error instanceof Error ? `Не удалось сохранить повторение локально: ${error.message}` : 'Не удалось сохранить повторение локально.')
        return
      }
      if (matchIdRef.current !== event.matchId || roomCode !== event.roomCode) {
        setStaleOutboxCount((count) => count + 1)
        setMessage('Раунд сменился до отправки повторения. Оно осталось в локальной очереди для ручной очистки.')
        return
      }
      const nextScore = Math.min(queuedSession.target, previousScore + 1)
      localScoreRef.current = nextScore
      setLocalScore(nextScore)
      void flushOutboxRef.current()
    })
    repAppendRef.current = task.catch(() => undefined)
    return task
  }, [matchStatus, playerId, roomCode])

  const enterRoom = (code: string, host: boolean, requestedTarget = DEFAULT_TARGET, recoveryToken?: string) => {
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    if (!normalized) return
    if (!playerName.trim()) {
      setMessage('Сначала введи своё имя.')
      return
    }
    localStorage.setItem('push-battle-last-room-code', normalized)
    setLastRoomCode(normalized)
    localStorage.setItem('push-battle-name', cleanName(playerName))
    const target = host ? Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.trunc(requestedTarget))) : DEFAULT_TARGET
    const token = host ? (recoveryToken || localStorage.getItem(`push-battle-host-token:${normalized}`) || makeRecoveryToken()) : ''
    const nextGuestToken = host ? '' : (recoveryToken || getGuestRecoveryToken(normalized) || makeRecoveryToken())
    if (host && token) localStorage.setItem(`push-battle-host-token:${normalized}`, token)
    if (!host && nextGuestToken) localStorage.setItem(`push-battle-guest-token:${normalized}`, nextGuestToken)
    setHostToken(token)
    setGuestToken(nextGuestToken)
    setRoomCode(normalized)
    setIsHost(host)
    if (host) {
      sessionStorage.setItem(`push-battle-host:${normalized}`, '1')
      localStorage.setItem(`push-battle-host:${normalized}`, '1')
    } else {
      sessionStorage.removeItem(`push-battle-host:${normalized}`)
      localStorage.removeItem(`push-battle-host:${normalized}`)
    }
    setRoomAdmitted(false)
    matchIdRef.current = ''
    localScoreRef.current = 0
    setMatchId('')
    setMatchStatus('waiting')
    matchTargetRef.current = target
    setMatchTarget(target)
    setRemote(null)
    setRemoteName('')
    setRemoteReady(false)
    setLocalReady(false)
    setLocalScore(0)
    setRemoteScore(0)
    setChallengeTarget(null)
    setView('room')
    window.history.replaceState({}, '', `${window.location.pathname}?room=${normalized}`)
  }

  // A saved host or guest recovery token restores the same guest room on this browser.
  const enterRoomByCode = () => {
    const normalized = roomInput.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    if (!normalized) return
    const savedHostToken = localStorage.getItem(`push-battle-host-token:${normalized}`) || ''
    if (savedHostToken) enterRoom(normalized, true, DEFAULT_TARGET, savedHostToken)
    else enterRoom(normalized, false)
  }

  const returnToLastRoom = () => {
    const normalized = lastRoomCode.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    if (!normalized) return
    const savedHostToken = localStorage.getItem(`push-battle-host-token:${normalized}`) || ''
    const savedGuestToken = localStorage.getItem(`push-battle-guest-token:${normalized}`) || ''
    if (savedHostToken) enterRoom(normalized, true, DEFAULT_TARGET, savedHostToken)
    else if (savedGuestToken) enterRoom(normalized, false, DEFAULT_TARGET, savedGuestToken)
    else {
      setRoomInput(normalized)
      setMessage('На этом устройстве не найден ключ доступа к этому лобби. Попроси личную ссылку восстановления.')
    }
  }

  const startRandomMatchmaking = () => {
    if (!playerName.trim()) {
      setMessage('Сначала введи своё имя.')
      return
    }
    if (!supabase) {
      setMessage('Поиск соперника пока недоступен: Supabase не настроен.')
      return
    }

    const token = localStorage.getItem('push-battle-matchmaking-token') || makeRecoveryToken()
    matchmakingCancelRequestedRef.current = false
    localStorage.setItem('push-battle-matchmaking-token', token)
    localStorage.setItem('push-battle-name', cleanName(playerName))
    setMatchmakingToken(token)
    setMatchmakingError('')
    setMessage('')
    setView('matchmaking')
  }

  const cancelRandomMatchmaking = async () => {
    matchmakingCancelRequestedRef.current = true
    if (matchmakingTimeoutRef.current !== null) {
      window.clearTimeout(matchmakingTimeoutRef.current)
      matchmakingTimeoutRef.current = null
    }
    try {
      await matchmakingPollRef.current
    } catch {
      // The cancellation RPC below still removes the queue entry after a poll failure.
    }

    if (!supabase || !matchmakingToken) {
      localStorage.removeItem('push-battle-matchmaking-token')
      setMatchmakingToken('')
      setView('home')
      return
    }

    setMatchmakingCancelling(true)
    try {
      const { data, error } = await supabase.rpc('cancel_push_battle_search_v1', {
        p_player_id: playerId,
        p_recovery_token: matchmakingToken,
      })
      if (error) {
        matchmakingCancelRequestedRef.current = false
        setMatchmakingError(`Не удалось отменить поиск. ${error.message}`)
        return
      }

      const result = asMatchmakingResult(data)
      if (result?.state === 'matched' && result.room_code && result.seat) {
        enterRoom(result.room_code, result.seat === 1, result.target_count, matchmakingToken)
        return
      }

      localStorage.removeItem('push-battle-matchmaking-token')
      setMatchmakingToken('')
      setMatchmakingError('')
      setView('home')
      window.history.replaceState({}, '', window.location.pathname)
    } finally {
      setMatchmakingCancelling(false)
    }
  }

  useEffect(() => {
    if (view !== 'matchmaking' || !matchmakingToken || !supabase) return

    let cancelled = false
    let timeoutId: number | undefined
    const client = supabase

    const pollForOpponent = async () => {
      const { data, error } = await client.rpc('find_push_battle_opponent_v1', {
        p_player_id: playerId,
        p_player_name: cleanName(playerName),
        p_recovery_token: matchmakingToken,
      })
      if (cancelled) return
      if (error) {
        if (!matchmakingCancelRequestedRef.current) setMatchmakingError(`Поиск прервался. ${error.message}`)
        return
      }
      if (matchmakingCancelRequestedRef.current) return

      const result = asMatchmakingResult(data)
      if (!result) {
        setMatchmakingError('Не удалось получить состояние поиска. Попробуй ещё раз.')
        return
      }
      if (result.state === 'already_in_room') {
        localStorage.removeItem('push-battle-matchmaking-token')
        setMatchmakingToken('')
        setMessage('Сначала выйди из текущего лобби, потом ищи случайного соперника.')
        setView('home')
        return
      }
      if (result.state === 'matched' && result.room_code && result.seat) {
        setMatchmakingError('')
        enterRoom(result.room_code, result.seat === 1, result.target_count, matchmakingToken)
        return
      }

      timeoutId = window.setTimeout(() => {
        matchmakingTimeoutRef.current = null
        const request = pollForOpponent()
        matchmakingPollRef.current = request
        const clearRequest = () => {
          if (matchmakingPollRef.current === request) matchmakingPollRef.current = null
        }
        void request.then(clearRequest, (error) => {
          if (!cancelled && !matchmakingCancelRequestedRef.current) {
            setMatchmakingError(error instanceof Error ? `Поиск прервался. ${error.message}` : 'Поиск прервался из-за ошибки сети.')
          }
          clearRequest()
        })
      }, 2000)
      matchmakingTimeoutRef.current = timeoutId
    }

    const firstRequest = pollForOpponent()
    matchmakingPollRef.current = firstRequest
    const clearFirstRequest = () => {
      if (matchmakingPollRef.current === firstRequest) matchmakingPollRef.current = null
    }
    void firstRequest.then(clearFirstRequest, (error) => {
      if (!cancelled && !matchmakingCancelRequestedRef.current) {
        setMatchmakingError(error instanceof Error ? `Поиск прервался. ${error.message}` : 'Поиск прервался из-за ошибки сети.')
      }
      clearFirstRequest()
    })
    return () => {
      cancelled = true
      if (timeoutId !== undefined) window.clearTimeout(timeoutId)
      if (matchmakingTimeoutRef.current === timeoutId) matchmakingTimeoutRef.current = null
    }
  }, [view, matchmakingToken, playerId, playerName, matchmakingRetry])

  useEffect(() => {
    if (!roomCode || (!isHost && !guestToken)) return
    if (!supabase) {
      setConnection('error')
      setMessage('Supabase не настроен. Добавь URL и Publishable Key в переменные окружения.')
      return
    }

    const client = supabase
    let channel: BattleChannel | null = null
    let cancelled = false
    let reserved = false
    const token = isHost ? hostToken : guestToken

    setConnection('connecting')
    setRoomAdmitted(false)
    setMessage('')

    const setupRoom = async () => {
      const { data, error } = isHost && hostToken
        ? await client.rpc('claim_push_battle_host_v4', {
            p_room_code: roomCode,
            p_player_id: playerId,
            p_player_name: cleanName(playerName),
            p_host_token: hostToken,
            p_target_count: matchTargetRef.current,
          })
        : await client.rpc('claim_push_battle_guest_v6', {
            p_room_code: roomCode,
            p_player_id: playerId,
            p_player_name: cleanName(playerName),
            p_guest_token: guestToken,
          })

      if (cancelled) {
        const lateAdmission = (Array.isArray(data) ? data[0] : data) as { allowed?: boolean } | null
        if (!error && lateAdmission?.allowed) await client.rpc('leave_push_battle_room_v2', { p_room_code: roomCode, p_player_id: playerId, p_recovery_token: token })
        return
      }
      if (error) {
        setConnection('error')
        setMessage(`Не удалось войти в комнату. Проверь, что миграция PUSH BATTLE V5.2 выполнена в Supabase. Детали: ${error.message}`)
        return
      }

      const admission = (Array.isArray(data) ? data[0] : data) as { allowed?: boolean } | null
      if (!admission?.allowed) {
        setRoomAdmitted(false)
        setConnection('error')
        setView('full')
        return
      }
      reserved = true

      if (localStorage.getItem('push-battle-matchmaking-token') === token) {
        void client.rpc('finish_push_battle_matchmaking_v1', {
          p_player_id: playerId,
          p_room_code: roomCode,
          p_recovery_token: token,
        }).then(() => {
          if (localStorage.getItem('push-battle-matchmaking-token') === token) {
            localStorage.removeItem('push-battle-matchmaking-token')
            setMatchmakingToken((current) => current === token ? '' : current)
          }
        }, () => {
          if (localStorage.getItem('push-battle-matchmaking-token') === token) {
            localStorage.removeItem('push-battle-matchmaking-token')
            setMatchmakingToken((current) => current === token ? '' : current)
          }
        })
      }

      const initialSnapshotResult = await client.rpc('get_or_create_push_battle_match_v1', {
        p_room_code: roomCode,
        p_player_id: playerId,
        p_recovery_token: token,
      })
      const initialSnapshot = !initialSnapshotResult.error ? asSnapshot(initialSnapshotResult.data) : null
      if (!initialSnapshot) {
        setConnection('error')
        setMessage(`Не удалось загрузить сохранённый матч. Проверь SQL-миграцию V5.2. ${initialSnapshotResult.error?.message || ''}`)
        return
      }

      try {
        const events = await getRepEventsForRoom(roomCode)
        const stale = events.filter((event) => event.playerId === playerId && event.matchId !== initialSnapshot.match_id)
        const pending = events.filter((event) => event.playerId === playerId && event.matchId === initialSnapshot.match_id)
        setStaleOutboxCount(stale.length)
        applySnapshot(initialSnapshot, pending.length)
        if (stale.length) setMessage(`Есть ${stale.length} повторений для прошлого раунда. Их можно удалить после проверки.`)
      } catch (error) {
        applySnapshot(initialSnapshot)
        setMessage(error instanceof Error ? error.message : 'Не удалось открыть локальную очередь повторений.')
      }

      if (cancelled) return
      if (isHost && hostToken) localStorage.setItem(`push-battle-host-token:${roomCode}`, hostToken)
      setRoomAdmitted(true)
      setView('room')
      channel = client.channel(`push-battle:${roomCode}`, { config: { broadcast: { self: false }, private: false } })
      channelRef.current = channel
      channel
        .on('broadcast', { event: 'match_updated' }, () => { void syncMatchRef.current() })
        .on('broadcast', { event: 'hello' }, () => { void channel?.send({ type: 'broadcast', event: 'match_updated', payload: {} }) })
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            setConnection('connected')
            void channel?.send({ type: 'broadcast', event: 'hello', payload: {} })
            void channel?.send({ type: 'broadcast', event: 'match_updated', payload: { matchId: initialSnapshot.match_id } })
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            setConnection('error')
          }
        })
    }

    void setupRoom()
    return () => {
      cancelled = true
      if (channel) {
        if (channelRef.current === channel) channelRef.current = null
        void client.removeChannel(channel)
      }
      if (reserved) void client.rpc('leave_push_battle_room_v2', { p_room_code: roomCode, p_player_id: playerId, p_recovery_token: token })
    }
  }, [applySnapshot, roomCode, playerId, playerName, isHost, hostToken, guestToken])

  useEffect(() => {
    if (!roomCode || !roomAdmitted || !supabase) return
    const client = supabase
    const token = isHost ? hostToken : guestToken
    let heartbeatInFlight = false
    const heartbeat = window.setInterval(async () => {
      if (heartbeatInFlight) return
      heartbeatInFlight = true
      try {
        const { data, error } = await client.rpc('heartbeat_push_battle_room_v2', {
          p_room_code: roomCode,
          p_player_id: playerId,
          p_recovery_token: token,
        })
        if (!error && data === false) {
          setRoomAdmitted(false)
          setConnection('error')
          setMessage('Эта комната уже открыта на другом устройстве. Это подключение больше не управляет матчем.')
          const activeChannel = channelRef.current
          channelRef.current = null
          if (activeChannel) void client.removeChannel(activeChannel)
          setView('full')
        } else if (!error) {
          await syncMatchRef.current()
          await flushOutboxRef.current()
        }
      } finally {
        heartbeatInFlight = false
      }
    }, 8000)
    return () => window.clearInterval(heartbeat)
  }, [roomCode, roomAdmitted, playerId, isHost, hostToken, guestToken])

  useEffect(() => {
    if (roomAdmitted && connection === 'connected' && matchId) void flushOutbox()
  }, [roomAdmitted, connection, matchId, flushOutbox])

  const toggleReady = async () => {
    if (!supabase || !roomAdmitted || !matchId) return
    const { error } = await supabase.rpc('set_push_battle_ready_v1', {
      p_room_code: roomCode,
      p_player_id: playerId,
      p_recovery_token: isHost ? hostToken : guestToken,
      p_match_id: matchId,
      p_ready: !localReady,
    })
    if (error) { setMessage(`Не удалось сохранить готовность: ${error.message}`); return }
    await syncMatchRef.current()
    await broadcast('match_updated', { matchId })
  }

  const runMatchAction = async (action: 'start' | 'pause' | 'resume') => {
    if (!supabase || !roomAdmitted || !matchId) return
    const { error } = await supabase.rpc('set_push_battle_match_action_v1', {
      p_room_code: roomCode,
      p_player_id: playerId,
      p_recovery_token: isHost ? hostToken : guestToken,
      p_match_id: matchId,
      p_action: action,
    })
    if (error) { setMessage(`Не удалось изменить матч: ${error.message}`); return }
    await syncMatchRef.current()
    await broadcast('match_updated', { matchId, action })
  }

  const createNewMatch = async () => {
    if (!supabase || !isHost || !roomAdmitted || !matchId) return
    const { error } = await supabase.rpc('create_new_push_battle_match_v1', {
      p_room_code: roomCode,
      p_player_id: playerId,
      p_recovery_token: hostToken,
      p_match_id: matchId,
    })
    if (error) { setMessage(`Новый раунд не создан: ${error.message}`); return }
    await syncMatchRef.current()
    await broadcast('match_updated', { action: 'new_match' })
  }

  const clearStaleOutbox = async () => {
    try {
      await clearRepEventsForRoom(roomCode, matchId)
      setStaleOutboxCount(0)
      setMessage('Устаревшая локальная очередь очищена.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Не удалось очистить локальную очередь.')
    }
  }

  const leaveRoom = () => {
    setView('home')
    setRoomCode('')
    setRoomAdmitted(false)
    setRemote(null)
    setRemoteName('')
    setConnection('idle')
    setMatchStatus('waiting')
    setMatchId('')
    matchIdRef.current = ''
    setLocalReady(false)
    window.history.replaceState({}, '', window.location.pathname)
  }

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      setMessage('Не удалось скопировать ссылку. Можно отправить код комнаты вручную: ' + roomCode)
    }
  }

  const copyRecoveryLink = async () => {
    if (!recoveryUrl) return
    try {
      await navigator.clipboard.writeText(recoveryUrl)
      setRecoveryCopied(true)
      window.setTimeout(() => setRecoveryCopied(false), 1800)
    } catch {
      setMessage('Не удалось скопировать личную ссылку переноса. Открой её вручную на другом устройстве: ' + recoveryUrl)
    }
  }

  if (view === 'matchmaking') {
    return (
      <main className="page-shell home-shell">
        <header className="brand-row">
          <div className="brand-mark"><Dumbbell size={20} /></div>
          <span>PUSH<span className="brand-light">BATTLE</span></span>
          <span className="beta-pill">MATCH</span>
        </header>
        <section className="matchmaking-card">
          <div className="matchmaking-loader"><LoaderCircle className="spin" size={28}/></div>
          <div className="eyebrow"><span className="live-dot"/> СЛУЧАЙНЫЙ СОПЕРНИК · ДО 25</div>
          <h1>Ищем<br/><span>соперника.</span></h1>
          <p className="hero-copy">{displayName}, ищем первого свободного игрока. Как только найдём — откроем лобби автоматически.</p>
          <div className="matchmaking-target"><span>ЦЕЛЬ ДЛЯ КАЖДОГО</span><strong>25</strong></div>
          {(matchmakingError || !supabase) && <p className="inline-message">{matchmakingError || 'Поиск недоступен: Supabase не настроен.'}</p>}
          {matchmakingError && <button className="secondary-button full-width" onClick={() => { setMatchmakingError(''); setMatchmakingRetry((value) => value + 1) }}>Повторить поиск</button>}
          <button className="secondary-button full-width matchmaking-cancel" onClick={() => { void cancelRandomMatchmaking() }} disabled={matchmakingCancelling}>
            {matchmakingCancelling ? 'Отменяем…' : 'Отменить поиск'}
          </button>
        </section>
        <footer className="footer-note">Можно отменить поиск в любой момент.</footer>
      </main>
    )
  }

  if (view === 'join') {
    return (
      <main className="page-shell home-shell">
        <header className="brand-row">
          <div className="brand-mark"><Dumbbell size={20} /></div>
          <span>PUSH<span className="brand-light">BATTLE</span></span>
          <span className="beta-pill">INVITE</span>
        </header>
        <section className="setup-card invite-join-card">
          <div className="eyebrow"><Users size={15}/> ТЕБЯ ПРИГЛАСИЛИ В СОРЕВНОВАНИЕ</div>
          <h1 className="invite-title">Войти в<br/><span>лобби.</span></h1>
          <p className="hero-copy">Ссылка уже содержит код комнаты. Введи имя — и сразу попадёшь к сопернику.</p>
          <label className="field-label" htmlFor="invite-player-name">ТВОЁ ИМЯ</label>
          <input id="invite-player-name" className="text-input" value={playerName} onChange={(e) => setPlayerName(e.target.value)} placeholder="Например, Алекс" maxLength={18}/>
          <div className="invite-code-line">КОМНАТА <strong>{roomInput || '—'}</strong></div>
          <button className="primary-button" onClick={() => enterRoom(roomInput, Boolean(hostToken), DEFAULT_TARGET, hostToken || undefined)} disabled={!playerName.trim() || roomInput.trim().length < 4}>
            {hostToken ? 'Вернуться в своё лобби' : 'Войти в лобби'} <span>→</span>
          </button>
          {message && <p className="inline-message">{message}</p>}
          <button className="text-button" onClick={() => { setView('home'); setRoomCode(''); window.history.replaceState({}, '', window.location.pathname) }}>Создать своё соревнование</button>
        </section>
      </main>
    )
  }

  if (view === 'full') {
    return (
      <main className="page-shell home-shell">
        <header className="brand-row">
          <div className="brand-mark"><Dumbbell size={20} /></div>
          <span>PUSH<span className="brand-light">BATTLE</span></span>
          <span className="beta-pill">ROOM FULL</span>
        </header>
        <section className="setup-card invite-join-card">
          <div className="eyebrow"><Users size={15}/> СОРЕВНОВАНИЕ</div>
          <h1 className="invite-title">Комната<br/><span>занята.</span></h1>
          <p className="hero-copy">{message || 'В этой комнате уже есть два участника. Попроси создателя отправить новую ссылку после завершения текущего матча.'}</p>
          <div className="invite-code-line">КОД КОМНАТЫ <strong>{roomCode}</strong></div>
          <button className="primary-button" onClick={leaveRoom}>На главную <span>→</span></button>
        </section>
      </main>
    )
  }

  if (view === 'room') {
    return (
      <BattleRoom
        roomCode={roomCode}
        shareUrl={shareUrl}
        recoveryUrl={recoveryUrl}
        isHost={isHost}
        name={displayName}
        remote={remote}
        remoteName={remoteName}
        localReady={localReady}
        remoteReady={remoteReady}
        started={started}
        isLive={isLive}
        matchStatus={matchStatus}
        localScore={localScore}
        remoteScore={remoteScore}
        target={matchTarget}
        connection={connection}
        copied={copied}
        recoveryCopied={recoveryCopied}
        message={message}
        onCopy={copyInvite}
        onCopyRecovery={copyRecoveryLink}
        onBack={leaveRoom}
        onReady={toggleReady}
        onStart={() => { void runMatchAction('start') }}
        onPause={() => { void runMatchAction('pause') }}
        onResume={() => { void runMatchAction('resume') }}
        onDemoRep={() => { void recordLocalRep() }}
        onScore={(score) => { if (score > localScoreRef.current) void recordLocalRep() }}
        onReset={() => { void createNewMatch() }}
        staleOutboxCount={staleOutboxCount}
        onClearStaleOutbox={() => { void clearStaleOutbox() }}
      />
    )
  }

  return (
    <main className="page-shell home-shell">
      <header className="brand-row">
        <div className="brand-mark"><Dumbbell size={20} /></div>
        <span>PUSH<span className="brand-light">BATTLE</span></span>
        <span className="beta-pill">BETA</span>
      </header>
      <section className="hero-block">
        <div className="eyebrow"><span className="live-dot" /> REMOTE FITNESS DUEL</div>
        <h1>Не просто<br/><span>отжимайся.</span><br/>Соревнуйся.</h1>
        <p className="hero-copy">Брось вызов другу. Камера считает повторения, а счёт обновляется у вас обоих в реальном времени.</p>
      </section>
      <section className="setup-card">
        {challengeTarget !== null && <div className="challenge-response-card">
          <div className="eyebrow"><Trophy size={15}/> ТЕБЯ ВЫЗВАЛИ НА ДУЭЛЬ</div>
          <strong>Цель — {challengeTarget} отжиманий</strong>
          <p>Создай комнату и отправь её ссылку автору вызова.</p>
        </div>}
        <div className="card-heading"><Users size={18}/><span>{challengeTarget !== null ? 'Ответить на вызов' : 'Играть'}</span></div>
        <label className="field-label" htmlFor="player-name">ТВОЁ ИМЯ</label>
        <input id="player-name" className="text-input" value={playerName} onChange={(e) => setPlayerName(e.target.value)} placeholder="Например, Алекс" maxLength={18}/>
        {challengeTarget === null && <div className="random-match-card">
          <div className="random-match-heading"><span className="live-dot"/><span>СЛУЧАЙНЫЙ СОПЕРНИК</span></div>
          <strong>Короткий матч до 25</strong>
          <p>Найдём свободного игрока автоматически.</p>
          <button className="primary-button" onClick={startRandomMatchmaking} disabled={!playerName.trim()}>
            Найти соперника <span>→</span>
          </button>
        </div>}
        {challengeTarget === null && <div className="or-divider"><span/>ИЛИ СОЗДАЙ С ЛИЧНЫМ КОДОМ<span/></div>}
        <label className="field-label" htmlFor="target-count">ЦЕЛЬ ДЛЯ КАЖДОГО ИГРОКА</label>
        <div className="target-presets">
          {[25, 50, 100, 200, 500].map((value) => (
            <button key={value} type="button" className={`target-chip ${Number(targetInput) === value ? 'selected' : ''}`} onClick={() => setTargetInput(String(value))}>{value}</button>
          ))}
        </div>
        <input id="target-count" className="text-input target-input" type="number" inputMode="numeric" min={MIN_TARGET} max={MAX_TARGET} value={targetInput} onChange={(e) => setTargetInput(e.target.value)} placeholder="Своё количество"/>
        <p className="muted-small">От {MIN_TARGET} до {MAX_TARGET} отжиманий. Другу автоматически передастся та же цель.</p>
        <button className="primary-button" onClick={() => enterRoom(makeRoomCode(), true, Number(targetInput) || DEFAULT_TARGET)} disabled={!playerName.trim() || !Number.isFinite(Number(targetInput)) || Number(targetInput) < MIN_TARGET || Number(targetInput) > MAX_TARGET}>
          {challengeTarget !== null ? 'Ответить на вызов' : 'Создать комнату'} <span>→</span>
        </button>
        <div className="or-divider"><span/>ИЛИ ВОЙДИ ПО КОДУ<span/></div>
        <label className="field-label" htmlFor="room-code">КОД ДРУГА</label>
        <div className="join-row">
          <input id="room-code" className="text-input code-input" value={roomInput} onChange={(e) => setRoomInput(e.target.value.toUpperCase().slice(0, 8))} placeholder="ABC123" maxLength={8}/>
          <button className="secondary-button" onClick={enterRoomByCode} disabled={!playerName.trim() || roomInput.trim().length < 4}>Войти</button>
        </div>
        {lastRoomCode && challengeTarget === null && <div className="last-room-card friend-last-room-card">
          <div className="last-room-info">
            <span className="last-room-label">ПОСЛЕДНЕЕ ЛОББИ</span>
            <strong>{lastRoomCode}</strong>
          </div>
          <button className="secondary-button" onClick={returnToLastRoom} disabled={!playerName.trim()}>Вернуться</button>
        </div>}
        {message && <p className="inline-message">{message}</p>}
      </section>
      <div className="feature-row">
        <div><Camera size={17}/><span>Счёт по камере</span></div>
        <div><Wifi size={17}/><span>Live-результат</span></div>
        <div><LockKeyhole size={17}/><span>Видео не передаётся</span></div>
      </div>
      {!isSupabaseConfigured && <div className="setup-note"><WifiOff size={16}/><span>Для связи двух телефонов нужно один раз подключить Supabase. Инструкция есть в README.</span></div>}
      <footer className="footer-note">Ставь телефон сбоку, чтобы камера видела плечо, локоть и запястье.</footer>
    </main>
  )
}

type BattleRoomProps = {
  roomCode: string
  shareUrl: string
  recoveryUrl: string
  isHost: boolean
  name: string
  remote: RemotePlayer
  remoteName: string
  localReady: boolean
  remoteReady: boolean
  started: boolean
  isLive: boolean
  matchStatus: MatchStatus
  localScore: number
  remoteScore: number
  target: number
  connection: 'idle' | 'connecting' | 'connected' | 'error'
  copied: boolean
  recoveryCopied: boolean
  message: string
  onCopy: () => void
  onCopyRecovery: () => void
  onBack: () => void
  onReady: () => void
  onStart: () => void
  onPause: () => void
  onResume: () => void
  onDemoRep: () => void
  onScore: (score: number) => void
  onReset: () => void
  staleOutboxCount: number
  onClearStaleOutbox: () => void
}

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

type ResultCardData = {
  playerName: string
  opponentName: string
  playerScore: number
  opponentScore: number
  target: number
  outcome: string
  appUrl: string
}

async function createResultCardFile(data: ResultCardData): Promise<File> {
  const canvas = document.createElement('canvas')
  canvas.width = 1080
  canvas.height = 1920
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Не удалось подготовить изображение.')

  const roundedRect = (x: number, y: number, width: number, height: number, radius: number) => {
    context.beginPath()
    context.moveTo(x + radius, y)
    context.arcTo(x + width, y, x + width, y + height, radius)
    context.arcTo(x + width, y + height, x, y + height, radius)
    context.arcTo(x, y + height, x, y, radius)
    context.arcTo(x, y, x + width, y, radius)
    context.closePath()
  }

  const background = context.createLinearGradient(0, 0, 1080, 1920)
  background.addColorStop(0, '#171a1d')
  background.addColorStop(1, '#101113')
  context.fillStyle = background
  context.fillRect(0, 0, 1080, 1920)

  roundedRect(56, 64, 968, 1792, 46)
  context.fillStyle = '#1b1e22'
  context.fill()
  context.strokeStyle = '#30343a'
  context.lineWidth = 2
  context.stroke()
  roundedRect(56, 64, 968, 14, 8)
  context.fillStyle = '#c9f36a'
  context.fill()

  context.textAlign = 'center'
  context.fillStyle = '#c9f36a'
  context.font = "700 30px 'Space Grotesk', sans-serif"
  context.fillText('PUSH BATTLE', 540, 184)
  context.fillStyle = '#a8ad9a'
  context.font = "800 22px 'DM Sans', sans-serif"
  context.letterSpacing = '4px'
  context.fillText('ДУЭЛЬ ЗАВЕРШЕНА', 540, 284)
  context.letterSpacing = '0px'

  context.fillStyle = '#f5f5f4'
  context.font = "700 48px 'Space Grotesk', sans-serif"
  context.fillText(data.outcome.toUpperCase(), 540, 400, 850)

  const drawPlayerCard = (x: number, playerName: string, score: number, accent: string) => {
    roundedRect(x, 512, 422, 548, 28)
    context.fillStyle = '#22252a'
    context.fill()
    context.strokeStyle = '#34383e'
    context.lineWidth = 2
    context.stroke()
    context.fillStyle = accent
    context.beginPath()
    context.arc(x + 211, 622, 50, 0, Math.PI * 2)
    context.fill()
    context.fillStyle = '#151719'
    context.font = "700 36px 'Space Grotesk', sans-serif"
    context.fillText(playerName.slice(0, 1).toUpperCase(), x + 211, 634)
    context.fillStyle = '#d1d4d7'
    context.font = "600 30px 'DM Sans', sans-serif"
    context.fillText(playerName, x + 211, 730, 360)
    context.fillStyle = '#f5f5f4'
    context.font = "700 132px 'Space Grotesk', sans-serif"
    context.fillText(String(score), x + 211, 900)
    context.fillStyle = '#8d949a'
    context.font = "700 20px 'DM Sans', sans-serif"
    context.fillText('ОТЖИМАНИЙ', x + 211, 948)
    roundedRect(x + 52, 992, 318, 12, 6)
    context.fillStyle = '#373b40'
    context.fill()
    roundedRect(x + 52, 992, Math.max(12, 318 * Math.min(1, score / data.target)), 12, 6)
    context.fillStyle = accent
    context.fill()
  }

  drawPlayerCard(108, data.playerName, data.playerScore, '#c9f36a')
  drawPlayerCard(550, data.opponentName, data.opponentScore, '#78a9e9')
  context.fillStyle = '#7c828a'
  context.font = "800 26px 'Space Grotesk', sans-serif"
  context.fillText('VS', 540, 792)
  context.fillStyle = '#a4a8ad'
  context.font = "600 24px 'DM Sans', sans-serif"
  context.fillText(`ЦЕЛЬ: ${data.target} НА КАЖДОГО`, 540, 1128)

  roundedRect(108, 1216, 864, 390, 30)
  context.fillStyle = '#20271a'
  context.fill()
  context.strokeStyle = '#3a4b28'
  context.stroke()
  context.fillStyle = '#c9f36a'
  context.font = "700 46px 'Space Grotesk', sans-serif"
  context.fillText('СМОЖЕШЬ ПОБИТЬ', 540, 1358)
  context.fillText('ЭТОТ РЕЗУЛЬТАТ?', 540, 1422)
  context.fillStyle = '#c4c7cb'
  context.font = "600 27px 'DM Sans', sans-serif"
  context.fillText('Создай свою дуэль с другом', 540, 1510)
  context.fillStyle = '#a7b493'
  context.font = "700 24px 'DM Sans', sans-serif"
  context.fillText(data.appUrl, 540, 1560, 790)

  context.fillStyle = '#727980'
  context.font = "600 20px 'DM Sans', sans-serif"
  context.fillText('КАМЕРА СЧИТАЕТ · ВИДЕО ОСТАЁТСЯ НА УСТРОЙСТВЕ', 540, 1740, 840)

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('Не удалось сохранить карточку.')
  return new File([blob], 'push-battle-result.png', { type: 'image/png' })
}

function BattleRoom(props: BattleRoomProps) {
  const {
    roomCode, recoveryUrl, isHost, name, remote, remoteName, localReady, remoteReady, started, isLive, matchStatus,
    localScore, remoteScore, target, connection, copied, recoveryCopied, onCopy, onCopyRecovery, onBack, onReady,
    onStart, onPause, onResume, onDemoRep, onScore, onReset, staleOutboxCount, onClearStaleOutbox,
  } = props
  const [cameraActive, setCameraActive] = useState(false)
  const [cameraBusy, setCameraBusy] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [cameraFacing, setCameraFacing] = useState<'user' | 'environment'>('environment')
  const [mirrorFrontCamera, setMirrorFrontCamera] = useState(false)
  const [cameraAspectRatio, setCameraAspectRatio] = useState('4 / 3')
  const [activeDurationMs, setActiveDurationMs] = useState(0)
  const [timerActive, setTimerActive] = useState(false)
  const [poseStatus, setPoseStatus] = useState('Камера не запущена')
  const [angle, setAngle] = useState<number | null>(null)
  const [counterPhase, setCounterPhase] = useState<'up' | 'down' | 'finding'>('finding')
  const [showSkeletonInfo, setShowSkeletonInfo] = useState(false)
  const [resultActionBusy, setResultActionBusy] = useState(false)
  const [resultActionMessage, setResultActionMessage] = useState('')
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const landmarkerRef = useRef<PoseLandmarker | null>(null)
  const rafRef = useRef<number | null>(null)
  const counterRef = useRef(new PushupRepCounter())
  const lastVideoTimeRef = useRef(-1)
  const scoreRef = useRef(localScore)
  const startedRef = useRef(started)
  const onScoreRef = useRef(onScore)
  const targetRef = useRef(target)
  onScoreRef.current = onScore
  targetRef.current = target
  const motionTimerRef = useRef({
    accumulatedMs: 0,
    segmentStartedAt: null as number | null,
    lastMotionAt: 0,
    lastAngle: null as number | null,
    lastUiSecond: -1,
  })

  useEffect(() => { scoreRef.current = localScore }, [localScore])
  useEffect(() => { startedRef.current = isLive }, [isLive])
  useEffect(() => {
    if (isLive) counterRef.current.reset(scoreRef.current)
  }, [isLive])
  useEffect(() => {
    // Reset the local detector at the beginning of a new round so movements
    // during camera setup/readiness are not counted.
    counterRef.current.reset(localScore)
    scoreRef.current = localScore
    motionTimerRef.current = { accumulatedMs: 0, segmentStartedAt: null, lastMotionAt: 0, lastAngle: null, lastUiSecond: -1 }
    setActiveDurationMs(0)
    setTimerActive(false)
  }, [started])

  const stopCamera = useCallback(() => {
    const motion = motionTimerRef.current
    if (motion.segmentStartedAt !== null) {
      motion.accumulatedMs += Math.max(0, motion.lastMotionAt - motion.segmentStartedAt)
      motion.segmentStartedAt = null
      motion.lastMotionAt = 0
      motion.lastAngle = null
      setActiveDurationMs(motion.accumulatedMs)
    }
    setTimerActive(false)
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
    landmarkerRef.current?.close()
    landmarkerRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setCameraActive(false)
  }, [])

  useEffect(() => () => stopCamera(), [stopCamera])

  const startCamera = async (requestedFacing: 'user' | 'environment' = cameraFacing) => {
    setCameraBusy(true)
    setCameraError('')
    setPoseStatus('Запрашиваем доступ к камере…')
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Браузер не поддерживает доступ к камере. Открой сайт по HTTPS в Safari или Chrome.')
      }
      // Prefer the exact requested lens so multi-camera phones don't silently
      // choose another camera. Fall back to ideal for browsers with limited support.
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { exact: requestedFacing } },
        })
      } catch {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: requestedFacing } },
        })
      }
      streamRef.current = stream
      if (!videoRef.current) throw new Error('Не найден видеопоток.')
      videoRef.current.srcObject = stream
      await videoRef.current.play()
      if (videoRef.current.videoWidth > 0 && videoRef.current.videoHeight > 0) {
        setCameraAspectRatio(`${videoRef.current.videoWidth} / ${videoRef.current.videoHeight}`)
      }
      setPoseStatus('Загружаем распознавание позы…')
      const landmarker = await createPoseLandmarker()
      landmarkerRef.current = landmarker
      counterRef.current.reset(scoreRef.current)
      lastVideoTimeRef.current = -1
      setCameraActive(true)
      setPoseStatus('Встань боком к камере и займи верхнюю позицию.')
      const loop = () => {
        const video = videoRef.current
        const model = landmarkerRef.current
        if (!video || !model) return
        if (video.readyState >= 2 && video.currentTime !== lastVideoTimeRef.current) {
          lastVideoTimeRef.current = video.currentTime
          const result = model.detectForVideo(video, performance.now())
          const update = counterRef.current.update(result.landmarks?.[0])
          setAngle(update.angle)
          setCounterPhase(update.phase)
          if (!update.visible) {
            setPoseStatus('Не вижу руку. Покажи плечо, локоть и запястье.')
          } else {
            setPoseStatus(update.phase === 'down' ? 'Нижняя позиция — возвращайся наверх.' : update.phase === 'finding' ? 'Займи верхнюю позицию отжимания.' : 'Положение распознано. Отжимайся!')
          }
          // Active-time timer: movement starts the timer; 3.5 seconds without
          // meaningful angle change pauses it. The final idle grace period is
          // excluded from the accumulated exercise time.
          const now = performance.now()
          const motion = motionTimerRef.current
          if (!startedRef.current && motion.segmentStartedAt !== null) {
            motion.accumulatedMs += Math.max(0, motion.lastMotionAt - motion.segmentStartedAt)
            motion.segmentStartedAt = null
            motion.lastMotionAt = 0
            setActiveDurationMs(motion.accumulatedMs)
            setTimerActive(false)
          }
          if (startedRef.current && update.visible && update.angle !== null) {
            if (motion.lastAngle === null) {
              motion.lastAngle = update.angle
            } else if (Math.abs(update.angle - motion.lastAngle) >= 3.5) {
              if (motion.segmentStartedAt === null) motion.segmentStartedAt = now
              motion.lastMotionAt = now
              motion.lastAngle = update.angle
            }
          }
          if (motion.segmentStartedAt !== null) {
            const isMoving = now - motion.lastMotionAt <= 3500
            if (!isMoving) {
              motion.accumulatedMs += Math.max(0, motion.lastMotionAt - motion.segmentStartedAt)
              motion.segmentStartedAt = null
              motion.lastMotionAt = 0
            }
            const currentMs = motion.accumulatedMs + (motion.segmentStartedAt !== null ? Math.max(0, motion.lastMotionAt - motion.segmentStartedAt) : 0)
            const currentSecond = Math.floor(currentMs / 1000)
            if (currentSecond !== motion.lastUiSecond) {
              motion.lastUiSecond = currentSecond
              setActiveDurationMs(currentMs)
            }
            setTimerActive(motion.segmentStartedAt !== null && isMoving)
          }
          if (startedRef.current && scoreRef.current < targetRef.current && update.count !== scoreRef.current) {
            const safeScore = Math.min(targetRef.current, update.count)
            scoreRef.current = safeScore
            onScoreRef.current(safeScore)
          }
        }
        rafRef.current = requestAnimationFrame(loop)
      }
      rafRef.current = requestAnimationFrame(loop)
    } catch (error) {
      stopCamera()
      setCameraError(error instanceof Error ? error.message : 'Не удалось запустить камеру.')
      setPoseStatus('Камера не запущена')
    } finally {
      setCameraBusy(false)
    }
  }

  const switchCamera = async () => {
    const nextFacing = cameraFacing === 'environment' ? 'user' : 'environment'
    const wasActive = cameraActive
    stopCamera()
    setCameraFacing(nextFacing)
    if (wasActive) await startCamera(nextFacing)
  }

  const total = Math.min(target * 2, localScore + remoteScore)
  const localWon = localScore >= target
  const remoteWon = remoteScore >= target
  const bothReady = Boolean(remote) && localReady && remoteReady
  const opponentName = remote?.name || remoteName || 'Соперник'
  const resultOutcome = localWon && remoteWon
    ? 'Оба достигли цели'
    : localWon
      ? `Победа: ${name}`
      : remoteWon
        ? `Победа: ${opponentName}`
        : 'Матч завершён'
  const challengeUrl = `${window.location.origin}${window.location.pathname}?challenge=1&target=${target}`
  const resultCaption = `${name} ${localScore} — ${remoteScore} ${opponentName}. Сможешь побить результат? Ответь на вызов: ${challengeUrl}`

  useEffect(() => {
    if (matchStatus !== 'completed') setResultActionMessage('')
  }, [matchStatus])

  const getResultCardFile = () => createResultCardFile({
    playerName: name,
    opponentName,
    playerScore: localScore,
    opponentScore: remoteScore,
    target,
    outcome: resultOutcome,
    appUrl: window.location.host,
  })

  const downloadResultFile = (file: File) => {
    const url = URL.createObjectURL(file)
    const link = document.createElement('a')
    link.href = url
    link.download = file.name
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  const downloadResultCard = async () => {
    setResultActionBusy(true)
    setResultActionMessage('')
    try {
      const file = await getResultCardFile()
      downloadResultFile(file)
      try {
        await navigator.clipboard.writeText(resultCaption)
        setResultActionMessage('Карточка скачана, подпись и ссылка вызова скопированы.')
      } catch {
        setResultActionMessage(`Карточка скачана. Ссылка вызова: ${challengeUrl}`)
      }
    } catch (error) {
      setResultActionMessage(error instanceof Error ? error.message : 'Не удалось сохранить карточку.')
    } finally {
      setResultActionBusy(false)
    }
  }

  const shareResultCard = async () => {
    setResultActionBusy(true)
    setResultActionMessage('')
    try {
      const file = await getResultCardFile()
      if (navigator.share && navigator.canShare?.({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: 'Результат Push Battle',
            text: resultCaption,
          })
          setResultActionMessage('Карточка отправлена.')
          return
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return
        }
      }

      downloadResultFile(file)
      try {
        await navigator.clipboard.writeText(resultCaption)
        setResultActionMessage('Карточка скачана, подпись и ссылка скопированы.')
      } catch {
        setResultActionMessage(`Карточка скачана. Ссылка вызова: ${challengeUrl}`)
      }
    } catch (error) {
      setResultActionMessage(error instanceof Error ? error.message : 'Не удалось подготовить результат.')
    } finally {
      setResultActionBusy(false)
    }
  }

  return (
    <main className="page-shell room-shell">
      <header className="room-topbar">
        <button className="icon-button" onClick={onBack} aria-label="Назад"><ArrowLeft size={19}/></button>
        <div className="room-brand"><span className="brand-mark small"><Dumbbell size={15}/></span><span>PUSH BATTLE</span></div>
        <div className={`connection-pill ${connection}`}><span className="status-dot"/>{connection === 'connected' ? 'LIVE' : connection === 'connecting' ? 'CONNECTING' : connection === 'error' ? 'ERROR' : 'OFFLINE'}</div>
      </header>
      <section className="room-code-card">
        <div>
          <div className="eyebrow">КОМНАТА СОРЕВНОВАНИЯ</div>
          <div className="room-code">{roomCode}</div>
          <div className="muted-small">{connection === 'connected' ? 'Отправь другу ссылку или код' : 'Подключаем и резервируем место…'}</div>
        </div>
        <div className="room-link-actions">
          <button className="copy-button" onClick={onCopy} disabled={connection !== 'connected'}>{copied ? <Check size={17}/> : <Copy size={17}/>} {copied ? 'Скопировано' : connection === 'connected' ? 'Пригласить друга' : 'Подключаем…'}</button>
          <button className="copy-button recovery-copy-button" onClick={onCopyRecovery} disabled={connection !== 'connected' || !recoveryUrl}>{recoveryCopied ? <Check size={17}/> : <RefreshCw size={17}/>} {recoveryCopied ? 'Ссылка готова' : 'Перенести на другое устройство'}</button>
        </div>
      </section>
      <p className="muted-small host-recovery-note">«Пригласить друга» — общая ссылка для соперника. «Перенести на другое устройство» — твоя личная ссылка. Не отправляй её другому игроку.</p>
      <section className="scoreboard">
        <div className="score-player">
          <div className="player-avatar self-avatar">{name.slice(0, 1).toUpperCase()}</div>
          <div className="player-name">{name} <span className="you-label">ТЫ</span></div>
          <div className="player-score">{localScore}<small> / {target}</small></div>
          <div className="score-bar"><span style={{ width: `${Math.min(100, localScore / target * 100)}%` }}/></div>
          <div className="player-caption">{localWon ? 'ЦЕЛЬ ДОСТИГНУТА' : localReady ? 'ГОТОВ' : 'ТВОЙ СЧЁТ'}</div>
        </div>
        <div className="versus">VS</div>
        <div className="score-player">
          <div className="player-avatar opponent-avatar">{remote?.name?.slice(0, 1).toUpperCase() || '?'}</div>
          <div className="player-name">{remote?.name || remoteName || 'Ожидаем друга'}</div>
          <div className="player-score">{remoteScore}<small> / {target}</small></div>
          <div className="score-bar opponent-bar"><span style={{ width: `${Math.min(100, remoteScore / target * 100)}%` }}/></div>
          <div className="player-caption">{remoteWon ? 'ЦЕЛЬ ДОСТИГНУТА' : remote ? remoteReady ? 'ГОТОВ' : 'ПОДКЛЮЧЁН' : 'НЕ В КОМНАТЕ'}</div>
        </div>
      </section>
      {matchStatus === 'completed' && <section className="result-share-section" aria-label="Карточка результата матча">
        <div className="result-share-card">
          <div className="result-card-kicker"><Trophy size={15}/> ДУЭЛЬ ЗАВЕРШЕНА</div>
          <h2>{resultOutcome}</h2>
          <div className="result-share-score">
            <div className="result-share-player self-result">
              <span>{name}</span>
              <strong>{localScore}</strong>
              <small>отжиманий</small>
            </div>
            <div className="result-share-versus">VS</div>
            <div className="result-share-player opponent-result">
              <span>{opponentName}</span>
              <strong>{remoteScore}</strong>
              <small>отжиманий</small>
            </div>
          </div>
          <div className="result-share-target">ЦЕЛЬ: {target} НА КАЖДОГО</div>
          <div className="result-share-cta">Сможешь побить этот результат?</div>
          <div className="result-share-url">{window.location.host}</div>
        </div>
        <div className="result-action-row">
          <button className="primary-button" onClick={() => void shareResultCard()} disabled={resultActionBusy}>
            {resultActionBusy ? <><LoaderCircle className="spin" size={17}/> Готовим…</> : <><Share2 size={17}/> Поделиться результатом</>}
          </button>
          <button className="secondary-button" onClick={() => void downloadResultCard()} disabled={resultActionBusy} aria-label="Скачать карточку результата">
            <Download size={17}/><span>Скачать</span>
          </button>
        </div>
        <p className="muted-small centered">На телефоне можно отправить карточку сразу. Если она скачалась, добавь её к публикации.</p>
        {resultActionMessage && <p className="result-action-message" role="status">{resultActionMessage}</p>}
      </section>}
      {started && (
        <section className="workout-timer-card">
          <div>
            <div className="eyebrow">ВРЕМЯ АКТИВНЫХ ОТЖИМАНИЙ · АВТОПАУЗА</div>
            <div className="workout-timer-value">{formatDuration(activeDurationMs)}</div>
          </div>
          <span className={`timer-state ${timerActive ? 'active' : ''}`}>{timerActive ? '● АКТИВНО' : activeDurationMs > 0 ? 'ПАУЗА' : 'ОЖИДАНИЕ'}</span>
        </section>
      )}
      <section className="camera-card">
        <div className="camera-heading">
          <div><span className="eyebrow">ТВОЯ КАМЕРА</span><div className="camera-status">{cameraActive ? 'Распознавание активно' : 'Поставь телефон сбоку'}</div></div>
          <div className="camera-indicator">{cameraActive ? <span className="live-dot"/> : <Camera size={17}/>}</div>
        </div>
        <div className="camera-switch-row">
          <button className={`camera-mode-button ${cameraFacing === 'environment' ? 'selected' : ''}`} onClick={() => { if (cameraFacing !== 'environment') { if (cameraActive) void switchCamera(); else setCameraFacing('environment') } }}>Задняя</button>
          <button className={`camera-mode-button ${cameraFacing === 'user' ? 'selected' : ''}`} onClick={() => { if (cameraFacing !== 'user') { if (cameraActive) void switchCamera(); else setCameraFacing('user') } }}>Передняя</button>
          <button className="camera-cycle-button" onClick={() => void switchCamera()} disabled={cameraBusy} aria-label="Переключить камеру"><SwitchCamera size={16}/></button>
        </div>
        {cameraFacing === 'user' && <button type="button" className="mirror-toggle" onClick={() => setMirrorFrontCamera((value) => !value)}>{mirrorFrontCamera ? 'Зеркало включено' : 'Зеркало выключено'}</button>}
        <div className="video-frame" style={{ aspectRatio: cameraAspectRatio }}>
          <video ref={videoRef} className={`camera-video ${cameraActive ? 'active' : ''} ${cameraFacing === 'user' ? 'front-camera' : ''} ${cameraFacing === 'user' && mirrorFrontCamera ? 'mirrored' : ''}`} playsInline muted />
          {!cameraActive && <div className="video-placeholder"><Camera size={35}/><span>Предпросмотр камеры появится здесь</span></div>}
          {cameraActive && <div className="camera-overlay"><span>{counterPhase === 'down' ? 'DOWN' : counterPhase === 'up' ? 'UP' : 'FINDING POSE'}</span>{angle !== null && <span>{Math.round(angle)}°</span>}</div>}
        </div>
        <p className="pose-status">{poseStatus}</p>
        <p className="camera-placement-note">Если телефон лежит экраном вверх, фронтальная камера физически смотрит в потолок. Для съёмки сбоку используй заднюю камеру или поставь телефон под наклоном к себе.</p>
        {cameraError && <div className="error-box">{cameraError}</div>}
        {!cameraActive ? (
          <button className="primary-button" onClick={() => void startCamera()} disabled={cameraBusy}>
            {cameraBusy ? <><LoaderCircle className="spin" size={18}/> Запускаем…</> : <><Camera size={18}/> Включить камеру</>}
          </button>
        ) : (
          <button className="secondary-button full-width" onClick={stopCamera}><VideoOff size={17}/> Выключить камеру</button>
        )}
      </section>
      {!started ? (
        <section className="ready-card">
          <div className="ready-status-row"><div className={`ready-check ${localReady ? 'done' : ''}`}>{localReady && <Check size={15}/>}</div><span>Ты готов</span><strong>{localReady ? 'ДА' : 'НЕТ'}</strong></div>
          <div className="ready-status-row"><div className={`ready-check ${remoteReady ? 'done' : ''}`}>{remoteReady && <Check size={15}/>}</div><span>{remote?.name || 'Твой друг'}</span><strong>{remoteReady ? 'ДА' : remote ? 'НЕТ' : 'ОЖИДАНИЕ'}</strong></div>
          <button className={localReady ? 'secondary-button full-width' : 'primary-button'} onClick={onReady} disabled={!cameraActive}>
            {localReady ? 'Отменить готовность' : 'Я готов'}
          </button>
          {isHost && <button className="start-button" onClick={onStart} disabled={!bothReady}><Play size={18} fill="currentColor"/> НАЧАТЬ СОРЕВНОВАНИЕ</button>}
          {!isHost && <p className="muted-small centered">Когда оба игрока будут готовы, создатель комнаты начнёт матч.</p>}
        </section>
      ) : (
        <section className="battle-actions">
          {matchStatus === 'completed' || localWon || remoteWon ? (
            <div className="winner-banner"><Trophy size={25}/><strong>{localWon && remoteWon ? 'ОБА ДОСТИГЛИ ЦЕЛИ!' : localWon ? 'ТЫ ПОБЕДИЛ!' : `${remote?.name || 'СОПЕРНИК'} ПОБЕДИЛ!`}</strong><span>Результат: {localScore} — {remoteScore}</span></div>
          ) : matchStatus === 'paused' ? (
            <div className="paused-banner"><Pause size={16}/> МАТЧ НА ПАУЗЕ</div>
          ) : (
            <div className="live-banner"><span className="live-dot"/> МАТЧ ИДЁТ <span className="live-total">{total} / {target * 2} всего</span></div>
          )}
          <div className="action-row">
            {isLive && <button className="secondary-button" onClick={onDemoRep} title="Тестовый счётчик без камеры">+1 тест</button>}
            {isLive && <button className="secondary-button" onClick={onPause}><Pause size={16}/> Пауза</button>}
            {matchStatus === 'paused' && isHost && <button className="primary-button" onClick={onResume} disabled={!remote || connection !== 'connected'}><Play size={16} fill="currentColor"/> Продолжить</button>}
            {matchStatus === 'paused' && !isHost && <span className="muted-small centered">Создатель комнаты может продолжить матч.</span>}
            {matchStatus === 'completed' && isHost && <button className="secondary-button" onClick={onReset} disabled={connection !== 'connected'}><RefreshCw size={16}/> Новый раунд</button>}
            {matchStatus === 'completed' && !isHost && <span className="muted-small centered">Ждём, пока создатель начнёт новый раунд.</span>}
          </div>
          {isLive && <p className="muted-small centered">Кнопка +1 — только для проверки связи, не для официального результата.</p>}
        </section>
      )}
      {staleOutboxCount > 0 && <div className="inline-message">Для этого лобби есть {staleOutboxCount} отжиманий из прошлого раунда. <button className="text-button inline-clear-button" onClick={onClearStaleOutbox}>Удалить очередь</button></div>}
      {!isSupabaseConfigured && <div className="setup-note"><WifiOff size={16}/><span>Realtime ещё не подключён. Добавь URL и publishable key Supabase в файл .env, затем перезапусти проект.</span></div>}
      {connection === 'error' && <div className="error-box">Не удалось подключиться к комнате. Проверь настройки Supabase и интернет-соединение.</div>}
      <section className="privacy-note"><ShieldCheck size={17}/><span>Подсчёт выполняется на твоём устройстве. Видео пока не передаётся сопернику.</span></section>
      {props.message && <div className="inline-message">{props.message}</div>}
      <footer className="safety-note">Это экспериментальный счётчик. Проверяйте технику выполнения самостоятельно, делайте перерывы и прекращайте упражнение при боли или головокружении.</footer>
      <button className="text-button" onClick={() => setShowSkeletonInfo(!showSkeletonInfo)}>{showSkeletonInfo ? 'Скрыть подсказки' : 'Как правильно поставить телефон?'}</button>
      {showSkeletonInfo && <div className="hint-box">Поставь телефон на устойчивую поверхность сбоку от себя. Камера должна видеть плечо, локоть и запястье на протяжении всего движения. Полностью войди в кадр. Счёт засчитывается после полного опускания и устойчивого возвращения в верхнюю позицию.</div>}
    </main>
  )
}
