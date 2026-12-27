import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft, Camera, Check, Copy, Dumbbell, LoaderCircle,
  LockKeyhole, Play, RefreshCw, ShieldCheck, Trophy, Users, VideoOff,
  Wifi, WifiOff,
} from 'lucide-react'
import type { PoseLandmarker } from '@mediapipe/tasks-vision'
import { createPoseLandmarker, PushupRepCounter } from './lib/poseCounter'
import { isSupabaseConfigured, supabase, type BattleChannel, type PlayerState } from './lib/supabase'

type View = 'home' | 'room'
type RemotePlayer = PlayerState | null

const TARGET = 500
const makeId = () => {
  const existing = localStorage.getItem('push-battle-player-id')
  if (existing) return existing
  const id = crypto.randomUUID()
  localStorage.setItem('push-battle-player-id', id)
  return id
}
const makeRoomCode = () => Math.random().toString(36).slice(2, 8).toUpperCase()
const cleanName = (name: string) => name.trim().slice(0, 18) || 'Игрок'

export default function App() {
  const playerId = useMemo(makeId, [])
  const [view, setView] = useState<View>('home')
  const [playerName, setPlayerName] = useState(localStorage.getItem('push-battle-name') || '')
  const [roomInput, setRoomInput] = useState(new URLSearchParams(window.location.search).get('room') || '')
  const [roomCode, setRoomCode] = useState('')
  const [isHost, setIsHost] = useState(false)
  const [remote, setRemote] = useState<RemotePlayer>(null)
  const [localReady, setLocalReady] = useState(false)
  const [remoteReady, setRemoteReady] = useState(false)
  const [started, setStarted] = useState(false)
  const [localScore, setLocalScore] = useState(0)
  const [remoteScore, setRemoteScore] = useState(0)
  const [connection, setConnection] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle')
  const [message, setMessage] = useState('')
  const [copied, setCopied] = useState(false)
  const channelRef = useRef<BattleChannel | null>(null)
  const localStateRef = useRef<PlayerState | null>(null)

  const displayName = cleanName(playerName)
  const shareUrl = roomCode ? `${window.location.origin}${window.location.pathname}?room=${roomCode}` : ''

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
      updatedAt: Date.now(),
    }
    localStateRef.current = state
    await broadcast('player_state', state as unknown as Record<string, unknown>)
  }, [broadcast, localReady, localScore, playerId, playerName])

  const enterRoom = (code: string, host: boolean) => {
    const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)
    if (!normalized) return
    if (!playerName.trim()) {
      setMessage('Сначала введи своё имя.')
      return
    }
    localStorage.setItem('push-battle-name', cleanName(playerName))
    setRoomCode(normalized)
    setIsHost(host)
    setRemote(null)
    setRemoteReady(false)
    setLocalReady(false)
    setStarted(false)
    setLocalScore(0)
    setRemoteScore(0)
    setView('room')
    window.history.replaceState({}, '', `${window.location.pathname}?room=${normalized}`)
  }

  useEffect(() => {
    if (!roomCode || !supabase) return
    const client = supabase
    setConnection('connecting')
    const channel = client.channel(`push-battle:${roomCode}`, {
      config: { broadcast: { self: false }, private: false },
    })
    channelRef.current = channel

    channel
      .on('broadcast', { event: 'player_state' }, ({ payload }) => {
        const state = payload as PlayerState
        if (!state || state.playerId === playerId) return
        setRemote(state)
        setRemoteScore(state.score || 0)
        setRemoteReady(Boolean(state.ready))
      })
      .on('broadcast', { event: 'hello' }, () => {
        const current = localStateRef.current
        if (current) void channel.send({ type: 'broadcast', event: 'player_state', payload: current })
      })
      .on('broadcast', { event: 'start' }, () => setStarted(true))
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
            updatedAt: Date.now(),
          }
          localStateRef.current = state
          void channel.send({ type: 'broadcast', event: 'hello', payload: { playerId } })
          void channel.send({ type: 'broadcast', event: 'player_state', payload: state })
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          setConnection('error')
        }
      })

    return () => {
      channelRef.current = null
      void client.removeChannel(channel)
    }
  }, [roomCode, playerId, playerName])

  useEffect(() => {
    if (roomCode && connection === 'connected') void sendLocalState()
  }, [localReady, localScore, roomCode, connection, sendLocalState])

  const toggleReady = () => {
    const next = !localReady
    setLocalReady(next)
    void sendLocalState(localScore, next)
  }

  const startBattle = async () => {
    if (!remote || !localReady || !remoteReady) return
    setStarted(true)
    await broadcast('start', { startedAt: Date.now() })
  }

  const addDemoRep = () => {
    setLocalScore((score) => {
      const next = Math.min(TARGET, score + 1)
      void sendLocalState(next, localReady)
      return next
    })
  }

  const leaveRoom = () => {
    setView('home')
    setRoomCode('')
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

  if (view === 'room') {
    return (
      <BattleRoom
        roomCode={roomCode}
        shareUrl={shareUrl}
        isHost={isHost}
        name={displayName}
        remote={remote}
        localReady={localReady}
        remoteReady={remoteReady}
        started={started}
        localScore={localScore}
        remoteScore={remoteScore}
        connection={connection}
        copied={copied}
        message={message}
        onCopy={copyInvite}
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
        <button className="primary-button" onClick={() => enterRoom(makeRoomCode(), true)} disabled={!playerName.trim()}>
          Создать комнату <span>→</span>
        </button>
        <div className="or-divider"><span/>ИЛИ<span/></div>
        <label className="field-label" htmlFor="room-code">КОД ДРУГА</label>
        <div className="join-row">
          <input id="room-code" className="text-input code-input" value={roomInput} onChange={(e) => setRoomInput(e.target.value.toUpperCase().slice(0, 8))} placeholder="ABC123" maxLength={8}/>
          <button className="secondary-button" onClick={() => enterRoom(roomInput, false)} disabled={!playerName.trim() || roomInput.trim().length < 4}>Войти</button>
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
  isHost: boolean
  name: string
  remote: RemotePlayer
  localReady: boolean
  remoteReady: boolean
  started: boolean
  localScore: number
  remoteScore: number
  connection: 'idle' | 'connecting' | 'connected' | 'error'
  copied: boolean
  message: string
  onCopy: () => void
  onBack: () => void
  onReady: () => void
  onStart: () => void
  onDemoRep: () => void
  onScore: (score: number) => void
  onReset: () => void
}

function BattleRoom(props: BattleRoomProps) {
  const {
    roomCode, isHost, name, remote, localReady, remoteReady, started,
    localScore, remoteScore, connection, copied, onCopy, onBack, onReady,
    onStart, onDemoRep, onScore, onReset,
  } = props
  const [cameraActive, setCameraActive] = useState(false)
  const [cameraBusy, setCameraBusy] = useState(false)
  const [cameraError, setCameraError] = useState('')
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

  useEffect(() => { scoreRef.current = localScore }, [localScore])
  useEffect(() => {
    startedRef.current = started
    // Reset the local detector at the beginning of a new round so movements
    // during camera setup/readiness are not counted.
    counterRef.current.reset()
    scoreRef.current = localScore
  }, [started])

  const stopCamera = useCallback(() => {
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

  const startCamera = async () => {
    setCameraBusy(true)
    setCameraError('')
    setPoseStatus('Запрашиваем доступ к камере…')
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Браузер не поддерживает доступ к камере. Открой сайт по HTTPS в Safari или Chrome.')
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      })
      streamRef.current = stream
      if (!videoRef.current) throw new Error('Не найден видеопоток.')
      videoRef.current.srcObject = stream
      await videoRef.current.play()
      setPoseStatus('Загружаем распознавание позы…')
      const landmarker = await createPoseLandmarker()
      landmarkerRef.current = landmarker
      counterRef.current.reset()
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
          if (update.visible) {
            setPoseStatus(update.phase === 'down' ? 'Нижняя позиция — возвращайся наверх.' : 'Положение распознано. Отжимайся!')
          } else {
            setPoseStatus('Не вижу руку. Отодвинь телефон и покажи плечо, локоть и запястье.')
          }
          if (startedRef.current && update.count !== scoreRef.current) {
            scoreRef.current = update.count
            onScore(update.count)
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

  const total = Math.min(TARGET, localScore + remoteScore)
  const localWon = localScore >= TARGET
  const remoteWon = remoteScore >= TARGET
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
          <div className="muted-small">Отправь другу ссылку или код</div>
        </div>
        <button className="copy-button" onClick={onCopy}>{copied ? <Check size={17}/> : <Copy size={17}/>} {copied ? 'Скопировано' : 'Пригласить'}</button>
      </section>

      <section className="scoreboard">
        <div className="score-player">
          <div className="player-avatar self-avatar">{name.slice(0, 1).toUpperCase()}</div>
          <div className="player-name">{name} <span className="you-label">ТЫ</span></div>
          <div className="player-score">{localScore}<small> / {TARGET}</small></div>
          <div className="score-bar"><span style={{ width: `${Math.min(100, localScore / TARGET * 100)}%` }}/></div>
          <div className="player-caption">{localWon ? 'ЦЕЛЬ ДОСТИГНУТА' : localReady ? 'ГОТОВ' : 'ТВОЙ СЧЁТ'}</div>
        </div>
        <div className="versus">VS</div>
        <div className="score-player">
          <div className="player-avatar opponent-avatar">{remote?.name?.slice(0, 1).toUpperCase() || '?'}</div>
          <div className="player-name">{remote?.name || 'Ожидаем друга'}</div>
          <div className="player-score">{remoteScore}<small> / {TARGET}</small></div>
          <div className="score-bar opponent-bar"><span style={{ width: `${Math.min(100, remoteScore / TARGET * 100)}%` }}/></div>
          <div className="player-caption">{remoteWon ? 'ЦЕЛЬ ДОСТИГНУТА' : remote ? remoteReady ? 'ГОТОВ' : 'ПОДКЛЮЧЁН' : 'НЕ В КОМНАТЕ'}</div>
        </div>
      </section>

      <section className="camera-card">
        <div className="camera-heading">
          <div><span className="eyebrow">ТВОЯ КАМЕРА</span><div className="camera-status">{cameraActive ? 'Распознавание активно' : 'Поставь телефон сбоку'}</div></div>
          <div className="camera-indicator">{cameraActive ? <span className="live-dot"/> : <Camera size={17}/>}</div>
        </div>
        <div className="video-frame">
          <video ref={videoRef} className={cameraActive ? 'camera-video active' : 'camera-video'} playsInline muted />
          {!cameraActive && <div className="video-placeholder"><Camera size={35}/><span>Предпросмотр камеры появится здесь</span></div>}
          {cameraActive && <div className="camera-overlay"><span>{counterPhase === 'down' ? 'DOWN' : counterPhase === 'up' ? 'UP' : 'FINDING POSE'}</span>{angle !== null && <span>{Math.round(angle)}°</span>}</div>}
        </div>
        <p className="pose-status">{poseStatus}</p>
        {cameraError && <div className="error-box">{cameraError}</div>}
        {!cameraActive ? (
          <button className="primary-button" onClick={startCamera} disabled={cameraBusy}>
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
            <div className="live-banner"><span className="live-dot"/> МАТЧ ИДЁТ <span className="live-total">{total} / {TARGET * 2} всего</span></div>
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
      <section className="privacy-note"><ShieldCheck size={17}/><span>Видео обрабатывается на твоём устройстве. Друг получает только счёт и статус игрока.</span></section>
      {props.message && <div className="inline-message">{props.message}</div>}
      <footer className="safety-note">Это экспериментальный счётчик. Проверяйте технику выполнения самостоятельно, делайте перерывы и прекращайте упражнение при боли или головокружении.</footer>
      <button className="text-button" onClick={() => setShowSkeletonInfo(!showSkeletonInfo)}>{showSkeletonInfo ? 'Скрыть подсказки' : 'Как правильно поставить телефон?'}</button>
      {showSkeletonInfo && <div className="hint-box">Поставь телефон на устойчивую поверхность сбоку от себя. Камера должна видеть плечо, локоть и запястье на протяжении всего движения. Полностью войди в кадр. На первой версии лучше считать только полные циклы движения.</div>}
    </main>
  )
}
