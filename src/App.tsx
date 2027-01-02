import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, Camera, Check, Copy, LoaderCircle, Pause,
  Download, LockKeyhole, Play, RefreshCw, Share2, VideoOff,
  ArrowRight, ArrowUpRight, SwitchCamera, TriangleAlert, X, Smartphone, User,
} from 'lucide-react'
import './home.css'
import './lobby.css'
import './status.css'
import './result.css'
import portrait from './artA.webp'
import type { PoseLandmarker } from '@mediapipe/tasks-vision'
import { createPoseLandmarker, PushupRepCounter } from './lib/poseCounter'
import { isSupabaseConfigured, supabase, type BattleChannel, type PlayerState } from './lib/supabase'
import { clearRepEventsForRoom, enqueueRepEvent, getRepEventsForRoom, removeRepEvent } from './lib/repOutbox'

type View = 'home' | 'join' | 'room' | 'denied' | 'matchmaking'
type LobbyDenial = 'full' | 'offline' | 'invalid' | 'moved'
const lobbyDenials = {
  full: {
    icon: LockKeyhole, title: 'Lobby is', accent: 'full.',
    detail: 'Both places are taken. Ask the host for a new invite.',
  },
  offline: {
    icon: User, title: 'Host', accent: 'offline.',
    detail: 'The host needs to open the lobby before you can join.',
  },
  invalid: {
    icon: TriangleAlert, title: 'Can’t join', accent: 'lobby.',
    detail: 'Check the lobby code or ask for a new invite.',
  },
  moved: {
    icon: Smartphone, title: 'Device', accent: 'changed.',
    detail: 'Your place is active on another device. This device no longer controls the match.',
  },
}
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

const PRIVATE_TARGET = 25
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
  if (saved && (localStorage.getItem(`push-battle-host-token:${saved}`) || localStorage.getItem(`push-battle-guest-token:${saved}`))) return saved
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
const cleanName = (name: string) => name.trim().slice(0, 18) || 'Player'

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
  const [homeMode, setHomeMode] = useState<'home' | 'private' | 'code' | 'challenge'>(
    initialChallengeTarget === null ? 'home' : 'challenge',
  )
  const [playerName, setPlayerName] = useState(savedName)
  const [roomInput, setRoomInput] = useState(initialInviteCode)
  const [lastRoomCode, setLastRoomCode] = useState(getLastStoredRoomCode)
  const [matchmakingToken, setMatchmakingToken] = useState(initialMatchmakingToken)
  const [matchmakingError, setMatchmakingError] = useState('')
  const [matchmakingRetry, setMatchmakingRetry] = useState(0)
  const [matchmakingCancelling, setMatchmakingCancelling] = useState(false)
  const [challengeTarget, setChallengeTarget] = useState<number | null>(initialChallengeTarget)
  const [targetInput, setTargetInput] = useState(String(initialChallengeTarget ?? PRIVATE_TARGET))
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
  const [denial, setDenial] = useState<LobbyDenial>('invalid')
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
  const syncMatchRef = useRef<(restore?: boolean) => Promise<MatchSnapshot | null>>(async () => null)
  const restoreOnly = useRef(Boolean(initialInviteCode && initialInviteCode === lastRoomCode &&
    (initialHostToken || initialGuestToken) && !new URLSearchParams(location.search).has('host') &&
    !new URLSearchParams(location.search).has('guest')))
  const needsRestore = useRef(false)
  const channelReady = useRef(false)
  const roomSession = useRef(0)
  const roomTransition = useRef<Promise<void>>(Promise.resolve())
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

  const denyRoom = useCallback((reason: LobbyDenial) => {
    roomSession.current++
    setRoomAdmitted(false)
    setConnection('error')
    setDenial(reason)
    setMessage('')
    setView('denied')
  }, [])

  const handleRoomError = useCallback((error: { message: string } | null, session: number) => {
    if (session !== roomSession.current) return true
    if (!error) return false
    if (error.message === 'participant_not_admitted') {
      needsRestore.current = true
      setConnection('connecting')
    } else if (['invalid_host_recovery_token', 'invalid_guest_recovery_token', 'invalid_recovery_token', 'room_not_found'].includes(error.message)) {
      denyRoom('invalid')
    } else {
      return false
    }
    return true
  }, [denyRoom])

  const syncMatch = useCallback(async (restore = false): Promise<MatchSnapshot | null> => {
    if (!supabase || !roomCode) return null
    const session = roomSession.current
    const token = isHost ? hostToken : guestToken
    const args = {
      p_room_code: roomCode,
      p_player_id: playerId,
      p_recovery_token: token,
    }
    const recovering = restore || needsRestore.current
    const { data, error } = recovering
      ? await supabase.rpc('restore_push_battle_seat_v1', { ...args, p_player_name: cleanName(playerName) })
      : await supabase.rpc('get_or_create_push_battle_match_v1', args)
    if (session !== roomSession.current) return null
    if (error?.message === 'participant_not_admitted' && !recovering) {
      needsRestore.current = true
      setConnection('connecting')
      return syncMatch(true)
    }
    if (handleRoomError(error, session)) return null
    const snapshot = !error ? asSnapshot(data) : null
    if (!snapshot) {
      if (recovering && !error) denyRoom(data?.reason === 'moved' ? 'moved' : 'invalid')
      else if (error?.code === 'PGRST202') {
        setConnection('error')
        setMessage('Lobby recovery is temporarily unavailable.')
      }
      else setConnection('connecting')
      return null
    }
    needsRestore.current = false

    try {
      const events = await getRepEventsForRoom(roomCode)
      if (session !== roomSession.current) return null
      setMessage(current => current.startsWith('Some reps could not sync.') ? '' : current)
      const stale = events.filter((event) => event.playerId === playerId && event.matchId !== snapshot.match_id)
      const pending = events.filter((event) => event.playerId === playerId && event.matchId === snapshot.match_id)
      setStaleOutboxCount(stale.length)
      applySnapshot(snapshot, pending.length)
      if (stale.length) setMessage(`${stale.length} reps from the previous round are still in the local queue. They can't be moved automatically.`)
    } catch (error) {
      if (session !== roomSession.current) return null
      applySnapshot(snapshot)
      setMessage(error instanceof Error ? error.message : 'Could not read the local rep queue.')
    }
    if (channelReady.current && navigator.onLine) setConnection('connected')
    return snapshot
  }, [applySnapshot, denyRoom, guestToken, handleRoomError, hostToken, isHost, playerId, playerName, roomCode])

  useEffect(() => { syncMatchRef.current = syncMatch }, [syncMatch])

  const flushOutbox = useCallback(() => {
    if (flushInFlightRef.current) return flushInFlightRef.current
    const run = async () => {
      if (!supabase || !roomCode || !matchId || !roomAdmitted || connection !== 'connected') return
      const session = roomSession.current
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
          if (handleRoomError(error, session)) return
          if (error) {
            setMessage('Some reps could not sync. Your queue is saved on this device and will sync when you reconnect.')
            return
          }
          const result = data as { accepted?: boolean; reason?: string } | null
          await removeRepEvent(event.eventId)
          if (result?.accepted) acceptedAny = true
          else setMessage(`A rep wasn't accepted by the server (${result?.reason || 'check the match status'}).`)
        }
        const snapshot = await syncMatchRef.current()
        if (acceptedAny && snapshot) await broadcast('match_updated', { matchId: snapshot.match_id, version: snapshot.version })
      } catch (error) {
        setMessage(error instanceof Error ? `Rep queue saved on this device: ${error.message}` : 'Rep queue saved on this device.')
      }
    }
    const running = run().finally(() => {
      if (flushInFlightRef.current === running) flushInFlightRef.current = null
    })
    flushInFlightRef.current = running
    return running
  }, [broadcast, connection, guestToken, handleRoomError, hostToken, isHost, matchId, playerId, roomAdmitted, roomCode])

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
        setMessage(error instanceof Error ? `Could not save this rep locally: ${error.message}` : 'Could not save this rep locally.')
        return
      }
      if (matchIdRef.current !== event.matchId || roomCode !== event.roomCode) {
        setStaleOutboxCount((count) => count + 1)
        setMessage('The round changed before this rep was sent. It remains in the local queue for manual cleanup.')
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

  const enterRoom = (code: string, host: boolean, requestedTarget = DEFAULT_TARGET, recoveryToken?: string, restore = false) => {
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    if (!normalized) return
    if (!playerName.trim()) {
      setMessage('Enter your name first.')
      return
    }
    restoreOnly.current = restore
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
    setHomeMode('home')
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
    if (savedHostToken) enterRoom(normalized, true, DEFAULT_TARGET, savedHostToken, true)
    else if (savedGuestToken) enterRoom(normalized, false, DEFAULT_TARGET, savedGuestToken, true)
    else {
      setRoomInput(normalized)
      setMessage('No access key for this lobby was found on this device. Ask for your personal recovery link.')
    }
  }

  const startRandomMatchmaking = () => {
    if (!playerName.trim()) {
      setMessage('Enter your name first.')
      return
    }
    if (!supabase) {
      setMessage('Matchmaking is unavailable because Supabase is not configured.')
      return
    }

    const token = localStorage.getItem('push-battle-matchmaking-token') || makeRecoveryToken()
    matchmakingCancelRequestedRef.current = false
    localStorage.setItem('push-battle-matchmaking-token', token)
    localStorage.setItem('push-battle-name', cleanName(playerName))
    setMatchmakingToken(token)
    setMatchmakingError('')
    setMessage('')
    setHomeMode('home')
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
        setMatchmakingError(`Couldn't cancel the search. ${error.message}`)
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
        if (!matchmakingCancelRequestedRef.current) setMatchmakingError(`Search interrupted. ${error.message}`)
        return
      }
      if (matchmakingCancelRequestedRef.current) return

      const result = asMatchmakingResult(data)
      if (!result) {
        setMatchmakingError('Could not get the search status. Try again.')
        return
      }
      if (result.state === 'already_in_room') {
        localStorage.removeItem('push-battle-matchmaking-token')
        setMatchmakingToken('')
        setMessage('Leave your current lobby before looking for a random opponent.')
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
            setMatchmakingError(error instanceof Error ? `Search interrupted. ${error.message}` : 'Search interrupted because of a network error.')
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
        setMatchmakingError(error instanceof Error ? `Search interrupted. ${error.message}` : 'Search interrupted because of a network error.')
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
    if (view !== 'room' || !roomCode || (!isHost && !guestToken)) return
    if (!supabase) {
      setConnection('error')
      setMessage('Supabase is not configured. Add the project URL and publishable key to your environment variables.')
      return
    }

    const client = supabase
    let channel: BattleChannel | null = null
    let cancelled = false
    let reserved = false
    let retryTimer: number | undefined
    let retryDelay = 1000
    const restore = restoreOnly.current
    needsRestore.current = false
    channelReady.current = false
    const session = ++roomSession.current
    const token = isHost ? hostToken : guestToken
    const leave = () => client.rpc('leave_push_battle_room_v2', { p_room_code: roomCode, p_player_id: playerId, p_recovery_token: token })

    setConnection('connecting')
    setRoomAdmitted(false)
    setMessage('')

    const claimSeat = async () => {
      if (cancelled) return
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
        if (!error && lateAdmission?.allowed) await leave()
        return
      }
      if (error) {
        if (error.code && !error.code.startsWith('08') && error.code !== '57014') denyRoom('invalid')
        return
      }

      const admission = (Array.isArray(data) ? data[0] : data) as { allowed?: boolean; reason?: string } | null
      if (!admission?.allowed) {
        denyRoom(admission?.reason === 'room_full' ? 'full' : admission?.reason === 'host_not_found' ? 'offline' : 'invalid')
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

    }

    const setupRoom = async () => {
      if (cancelled || session !== roomSession.current) return
      if (!restore && !reserved) await claimSeat()
      if (cancelled || session !== roomSession.current) return
      const initialSnapshot = restore || reserved ? await syncMatchRef.current(restore) : null
      if (cancelled || session !== roomSession.current) return
      if (!initialSnapshot) {
        retryTimer = window.setTimeout(connect, retryDelay)
        retryDelay = Math.min(retryDelay * 2, 8000)
        return
      }

      reserved = true
      localStorage.setItem('push-battle-last-room-code', roomCode)
      setLastRoomCode(roomCode)
      if (isHost && hostToken) localStorage.setItem(`push-battle-host-token:${roomCode}`, hostToken)
      setRoomAdmitted(true)
      channel = client.channel(`push-battle:${roomCode}`, { config: { broadcast: { self: false }, private: false } })
      channelRef.current = channel
      channel
        .on('broadcast', { event: 'match_updated' }, () => { if (!cancelled) void syncMatchRef.current() })
        .on('broadcast', { event: 'hello' }, () => { void channel?.send({ type: 'broadcast', event: 'match_updated', payload: {} }) })
        .subscribe((status) => {
          if (cancelled || session !== roomSession.current) return
          channelReady.current = status === 'SUBSCRIBED'
          if (status === 'SUBSCRIBED') {
            void syncMatchRef.current()
            void channel?.send({ type: 'broadcast', event: 'hello', payload: {} })
            void channel?.send({ type: 'broadcast', event: 'match_updated', payload: { matchId: initialSnapshot.match_id } })
          } else {
            setConnection('connecting')
          }
        })
    }

    // Finish a previous claim or leave before reclaiming the same seat.
    const connect = () => {
      roomTransition.current = roomTransition.current.then(setupRoom).catch(() => {
        if (!cancelled) retryTimer = window.setTimeout(connect, 8000)
      })
    }
    connect()
    return () => {
      cancelled = true
      window.clearTimeout(retryTimer)
      const shouldLeave = reserved && session === roomSession.current
      roomSession.current++
      if (channel) {
        if (channelRef.current === channel) channelRef.current = null
        void client.removeChannel(channel)
      }
      if (shouldLeave) roomTransition.current = roomTransition.current.then(async () => { await leave() }).catch(() => undefined)
    }
  }, [denyRoom, roomCode, playerId, playerName, isHost, hostToken, guestToken, view])

  useEffect(() => {
    if (!roomCode || !roomAdmitted || !supabase) return
    const client = supabase
    const token = isHost ? hostToken : guestToken
    const session = roomSession.current
    let heartbeatInFlight = false
    const heartbeat = async () => {
      if (heartbeatInFlight || session !== roomSession.current || !navigator.onLine) return
      heartbeatInFlight = true
      try {
        const { data, error } = await client.rpc('heartbeat_push_battle_room_v2', {
          p_room_code: roomCode,
          p_player_id: playerId,
          p_recovery_token: token,
        })
        if (session !== roomSession.current) return
        if (error?.message === 'participant_not_admitted') {
          needsRestore.current = true
          setConnection('connecting')
        } else if (handleRoomError(error, session)) return
        else if (error) {
          setConnection('connecting')
          return
        } else if (data === false) {
          denyRoom('moved')
          return
        }
        if (await syncMatchRef.current()) await flushOutboxRef.current()
      } finally {
        heartbeatInFlight = false
      }
    }
    const offline = () => setConnection('connecting')
    const visible = () => { if (!document.hidden) void heartbeat() }
    const interval = window.setInterval(heartbeat, 8000)
    window.addEventListener('offline', offline)
    window.addEventListener('online', heartbeat)
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.clearInterval(interval)
      window.removeEventListener('offline', offline)
      window.removeEventListener('online', heartbeat)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [roomCode, roomAdmitted, playerId, isHost, hostToken, guestToken, handleRoomError, denyRoom])

  useEffect(() => {
    if (roomAdmitted && connection === 'connected' && matchId) void flushOutbox()
  }, [roomAdmitted, connection, matchId, flushOutbox])

  const toggleReady = async () => {
    if (!supabase || !roomAdmitted || !matchId) return
    const session = roomSession.current
    const { error } = await supabase.rpc('set_push_battle_ready_v1', {
      p_room_code: roomCode,
      p_player_id: playerId,
      p_recovery_token: isHost ? hostToken : guestToken,
      p_match_id: matchId,
      p_ready: !localReady,
    })
    if (handleRoomError(error, session)) return
    if (error) { setMessage(`Couldn't save your ready status: ${error.message}`); return }
    await syncMatchRef.current()
    await broadcast('match_updated', { matchId })
  }

  const runMatchAction = async (action: 'start' | 'pause' | 'resume') => {
    if (!supabase || !roomAdmitted || !matchId) return
    const session = roomSession.current
    const { error } = await supabase.rpc('set_push_battle_match_action_v1', {
      p_room_code: roomCode,
      p_player_id: playerId,
      p_recovery_token: isHost ? hostToken : guestToken,
      p_match_id: matchId,
      p_action: action,
    })
    if (handleRoomError(error, session)) return
    if (error) { setMessage(`Couldn't update the match: ${error.message}`); return }
    await syncMatchRef.current()
    await broadcast('match_updated', { matchId, action })
  }

  const createNewMatch = async () => {
    if (!supabase || !isHost || !roomAdmitted || !matchId) return
    const session = roomSession.current
    const { error } = await supabase.rpc('create_new_push_battle_match_v1', {
      p_room_code: roomCode,
      p_player_id: playerId,
      p_recovery_token: hostToken,
      p_match_id: matchId,
    })
    if (handleRoomError(error, session)) return
    if (error) { setMessage(`Couldn't start a new round: ${error.message}`); return }
    await syncMatchRef.current()
    await broadcast('match_updated', { action: 'new_match' })
  }

  const clearStaleOutbox = async () => {
    try {
      await clearRepEventsForRoom(roomCode, matchId)
      setStaleOutboxCount(0)
      setMessage('The old local queue was cleared.')
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not clear the local queue.')
    }
  }

  const leaveRoom = () => {
    setMessage('')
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
      setMessage("Couldn't copy the link. You can send the lobby code manually: " + roomCode)
    }
  }

  const copyRecoveryLink = async () => {
    if (!recoveryUrl) return
    try {
      await navigator.clipboard.writeText(recoveryUrl)
      setRecoveryCopied(true)
      window.setTimeout(() => setRecoveryCopied(false), 1800)
    } catch {
      setMessage("Couldn't copy your personal recovery link. Open it manually on your other device: " + recoveryUrl)
    }
  }

  if (view === 'matchmaking') {
    const error = matchmakingError || (!supabase ? 'Matchmaking is unavailable because Supabase is not configured.' : '')
    const cancelling = matchmakingCancelling
    return (
      <main className="pb-frame">
        <div className="world">
          <EntryHeader />
          <section className="status-stage">
            {cancelling || error ? (
              <div className="status-icon" aria-hidden="true">
                {cancelling ? <X size={26} /> : <TriangleAlert size={26} />}
              </div>
            ) : <div className="search-pulse" aria-hidden="true" />}
            <div className="legend">Random match · First to 25</div>
            <h1 role="status">
              <span className="word">{cancelling ? 'Cancelling' : error ? 'Search' : 'Finding an'}</span>{' '}
              <span className="word accent">{cancelling ? 'search…' : error ? 'interrupted.' : 'opponent.'}</span>
            </h1>
            {error && !cancelling ? (
              <p className="problem" role="alert">{error}</p>
            ) : (
              <p className="read">
                {cancelling ? 'Checking whether a match has already been made.'
                  : 'Your lobby opens automatically when another player is available.'}
              </p>
            )}
            <div className="form">
              {matchmakingError && !cancelling && (
                <button className="btnx" onClick={() => {
                  setMatchmakingError('')
                  setMatchmakingRetry((value) => value + 1)
                }}>
                  Retry search <ArrowRight className="glyph" />
                </button>
              )}
              <button className="cancel-search" onClick={() => void cancelRandomMatchmaking()} disabled={cancelling}>
                <X className="glyph" /> {cancelling ? 'Cancelling…' : 'Cancel search'}
              </button>
            </div>
          </section>
          <EntryFooter />
        </div>
      </main>
    )
  }

  if (view === 'denied') {
    const { icon: Icon, title, accent, detail } = lobbyDenials[denial]
    return (
      <main className="pb-frame">
        <div className="world">
          <EntryHeader />
          <section className="status-stage">
            <div className="status-icon" aria-hidden="true"><Icon size={26} /></div>
            <div className="legend">Lobby access</div>
            <h1 role="status">
              <span className="word">{title}</span>{' '}
              <span className="word accent">{accent}</span>
            </h1>
            <p className="read">{detail}</p>
            <div className="form">
              <div className="strip"><span>Lobby code</span><b>{roomCode}</b></div>
              <button className="btnx" onClick={leaveRoom}>
                Back to home <ArrowRight className="glyph" />
              </button>
            </div>
          </section>
          <EntryFooter />
        </div>
      </main>
    )
  }

  if (view === 'room' && !roomAdmitted && connection !== 'error') {
    return (
      <main className="pb-frame">
        <div className="world">
          <EntryHeader />
          <section className="status-stage">
            <div className="search-pulse" aria-hidden="true" />
            <div className="legend">Lobby {roomCode}</div>
            <h1 role="status"><span className="word">{restoreOnly.current ? 'Returning to' : 'Opening'}</span> <span className="word accent">lobby…</span></h1>
            <p className="read">Checking your place and loading the match.</p>
            <button className="bare" onClick={leaveRoom}><ArrowLeft className="glyph" /> Back to home</button>
          </section>
          <EntryFooter />
        </div>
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
        onScore={(score) => { if (score > localScoreRef.current) void recordLocalRep() }}
        onReset={() => { void createNewMatch() }}
        staleOutboxCount={staleOutboxCount}
        onClearStaleOutbox={() => { void clearStaleOutbox() }}
      />
    )
  }

  const invite = view === 'join'
  const recovery = invite && Boolean(hostToken || guestToken)
  const home = !invite && homeMode === 'home'
  const byCode = homeMode === 'code'
  const challenge = homeMode === 'challenge' && challengeTarget !== null
  const hasName = Boolean(playerName.trim())
  const target = Number(targetInput)
  const validTarget = Number.isFinite(target) && target >= MIN_TARGET && target <= MAX_TARGET
  const title = invite ? (recovery ? ['Welcome', 'back.'] : ['Join the', 'lobby.'])
    : home ? ['Push', 'Battle'] : byCode ? ['Join by', 'code.']
    : challenge ? ['Take the', 'challenge.'] : ['Private', 'lobby.']

  const showMode = (mode: typeof homeMode) => {
    setMessage('')
    if (invite) {
      setView('home')
      setRoomInput('')
      setHostToken('')
      setGuestToken('')
      window.history.replaceState({}, '', window.location.pathname)
    }
    if (mode === 'home' && challengeTarget !== null) {
      setChallengeTarget(null)
      setTargetInput(String(PRIVATE_TARGET))
      window.history.replaceState({}, '', window.location.pathname)
    }
    if (mode === 'private') setTargetInput(String(PRIVATE_TARGET))
    setHomeMode(mode)
  }

  return (
    <main className="pb-frame">
      <div className="world entry" key={homeMode}>
        <EntryHeader />
        <section className="intro">
          <div className={home ? 'deck home' : 'deck'}>
            <div className={home ? 'coverArt homeCover' : 'coverArt'} aria-hidden="true" />
            {!home && !invite && (
              <button className="bare backlink" onClick={() => showMode(challengeTarget === null ? 'home' : 'challenge')}>
                <ArrowLeft className="glyph" />{byCode && challengeTarget !== null ? 'Back to challenge' : 'Back to home'}
              </button>
            )}
            <div className="legend">
              {invite ? (recovery ? 'Private recovery link' : 'Personal invite')
                : home ? '1 on 1 / Push-up duel' : challenge ? 'You’ve been challenged' : 'Play a friend'}
            </div>
            <h1 className={home ? 'main-heading mast' : 'main-heading'}>
              <span className="word">{title[0]}</span> <span className="word accent">{title[1]}</span>
            </h1>
            <p className="read">
              {invite ? (recovery ? 'Use your personal link to reclaim your place.' : 'Your invite includes the lobby code. Add your name to join.')
                : home ? 'First to 25 push-ups wins.' : byCode ? 'Enter the code your friend sent you.'
                : challenge ? `The challenge is ${challengeTarget} push-ups. Send your new invite back to the challenger.`
                : 'Set the same goal for both players.'}
            </p>
            <div className="form">
              {message && <div className="problem" role="alert">{message}</div>}
              {invite && <div className="strip"><span>Lobby code</span><b>{roomInput}</b></div>}
              <label className="namefield">
                <span className="micro">Your name</span>
                <input id="player-name" value={playerName} onChange={(e) => setPlayerName(e.target.value)}
                  placeholder="Enter your name" autoComplete="off" maxLength={18} />
              </label>
              {invite ? (
                <>
                  <button className="btnx" disabled={!hasName || roomInput.length < 4}
                    onClick={() => enterRoom(roomInput, Boolean(hostToken), DEFAULT_TARGET, hostToken || undefined)}>
                    {recovery ? 'Return to lobby' : 'Join lobby'} <ArrowRight className="glyph" />
                  </button>
                  <button className="bare" onClick={() => showMode('home')}>Start your own match</button>
                </>
              ) : home ? (
                <>
                  <button className="btnx" onClick={startRandomMatchmaking} disabled={!hasName}>
                    Find an opponent <ArrowRight className="glyph" />
                  </button>
                  <div className="duo home-nav">
                    <button className="bare" onClick={() => showMode('private')}>Create lobby <ArrowUpRight className="glyph" /></button>
                    <button className="bare" onClick={() => showMode('code')}>Join by code <ArrowUpRight className="glyph" /></button>
                  </div>
                  {lastRoomCode && (
                    <button className="bare return-lobby" onClick={returnToLastRoom} disabled={!hasName}>
                      <RefreshCw className="glyph" /> Return to lobby <b>{lastRoomCode}</b>
                    </button>
                  )}
                </>
              ) : byCode ? (
                <>
                  <div className="code-field">
                    <label className="micro" htmlFor="room-code">Friend’s lobby code</label>
                    <span className="code-line">
                      <input id="room-code" value={roomInput} placeholder="ABC123" maxLength={8} autoComplete="off"
                        onChange={(e) => setRoomInput(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8))} />
                      <button className="btnx" onClick={enterRoomByCode} disabled={!hasName || roomInput.length < 4}>
                        Join <ArrowRight className="glyph" />
                      </button>
                    </span>
                  </div>
                  {lastRoomCode && challengeTarget === null && (
                    <div className="strip foot">
                      <span>Last lobby &nbsp; <b>{lastRoomCode}</b></span>
                      <button className="bare" onClick={returnToLastRoom} disabled={!hasName}>
                        Return <ArrowRight className="glyph" />
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <label>
                    <span className="micro">Target per player · {MIN_TARGET}–{MAX_TARGET}</span>
                    <input id="target-count" type="number" inputMode="numeric" min={MIN_TARGET} max={MAX_TARGET}
                      value={targetInput} onChange={(e) => setTargetInput(e.target.value)} />
                  </label>
                  <div className="target-list">
                    {[25, 50, 100, 200, 500].map((value) => (
                      <button key={value} aria-pressed={target === value} onClick={() => setTargetInput(String(value))}>
                        {value}
                      </button>
                    ))}
                  </div>
                  <button className="btnx" disabled={!hasName || !validTarget}
                    onClick={() => enterRoom(makeRoomCode(), true, target)}>
                    {challenge ? 'Answer challenge' : 'Create private lobby'} <ArrowRight className="glyph" />
                  </button>
                  <button className="bare" onClick={() => showMode('code')}>Join by code <ArrowUpRight className="glyph" /></button>
                </>
              )}
              {!isSupabaseConfigured && <div className="problem">Connect Supabase to play across devices.</div>}
            </div>
          </div>
        </section>
        <EntryFooter />
      </div>
    </main>
  )
}

function EntryHeader() {
  return (
    <header className="bar">
      <BattleBrand />
      <span className="note"><LockKeyhole className="glyph" />Video stays private</span>
    </header>
  )
}

function EntryFooter() {
  return (
    <footer className="tail">
      <span className="note"><Camera className="glyph" />Your camera counts each rep</span>
      <span className="long">Live scores &nbsp; / &nbsp; No account needed</span>
    </footer>
  )
}

const brandPath = "M0 30 14 2h15l-7 13h8L37 2h11L34 30H19l6-11h-7l-6 11Z"

function BattleBrand() {
  return (
    <span className="brand">
      <svg className="symbol" viewBox="0 0 48 32" fill="currentColor" aria-hidden="true">
        <path d={brandPath} />
      </svg>
      PUSH BATTLE
    </span>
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
  if (!context) throw new Error('Could not prepare the result image.')

  const photo = new Image()
  photo.src = portrait
  await Promise.all([
    photo.decode(),
    document.fonts.load('400 170px PBAnton'),
    document.fonts.load('800 52px PBText'),
    document.fonts.load('italic 900 56px PBText'),
  ])

  const ink = '#f5f5ef'
  const lime = '#caff30'
  context.fillStyle = '#050505'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.globalAlpha = 0.38
  const side = canvas.height
  context.drawImage(photo, (canvas.width - side) / 2, 0, side, side)
  context.globalAlpha = 1
  context.textAlign = 'center'
  context.textBaseline = 'middle'

  const text = (value: string, x: number, y: number, font: string, color = ink, maxWidth = 940) => {
    context.font = font
    context.fillStyle = color
    context.fillText(value, x, y, maxWidth)
  }

  context.save()
  context.translate(272, 98)
  context.transform(1, 0, -0.105, 1, 0, 0)
  context.scale(3, 3)
  context.fillStyle = lime
  context.fill(new Path2D(brandPath))
  context.restore()
  text('PUSH BATTLE', 632, 148, 'italic 900 56px PBText')
  text(`MATCH COMPLETE · FIRST TO ${data.target}`, 540, 450, '700 38px PBText', lime)
  const title = data.outcome.toUpperCase()
  context.font = '400 170px PBAnton'
  const titleSize = Math.min(170, 920 * 170 / context.measureText(title).width)
  text(title, 540, 640, `400 ${titleSize}px PBAnton`)

  const player = (name: string, score: number, left: boolean) => {
    const x = left ? 272 : 808
    const color = left ? lime : ink
    const start = left ? 68 : 604
    const progress = 408 * Math.min(1, score / data.target)
    text(name, x, 830, '750 50px PBText', ink, 408)
    text(String(score), x, 1010, '400 190px PBAnton', color, 408)
    context.fillStyle = '#474747'
    context.fillRect(start, 1150, 408, 11)
    context.fillStyle = color
    context.fillRect(left ? start : start + 408 - progress, 1150, progress, 11)
    text('REPS', x, 1220, '700 36px PBText', '#d2d2ce')
  }
  player(data.playerName, data.playerScore, true)
  player(data.opponentName, data.opponentScore, false)
  text('VS', 540, 1010, 'italic 700 48px PBText', '#d2d2ce')
  text('Can you beat this score?', 540, 1540, '800 64px PBText')
  text(data.appUrl, 540, 1800, '600 40px PBText')

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
  if (!blob) throw new Error('Could not save the result card.')
  return new File([blob], 'push-battle-result.png', { type: 'image/png' })
}

function BattleRoom(props: BattleRoomProps) {
  const {
    roomCode, recoveryUrl, isHost, name, remote, remoteName, localReady, remoteReady, started, isLive, matchStatus,
    localScore, remoteScore, target, connection, copied, recoveryCopied, onCopy, onCopyRecovery, onBack, onReady,
    onStart, onPause, onResume, onScore, onReset, staleOutboxCount, onClearStaleOutbox,
  } = props
  const [cameraActive, setCameraActive] = useState(false)
  const [cameraBusy, setCameraBusy] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [cameraFacing, setCameraFacing] = useState<'user' | 'environment'>('environment')
  const [mirrorFrontCamera, setMirrorFrontCamera] = useState(false)
  const [activeDurationMs, setActiveDurationMs] = useState(0)
  const [timerActive, setTimerActive] = useState(false)
  const [poseStatus, setPoseStatus] = useState('Camera is off')
  const [angle, setAngle] = useState<number | null>(null)
  const [counterPhase, setCounterPhase] = useState<'up' | 'down' | 'finding'>('finding')
  const [showSkeletonInfo, setShowSkeletonInfo] = useState(false)
  const [resultActionBusy, setResultActionBusy] = useState(false)
  const [resultActionMessage, setResultActionMessage] = useState('')
  const videoRef = useRef<HTMLVideoElement>(null)
  const previewScoreRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const score = previewScoreRef.current
    if (cameraActive && score?.offsetHeight) {
      score.scrollIntoView({ block: 'start', behavior: 'instant' })
    }
  }, [cameraActive, started, isLive])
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
    setPoseStatus('Requesting camera access…')
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('This browser does not support camera access. Open the site over HTTPS in Safari or Chrome.')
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
      if (!videoRef.current) throw new Error('Video stream not found.')
      videoRef.current.srcObject = stream
      await videoRef.current.play()
      setPoseStatus('Loading pose detection…')
      const landmarker = await createPoseLandmarker()
      if (!videoRef.current || streamRef.current !== stream) {
        landmarker.close()
        return
      }
      landmarkerRef.current = landmarker
      counterRef.current.reset(scoreRef.current)
      lastVideoTimeRef.current = -1
      setCameraActive(true)
      setPoseStatus('Stand sideways to the camera and get into the top position.')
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
            setPoseStatus("Can't see your arm. Keep your shoulder, elbow, and wrist in view.")
          } else {
            setPoseStatus(update.phase === 'down' ? 'At the bottom — push back up.' : update.phase === 'finding' ? 'Get into the top push-up position.' : 'Position locked. Start pushing!')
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
      setCameraError(error instanceof Error ? error.message : 'Could not start the camera.')
      setPoseStatus('Camera is off')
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
  const opponentName = remote?.name || remoteName || 'Opponent'
  const resultOutcome = localWon && remoteWon
    ? 'Both hit the target'
    : localWon
      ? `${name} wins`
      : remoteWon
        ? `${opponentName} wins`
        : 'Match complete'
  const resultTitle = localWon && !remoteWon ? 'You win' : resultOutcome
  const challengeUrl = `${window.location.origin}${window.location.pathname}?challenge=1&target=${target}`
  const resultCaption = `${name} ${localScore} — ${remoteScore} ${opponentName}. Can you beat this score? Take the challenge: ${challengeUrl}`

  useEffect(() => {
    if (matchStatus === 'completed') stopCamera()
    else setResultActionMessage('')
  }, [matchStatus, stopCamera])

  const getResultCardFile = () => createResultCardFile({
    playerName: name,
    opponentName,
    playerScore: localScore,
    opponentScore: remoteScore,
    target,
    outcome: resultTitle,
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
        setResultActionMessage('Result card downloaded. Caption and challenge link copied.')
      } catch {
        setResultActionMessage(`Result card downloaded. Challenge link: ${challengeUrl}`)
      }
    } catch (error) {
      setResultActionMessage(error instanceof Error ? error.message : 'Could not save the result card.')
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
            title: 'Push Battle result',
            text: resultCaption,
          })
          setResultActionMessage('Result card shared.')
          return
        } catch (error) {
          if (error instanceof DOMException && error.name === 'AbortError') return
        }
      }

      downloadResultFile(file)
      try {
        await navigator.clipboard.writeText(resultCaption)
        setResultActionMessage('Result card downloaded. Caption and challenge link copied.')
      } catch {
        setResultActionMessage(`Result card downloaded. Challenge link: ${challengeUrl}`)
      }
    } catch (error) {
      setResultActionMessage(error instanceof Error ? error.message : 'Could not prepare the result card.')
    } finally {
      setResultActionBusy(false)
    }
  }

  const connected = connection === 'connected'
  const pauseControl = isLive ? (
    <button className="btnx" onClick={onPause} disabled={!connected}><Pause size={16}/> Pause</button>
  ) : matchStatus === 'paused' && isHost ? (
    <button className="btnx" onClick={onResume} disabled={!remote || !connected}><Play size={16} fill="currentColor"/> Resume</button>
  ) : null
  const pauseHint = matchStatus !== 'paused' ? '' : !connected ? 'Reconnecting…'
    : !remote ? 'Waiting for opponent to reconnect.' : !isHost ? 'Waiting for the host to tap Resume.' : ''
  const lobbyStatus = !connected ? (connection === 'connecting' ? 'Connecting…' : 'Connection lost')
    : !remote ? 'Waiting for a friend' : bothReady ? 'Both ready'
    : localReady ? 'Waiting for opponent' : 'Get ready'
  const guidance = !cameraActive && !localReady ? 'Turn on your camera to mark yourself ready.'
    : !isHost ? 'The host starts the match when both players are ready.'
    : !remote ? 'Send the invite link to your friend.'
    : bothReady ? 'Both players are ready. You can start the match.'
    : 'Both players need to be ready to start.'

  return (
    <main className="pb-frame lobby">
      <div className="world">
        <header className="bar">
          <button className="bare leave" onClick={onBack}><ArrowLeft size={16}/> Leave lobby</button>
          <BattleBrand />
          <span className={connected ? 'online' : 'online disconnected'} role="status">
            {connected ? 'Connected' : connection === 'connecting' ? 'Reconnecting' : 'Offline'}
          </span>
        </header>
        <div className="room">
          {props.message && <div className="problem" role="status">{props.message}</div>}
          {connection === 'error' && !props.message && <div className="problem" role="alert">Couldn’t connect to the lobby. Check your internet connection.</div>}
          {staleOutboxCount > 0 && (
            <div className="problem">
              This lobby has {staleOutboxCount} reps from a previous round.
              <button className="bare" onClick={onClearStaleOutbox}>Clear queue</button>
            </div>
          )}
          {matchStatus === 'completed' ? (
            <section className="finish" aria-label="Match result">
              <div className="legend">Match complete · First to {target}</div>
              <h1 className={resultTitle.length > 13 ? 'long-result' : ''}>{resultTitle}</h1>
              <div className={target > 99 ? 'players large' : 'players'}>
                <div className="side">
                  <span className="who">{name}</span>
                  <span className="score">{localScore}</span>
                  <div className="rule"><span style={{ width: `${localScore / target * 100}%` }} /></div>
                  <span className="micro">Reps</span>
                </div>
                <span className="versus">VS</span>
                <div className="side">
                  <span className="who">{opponentName}</span>
                  <span className="score">{remoteScore}</span>
                  <div className="rule"><span style={{ width: `${remoteScore / target * 100}%` }} /></div>
                  <span className="micro">Reps</span>
                </div>
              </div>
              <p>Can you beat this score?</p>
              <div className="form">
                <div className="actions">
                  <button className="btnx" onClick={() => void shareResultCard()} disabled={resultActionBusy}>
                    {resultActionBusy ? <LoaderCircle className="spin" size={17}/> : <Share2 size={17}/>}
                    {resultActionBusy ? 'Preparing…' : 'Share result'}
                  </button>
                  <button className="secondary" onClick={() => void downloadResultCard()} disabled={resultActionBusy}>
                    <Download size={17}/> Download
                  </button>
                </div>
                {isHost ? (
                  <button className="secondary" onClick={onReset} disabled={!connected}>
                    <RefreshCw size={16}/> New round
                  </button>
                ) : <p>Waiting for the host to start a new round.</p>}
                <p>Active time · {formatDuration(activeDurationMs)}</p>
                {resultActionMessage && <p className="result-action-message" role="status">{resultActionMessage}</p>}
              </div>
            </section>
          ) : (
            <>
              <section className="roomline">
                <div className="keyline"><span className="micro">Lobby</span><strong>{roomCode}</strong></div>
                <div className="links">
                  <button className={remote ? 'bare' : 'bare invite-focus'} onClick={onCopy} disabled={!connected}>
                    {copied ? <Check size={16}/> : <Copy size={16}/>} {copied ? 'Copied' : 'Invite a friend'}
                  </button>
                  <button className="bare transfer" onClick={onCopyRecovery} disabled={!connected || !recoveryUrl}>
                    {recoveryCopied ? <Check size={16}/> : <LockKeyhole size={16}/>}
                    {recoveryCopied ? 'Link ready' : 'Move to another device'}
                  </button>
                </div>
              </section>
              <div className="duel">
                <section className="panel">
                  <div className="legend">First to {target}{isLive && ` · ${total} / ${target * 2} total`}</div>
                  <h1 aria-live="polite">
                    {!started ? lobbyStatus : localWon || remoteWon ? resultTitle : isLive ? 'Match live' : 'Match paused'}
                  </h1>
                  <div className={target > 99 ? 'players large' : 'players'}>
                    <div className="side">
                      <span className="who">{name} <small>YOU</small></span>
                      <span className="score">{localScore}<i> / {target}</i></span>
                      <div className="rule"><span style={{ width: `${Math.min(100, localScore / target * 100)}%` }}/></div>
                      <span className="micro">{localWon ? 'Target reached' : started ? 'Your score' : localReady ? 'Ready' : 'Not ready'}</span>
                    </div>
                    <span className="versus">VS</span>
                    <div className="side">
                      <span className="who">{opponentName}</span>
                      <span className="score">{remote || started ? <>{remoteScore}<i> / {target}</i></> : '–'}</span>
                      <div className="rule"><span style={{ width: `${Math.min(100, remoteScore / target * 100)}%` }}/></div>
                      <span className="micro">{remoteWon ? 'Target reached' : !remote ? 'Waiting' : started ? 'Their score' : remoteReady ? 'Ready' : 'Connected'}</span>
                    </div>
                  </div>
                  {!started ? (
                    <>
                      <div className="actions">
                        <button className={localReady || !cameraActive ? 'secondary' : 'btnx'} onClick={onReady} disabled={!cameraActive}>
                          {localReady ? 'Undo ready' : "I’m ready"} <Check size={16}/>
                        </button>
                        {isHost && (
                          <button className={bothReady ? 'btnx' : 'secondary'} onClick={onStart} disabled={!bothReady}>
                            Start match <ArrowRight size={16}/>
                          </button>
                        )}
                      </div>
                      <p className="guidance">{guidance}</p>
                    </>
                  ) : (
                    <section className="match-actions">
                      <div className="timer">
                        <span>Active time</span>
                        <b>{formatDuration(activeDurationMs)}</b>
                        <span>{timerActive ? 'Active' : activeDurationMs > 0 || !isLive ? 'Paused' : 'Waiting for motion'}</span>
                      </div>
                      {pauseControl && <div className="actions">{pauseControl}</div>}
                      {pauseHint && <p className="guidance">{pauseHint}</p>}
                    </section>
                  )}
                </section>
                <section className="viewfinder" aria-label="Your camera">
                  <div className="device">
                    <button disabled={cameraBusy} aria-pressed={cameraFacing === 'environment'} onClick={() => { if (cameraFacing !== 'environment') { if (cameraActive) void switchCamera(); else setCameraFacing('environment') } }}>Rear</button>
                    <button disabled={cameraBusy} aria-pressed={cameraFacing === 'user'} onClick={() => { if (cameraFacing !== 'user') { if (cameraActive) void switchCamera(); else setCameraFacing('user') } }}>Front</button>
                    <button onClick={() => void switchCamera()} disabled={cameraBusy} aria-label="Switch camera"><SwitchCamera size={16}/></button>
                    {cameraFacing === 'user' && (
                      <button type="button" aria-pressed={mirrorFrontCamera} disabled={cameraBusy}
                        onClick={() => setMirrorFrontCamera((value) => !value)}>
                        {mirrorFrontCamera ? 'Mirror on' : 'Mirror off'}
                      </button>
                    )}
                  </div>
                  {cameraActive && (
                    <div className="preview-score" ref={previewScoreRef} role="group" aria-label="Match score">
                      <span>YOU <b>{localScore}</b></span>
                      {pauseControl || <span>{matchStatus === 'paused' ? 'Paused' : `First to ${target}`}</span>}
                      <span><b>{remote || started ? remoteScore : '–'}</b> RIVAL</span>
                      {pauseHint && <p role="status">{pauseHint}</p>}
                    </div>
                  )}
                  <div className="lens">
                    <video ref={videoRef} className={`camera-video ${cameraActive ? 'active' : ''} ${cameraFacing === 'user' ? 'front-camera' : ''} ${cameraFacing === 'user' && mirrorFrontCamera ? 'mirrored' : ''}`} playsInline muted />
                    {!cameraActive && <div className="video-placeholder"><Camera size={35} aria-label="Camera off"/></div>}
                    {cameraActive && <div className="camera-overlay"><span>{counterPhase === 'down' ? 'DOWN' : counterPhase === 'up' ? 'UP' : 'FINDING POSE'}</span>{angle !== null && <span>{Math.round(angle)}°</span>}</div>}
                  </div>
                  <p className="pose-status" role="status">
                    {cameraActive || cameraBusy ? poseStatus : 'Place your phone to the side. Keep your shoulder, elbow and wrist in view.'}
                  </p>
                  {cameraError && <div className="problem" role="alert">{cameraError}</div>}
                  {!cameraActive ? (
                    <button className="btnx enable-camera" onClick={() => void startCamera()} disabled={cameraBusy}>
                      {cameraBusy ? <><LoaderCircle className="spin" size={18}/> Starting…</> : <><Camera size={18}/> Turn on camera <ArrowRight className="glyph" /></>}
                    </button>
                  ) : (
                    <button className="secondary camera-toggle" onClick={stopCamera}><VideoOff size={17}/> Turn off camera</button>
                  )}
                </section>
              </div>
              <div className="tips">
                <span><LockKeyhole size={13}/> Keep your device transfer link private. Share only the invite.</span>
                <button className="bare" aria-expanded={showSkeletonInfo} onClick={() => setShowSkeletonInfo(!showSkeletonInfo)}>
                  {showSkeletonInfo ? '▾ Hide setup tips' : '▸ How should I position my phone?'}
                </button>
                {showSkeletonInfo && (
                  <p>Set your phone on a stable surface beside you. Angle it toward your body. Keep your shoulder, elbow and wrist in frame. Lower fully and return steadily to the top. If your phone lies flat, use the rear camera or tilt it toward you.</p>
                )}
              </div>
            </>
          )}
        </div>
        <footer className="tail">
          <span className="note"><LockKeyhole className="glyph"/> Video stays on this device</span>
          <span>Experimental counter · Stop if you feel pain or dizziness.</span>
        </footer>
      </div>
    </main>
  )
}
