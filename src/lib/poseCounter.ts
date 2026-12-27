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

  reset() {
    this.phase = 'finding'
    this.count = 0
    this.lastRepAt = 0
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
    if (!best || best.visibility < 0.45) {
      return { angle: null, phase: this.phase, visible: false, count: this.count }
    }

    const angle = angleAtJoint(best.a, best.b, best.c)
    const now = performance.now()

    // Conservative two-state cycle: top -> bottom -> top = one rep.
    if (angle >= 155) {
      if (this.phase === 'down' && now - this.lastRepAt > 650) {
        this.count += 1
        this.lastRepAt = now
      }
      this.phase = 'up'
    } else if (angle <= 95) {
      this.phase = 'down'
    }

    return { angle, phase: this.phase, visible: true, count: this.count }
  }
}
