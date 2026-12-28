import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, Camera, Check, Copy, Dumbbell, LoaderCircle,
  LockKeyhole, Play, RefreshCw, ShieldCheck, Trophy, Users, VideoOff,
  Wifi, WifiOff, SwitchCamera,
} from 'lucide-react'
import type { PoseLandmarker } from '@mediapipe/tasks-vision'
import { createPoseLandmarker, PushupRepCounter } from './lib/poseCounter'
import { isSupabaseConfigured, supabase, type BattleChannel, type PlayerState } from './lib/supabase'

type View = 'home' | 'join' | 'room' | 'full'
type RemotePlayer = PlayerState | null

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

const makeRecoveryToken = () => `${crypto.randomUUID()}${crypto.randomUUID()}`.replace(/-/g, '')
const makeRoomCode = () => Math.random().toString(36).slice(2, 8).toUpperCase()
const cleanName = (name: string) => name.trim().slice(0, 18) || 'Игрок'

export default function App() {
  const playerId = useMemo(makeId, [])
  const initialInviteCode = useMemo(getInviteCode, [])
  const initialHostToken = useMemo(() => getHostRecoveryToken(initialInviteCode), [initialInviteCode])
  const initialGuestToken = useMemo(() => getGuestRecoveryToken(initialInviteCode), [initialInviteCode])
  const savedName = localStorage.getItem('push-battle-name') || ''
  const [view, setView] = useState<View>(() => initialInviteCode ? (savedName.trim() ? 'room' : 'join') : 'home')
  const [playerName, setPlayerName] = useState(savedName)
  const [roomInput, setRoomInput] = useState(initialInviteCode)
  const [targetInput, setTargetInput] = useState(String(DEFAULT_TARGET))
  const [matchTarget, setMatchTarget] = useState(DEFAULT_TARGET)
  const [roomCode, setRoomCode] = useState(initialInviteCode && savedName.trim() ? initialInviteCode : '')
  const [hostToken, setHostToken] = useState(initialHostToken)
  const [guestToken, setGuestToken] = useState(initialGuestToken)
  const [isHost, setIsHost] = useState(Boolean(initialHostToken || (!initialGuestToken && initialInviteCode && (sessionStorage.getItem(`push-battle-host:${initialInviteCode}`) === '1' || localStorage.getItem(`push-battle-host:${initialInviteCode}`) === '1'))))
  const [roomAdmitted, setRoomAdmitted] = useState(false)
  const [remote, setRemote] = useState<RemotePlayer>(null)
  const [localReady, setLocalReady] = useState(false)
  const [remoteReady, setRemoteReady] = useState(false)
  const [started, setStarted] = useState(false)
  const [localScore, setLocalScore] = useState(0)
  const [remoteScore, setRemoteScore] = useState(0)
  const [connection, setConnection] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle')
  const [message, setMessage] = useState('')
  const [copied, setCopied] = useState(false)
  const [recoveryCopied, setRecoveryCopied] = useState(false)
  const channelRef = useRef<BattleChannel | null>(null)
  const localStateRef = useRef<PlayerState | null>(null)
  const matchTargetRef = useRef(matchTarget)

  useEffect(() => { matchTargetRef.current = matchTarget }, [matchTarget])

  const displayName = cleanName(playerName)

  useEffect(() => {
    if (!roomCode || isHost || guestToken) return
    const token = makeRecoveryToken()
    localStorage.setItem(`push-battle-guest-token:${roomCode}`, token)
    setGuestToken(token)
  }, [roomCode, isHost, guestToken])

  useEffect(() => {
    if (roomCode && !isHost && guestToken) {
      localStorage.setItem(`push-battle-guest-token:${roomCode}`, guestToken)
    }
  }, [roomCode, isHost, guestToken])

  // Remove private bearer tokens from the address bar after reading them.
  useEffect(() => {
    if (!roomCode) return
    const params = new URLSearchParams(window.location.search)
    if (params.has('host') || params.has('guest')) {
      window.history.replaceState({}, '', `${window.location.pathname}?room=${roomCode}`)
    }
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

  const broadcast = useCallback(async (event: string, payload: Record<string, unknown>) => {
    const channel = channelRef.current
    if (!channel) return
    await channel.send({ type: 'broadcast', event, payload })
  }, [])

  const sendLocalState = useCallback(async (score = localScore, ready = localReady) => {
    const state: PlayerState = {
      playerId,
      name: cleanName(playerName),
      score,
      ready,
      target: matchTarget,
      isHost,
      updatedAt: Date.now(),
    }
    localStateRef.current = state
    await broadcast('player_state', state as unknown as Record<string, unknown>)
  }, [broadcast, isHost, localReady, localScore, matchTarget, playerId, playerName])

  const enterRoom = (code: string, host: boolean, requestedTarget = DEFAULT_TARGET, recoveryToken?: string) => {
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    if (!normalized) return
    if (!playerName.trim()) {
      setMessage('Сначала введи своё имя.')
      return
    }
    localStorage.setItem('push-battle-name', cleanName(playerName))
    const target = host ? Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.trunc(requestedTarget))) : DEFAULT_TARGET
    const token = host
      ? (recoveryToken || localStorage.getItem(`push-battle-host-token:${normalized}`) || makeRecoveryToken())
      : ''
    const nextGuestToken = host
      ? ''
      : (getGuestRecoveryToken(normalized) || makeRecoveryToken())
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
    matchTargetRef.current = target
    setMatchTarget(target)
    setRemote(null)
    setRemoteReady(false)
    setLocalReady(false)
    setStarted(false)
    setLocalScore(0)
    setRemoteScore(0)
    setView('room')
    // Keep only the public invite link in the address bar; private recovery
    // tokens are stored locally and copied only through the recovery button.
    window.history.replaceState({}, '', `${window.location.pathname}?room=${normalized}`)
  }

  // Entering a room code on the same browser should reclaim the role already
  // associated with that room. Host credentials take priority; otherwise the
  // existing guest flow reuses this browser's saved guest recovery token.
  const enterRoomByCode = () => {
    const normalized = roomInput.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    if (!normalized) return

    const savedHostToken = localStorage.getItem(`push-battle-host-token:${normalized}`) || ''
    if (savedHostToken) {
      enterRoom(normalized, true, DEFAULT_TARGET, savedHostToken)
      return
    }

    enterRoom(normalized, false)
  }

  useEffect(() => {
    if (!roomCode) return
    if (!isHost && !guestToken) return
    if (!supabase) {
      setConnection('error')
      setMessage('Supabase не настроен. Добавь URL и Publishable Key в переменные окружения.')
      return
    }

    const client = supabase
    let channel: BattleChannel | null = null
    let cancelled = false
    let reserved = false

    setConnection('connecting')
    setRoomAdmitted(false)
    setMessage('')

    const setupRoom = async () => {
      // Both participants have a private recovery token. The host keeps the
      // existing host claim RPC; the guest uses a new seat-2 recovery RPC.
      const { data, error } = isHost && hostToken
        ? await client.rpc('claim_push_battle_host_v4', {
            p_room_code: roomCode,
            p_player_id: playerId,
            p_player_name: cleanName(playerName),
            p_host_token: hostToken,
            p_target_count: matchTargetRef.current,
          })
        : await client.rpc('claim_push_battle_guest_v5', {
            p_room_code: roomCode,
            p_player_id: playerId,
            p_player_name: cleanName(playerName),
            p_guest_token: guestToken,
          })

      if (cancelled) {
        const lateAdmission = (Array.isArray(data) ? data[0] : data) as { allowed?: boolean } | null
        if (!error && lateAdmission?.allowed) {
          await client.rpc('leave_push_battle_room', { p_room_code: roomCode, p_player_id: playerId })
        }
        return
      }
      if (error) {
        setConnection('error')
        setMessage(`Не удалось проверить место в комнате. Проверь, что SQL-настройка PUSH BATTLE выполнена в Supabase. Детали: ${error.message}`)
        return
      }

      const admission = (Array.isArray(data) ? data[0] : data) as { allowed?: boolean; seat?: number; reason?: string; target_count?: number } | null
      if (!admission?.allowed) {
        setRoomAdmitted(false)
        setConnection('error')
        setView('full')
        return
      }
      reserved = true
      if (isHost && Number.isFinite(admission?.target_count)) {
        const recoveredTarget = Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.trunc(admission.target_count || DEFAULT_TARGET)))
        matchTargetRef.current = recoveredTarget
        setMatchTarget(recoveredTarget)
      }
      if (isHost && hostToken) localStorage.setItem(`push-battle-host-token:${roomCode}`, hostToken)
      setRoomAdmitted(true)
      setView('room')
      channel = client.channel(`push-battle:${roomCode}`, {
        config: { broadcast: { self: false }, private: false },
      })
      channelRef.current = channel
      channel
        .on('broadcast', { event: 'player_state' }, ({ payload }) => {
          const state = payload as PlayerState
          if (!state || state.playerId === playerId) return
          setRemote(state)
          if (state.isHost && Number.isFinite(state.target)) {
            setMatchTarget(Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.trunc(state.target || DEFAULT_TARGET))))
          }
          setRemoteScore(state.score || 0)
          setRemoteReady(Boolean(state.ready))
        })
        .on('broadcast', { event: 'hello' }, () => {
          const current = localStateRef.current
          if (current && channel) void channel.send({ type: 'broadcast', event: 'player_state', payload: current })
        })
        .on('broadcast', { event: 'start' }, ({ payload }) => {
          const data = payload as { target?: number }
          if (Number.isFinite(data?.target)) {
            setMatchTarget(Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.trunc(data.target || DEFAULT_TARGET))))
          }
          setStarted(true)
        })
        .on('broadcast', { event: 'reset' }, () => {
          setStarted(false)
          setLocalReady(false)
          setRemoteReady(false)
          setLocalScore(0)
          setRemoteScore(0)
        })
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            setConnection('connected')
            const state: PlayerState = {
              playerId,
              name: cleanName(playerName),
              score: 0,
              ready: false,
              target: matchTargetRef.current,
              isHost,
              updatedAt: Date.now(),
            }
            localStateRef.current = state
            void channel?.send({ type: 'broadcast', event: 'hello', payload: { playerId } })
            void channel?.send({ type: 'broadcast', event: 'player_state', payload: state })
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
      // Explicit leave releases the seat. If the browser closes unexpectedly,
      // the heartbeat timeout in SQL makes the seat available again.
      if (reserved) {
        void client.rpc('leave_push_battle_room', { p_room_code: roomCode, p_player_id: playerId })
      }
    }
  }, [roomCode, playerId, playerName, isHost, hostToken, guestToken])

  useEffect(() => {
    if (!roomCode || !roomAdmitted || !supabase) return
    const client = supabase
    let heartbeatInFlight = false
    const heartbeat = window.setInterval(async () => {
      if (heartbeatInFlight) return
      heartbeatInFlight = true
      try {
        const { data, error } = await client.rpc('heartbeat_push_battle_room', {
          p_room_code: roomCode,
          p_player_id: playerId,
        })
        if (!error && data === false) {
          setRoomAdmitted(false)
          setConnection('error')
          setMessage('Эта комната уже открыта на другом устройстве. Это подключение больше не управляет матчем.')
          const activeChannel = channelRef.current
          channelRef.current = null
          if (activeChannel) void client.removeChannel(activeChannel)
          setView('full')
        }
      } finally {
        heartbeatInFlight = false
      }
    }, 8000)
    return () => window.clearInterval(heartbeat)
  }, [roomCode, roomAdmitted, playerId])

  useEffect(() => {
    if (roomCode && roomAdmitted && connection === 'connected') void sendLocalState()
  }, [localReady, localScore, matchTarget, roomCode, roomAdmitted, connection, sendLocalState])

  const toggleReady = () => {
    const next = !localReady
    setLocalReady(next)
    void sendLocalState(localScore, next)
  }

  const startBattle = async () => {
    if (!remote || !localReady || !remoteReady) return
    setStarted(true)
    await broadcast('start', { startedAt: Date.now(), target: matchTarget })
  }

  const addDemoRep = () => {
    setLocalScore((score) => {
      const next = Math.min(matchTarget, score + 1)
      void sendLocalState(next, localReady)
      return next
    })
  }

  const leaveRoom = () => {
    setView('home')
    setRoomCode('')
    setRoomAdmitted(false)
    setRemote(null)
    setConnection('idle')
    setStarted(false)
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
        localReady={localReady}
        remoteReady={remoteReady}
        started={started}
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
        onStart={startBattle}
        onDemoRep={addDemoRep}
        onScore={(score) => { setLocalScore(score); void sendLocalState(score, localReady) }}
        onReset={async () => { setStarted(false); setLocalReady(false); setRemoteReady(false); setLocalScore(0); setRemoteScore(0); await broadcast('reset', {}) }}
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
        <div className="card-heading"><Users size={18}/><span>Создать соревнование</span></div>
        <label className="field-label" htmlFor="player-name">ТВОЁ ИМЯ</label>
        <input id="player-name" className="text-input" value={playerName} onChange={(e) => setPlayerName(e.target.value)} placeholder="Например, Алекс" maxLength={18}/>
        <label className="field-label" htmlFor="target-count">ЦЕЛЬ ДЛЯ КАЖДОГО ИГРОКА</label>
        <div className="target-presets">
          {[25, 50, 100, 200, 500].map((value) => (
            <button key={value} type="button" className={`target-chip ${Number(targetInput) === value ? 'selected' : ''}`} onClick={() => setTargetInput(String(value))}>{value}</button>
          ))}
        </div>
        <input id="target-count" className="text-input target-input" type="number" inputMode="numeric" min={MIN_TARGET} max={MAX_TARGET} value={targetInput} onChange={(e) => setTargetInput(e.target.value)} placeholder="Своё количество"/>
        <p className="muted-small">От {MIN_TARGET} до {MAX_TARGET} отжиманий. Другу автоматически передастся та же цель.</p>
        <button className="primary-button" onClick={() => enterRoom(makeRoomCode(), true, Number(targetInput) || DEFAULT_TARGET)} disabled={!playerName.trim() || !Number.isFinite(Number(targetInput)) || Number(targetInput) < MIN_TARGET || Number(targetInput) > MAX_TARGET}>
          Создать комнату <span>→</span>
        </button>
        <div className="or-divider"><span/>ИЛИ<span/></div>
        <label className="field-label" htmlFor="room-code">КОД ДРУГА</label>
        <div className="join-row">
          <input id="room-code" className="text-input code-input" value={roomInput} onChange={(e) => setRoomInput(e.target.value.toUpperCase().slice(0, 8))} placeholder="ABC123" maxLength={8}/>
          <button className="secondary-button" onClick={enterRoomByCode} disabled={!playerName.trim() || roomInput.trim().length < 4}>Войти</button>
        </div>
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
  localReady: boolean
  remoteReady: boolean
  started: boolean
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
  onDemoRep: () => void
  onScore: (score: number) => void
  onReset: () => void
}

function formatDuration(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
}

function BattleRoom(props: BattleRoomProps) {
  const {
    roomCode, recoveryUrl, isHost, name, remote, localReady, remoteReady, started,
    localScore, remoteScore, target, connection, copied, recoveryCopied, onCopy, onCopyRecovery, onBack, onReady,
    onStart, onDemoRep, onScore, onReset,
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
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const landmarkerRef = useRef<PoseLandmarker | null>(null)
  const rafRef = useRef<number | null>(null)
  const counterRef = useRef(new PushupRepCounter())
  const lastVideoTimeRef = useRef(-1)
  const scoreRef = useRef(localScore)
  const startedRef = useRef(started)
  const motionTimerRef = useRef({
    accumulatedMs: 0,
    segmentStartedAt: null as number | null,
    lastMotionAt: 0,
    lastAngle: null as number | null,
    lastUiSecond: -1,
  })

  useEffect(() => { scoreRef.current = localScore }, [localScore])
  useEffect(() => {
    startedRef.current = started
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
          if (startedRef.current && scoreRef.current < target && update.count !== scoreRef.current) {
            const safeScore = Math.min(target, update.count)
            scoreRef.current = safeScore
            onScore(safeScore)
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
          <div className="player-name">{remote?.name || 'Ожидаем друга'}</div>
          <div className="player-score">{remoteScore}<small> / {target}</small></div>
          <div className="score-bar opponent-bar"><span style={{ width: `${Math.min(100, remoteScore / target * 100)}%` }}/></div>
          <div className="player-caption">{remoteWon ? 'ЦЕЛЬ ДОСТИГНУТА' : remote ? remoteReady ? 'ГОТОВ' : 'ПОДКЛЮЧЁН' : 'НЕ В КОМНАТЕ'}</div>
        </div>
      </section>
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
          {(localWon || remoteWon) ? (
            <div className="winner-banner"><Trophy size={25}/><strong>{localWon && remoteWon ? 'ОБА ДОСТИГЛИ ЦЕЛИ!' : localWon ? 'ТЫ ПОБЕДИЛ!' : `${remote?.name || 'СОПЕРНИК'} ПОБЕДИЛ!`}</strong><span>Результат: {localScore} — {remoteScore}</span></div>
          ) : (
            <div className="live-banner"><span className="live-dot"/> МАТЧ ИДЁТ <span className="live-total">{total} / {target * 2} всего</span></div>
          )}
          <div className="action-row">
            <button className="secondary-button" onClick={onDemoRep} title="Тестовый счётчик без камеры">+1 тест</button>
            <button className="secondary-button" onClick={onReset}><RefreshCw size={16}/> Новый раунд</button>
          </div>
          <p className="muted-small centered">Кнопка +1 — только для проверки связи, не для официального результата.</p>
        </section>
      )}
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
