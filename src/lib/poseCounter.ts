import {
  FilesetResolver,
  PoseLandmarker,
  type NormalizedLandmark,
} from '@mediapipe/tasks-vision'

const WASM_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.4.0/wasm'
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task'

export type CounterUpdate = {
  angle: number | null
  phase: 'up' | 'down' | 'finding'
  visible: boolean
  count: number
}

function angleAtJoint(a: NormalizedLandmark, b: NormalizedLandmark, c: NormalizedLandmark): number {
  const bax = a.x - b.x
  const bay = a.y - b.y
  const bcx = c.x - b.x
  const bcy = c.y - b.y
  const dot = bax * bcx + bay * bcy
  const magA = Math.hypot(bax, bay)
  const magC = Math.hypot(bcx, bcy)
  if (magA === 0 || magC === 0) return 180
  const cosine = Math.max(-1, Math.min(1, dot / (magA * magC)))
  return Math.acos(cosine) * (180 / Math.PI)
}

export async function createPoseLandmarker(): Promise<PoseLandmarker> {
  const vision = await FilesetResolver.forVisionTasks(WASM_BASE)
  try {
    return await PoseLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.55,
      minPosePresenceConfidence: 0.55,
      minTrackingConfidence: 0.55,
    })
  } catch {
    // Some mobile browsers/devices do not support the GPU delegate reliably.
    return await PoseLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.55,
      minPosePresenceConfidence: 0.55,
      minTrackingConfidence: 0.55,
    })
  }
}

export class PushupRepCounter {
  private phase: 'up' | 'down' | 'finding' = 'finding'
  private count = 0
  private lastRepAt = 0
  private bottomFrames = 0
  private topSince = 0

  reset(startingCount = 0) {
    this.phase = 'finding'
    this.count = Math.max(0, Math.trunc(startingCount))
    this.lastRepAt = 0
    this.bottomFrames = 0
    this.topSince = 0
  }

  update(landmarks: NormalizedLandmark[] | undefined): CounterUpdate {
    if (!landmarks || landmarks.length < 29) {
      return { angle: null, phase: 'finding', visible: false, count: this.count }
    }

    // Pose Landmarker indices: shoulder 11/12, elbow 13/14, wrist 15/16.
    const sides = [
      { shoulder: 11, elbow: 13, wrist: 15 },
      { shoulder: 12, elbow: 14, wrist: 16 },
    ]
    const candidates = sides.map((side) => {
      const a = landmarks[side.shoulder]
      const b = landmarks[side.elbow]
      const c = landmarks[side.wrist]
      const visibility = Math.min(a.visibility ?? 0, b.visibility ?? 0, c.visibility ?? 0)
      return { a, b, c, visibility }
    }).sort((x, y) => y.visibility - x.visibility)

    const best = candidates[0]
    if (!best || best.visibility < 0.55) {
      return { angle: null, phase: this.phase, visible: false, count: this.count }
    }

    const angle = angleAtJoint(best.a, best.b, best.c)
    const now = performance.now()

    // Require a clear bottom position across multiple frames. This avoids
    // counting small dips or noisy one-frame landmark jumps.
    if (angle <= 92) {
      this.bottomFrames += 1
      this.topSince = 0
      if (this.bottomFrames >= 2) this.phase = 'down'
    } else if (angle >= 168) {
      this.bottomFrames = 0
      if (this.phase === 'finding') {
        // Establish the starting top position; the first rep must still go down.
        this.phase = 'up'
      } else if (this.phase === 'down') {
        if (this.topSince === 0) this.topSince = now
        const topHeldLongEnough = now - this.topSince >= 220
        const cooldownPassed = now - this.lastRepAt >= 650
        if (topHeldLongEnough && cooldownPassed) {
          this.count += 1
          this.lastRepAt = now
          this.phase = 'up'
          this.topSince = 0
        }
      } else {
        this.topSince = 0
      }
    } else {
      this.bottomFrames = 0
      // Keep the down phase while the user is completing the upward movement.
      // A rep is only awarded after reaching and holding the full top position.
      if (this.phase !== 'down') this.topSince = 0
    }

    return { angle, phase: this.phase, visible: true, count: this.count }
  }
}
