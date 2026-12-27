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
  bodyValid: boolean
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
  if (magA < 1e-6 || magC < 1e-6) return 0
  const cosine = Math.max(-1, Math.min(1, dot / (magA * magC)))
  return Math.acos(cosine) * (180 / Math.PI)
}

function visibility(point: NormalizedLandmark | undefined): number {
  return point?.visibility ?? 0
}

export async function createPoseLandmarker(): Promise<PoseLandmarker> {
  const vision = await FilesetResolver.forVisionTasks(WASM_BASE)
  try {
    return await PoseLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate: 'GPU' },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.6,
      minPosePresenceConfidence: 0.6,
      minTrackingConfidence: 0.6,
    })
  } catch {
    // Some mobile browsers/devices do not support the GPU delegate reliably.
    return await PoseLandmarker.createFromOptions(vision, {
      baseOptions: { modelAssetPath: MODEL_URL, delegate: 'CPU' },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.6,
      minPosePresenceConfidence: 0.6,
      minTrackingConfidence: 0.6,
    })
  }
}

type SideCandidate = {
  shoulder: NormalizedLandmark
  elbow: NormalizedLandmark
  wrist: NormalizedLandmark
  hip: NormalizedLandmark
  knee: NormalizedLandmark
  ankle: NormalizedLandmark
  armConfidence: number
  bodyConfidence: number
}

function getBestSide(landmarks: NormalizedLandmark[]): SideCandidate | null {
  const sides = [
    { shoulder: 11, elbow: 13, wrist: 15, hip: 23, knee: 25, ankle: 27 },
    { shoulder: 12, elbow: 14, wrist: 16, hip: 24, knee: 26, ankle: 28 },
  ]

  const candidates = sides.map((side): SideCandidate => {
    const shoulder = landmarks[side.shoulder]
    const elbow = landmarks[side.elbow]
    const wrist = landmarks[side.wrist]
    const hip = landmarks[side.hip]
    const knee = landmarks[side.knee]
    const ankle = landmarks[side.ankle]
    return {
      shoulder, elbow, wrist, hip, knee, ankle,
      armConfidence: Math.min(visibility(shoulder), visibility(elbow), visibility(wrist)),
      bodyConfidence: Math.min(visibility(shoulder), visibility(hip), visibility(knee), visibility(ankle)),
    }
  }).filter((candidate) => candidate.shoulder && candidate.elbow && candidate.wrist && candidate.hip && candidate.knee && candidate.ankle)

  candidates.sort((a, b) => (b.armConfidence * 0.6 + b.bodyConfidence * 0.4) - (a.armConfidence * 0.6 + a.bodyConfidence * 0.4))
  return candidates[0] ?? null
}

/**
 * A valid push-up must look like a side-view plank, not simply an elbow
 * bending while someone walks, sits down or stands up. This intentionally
 * requires the shoulder, hip, knee and ankle to remain visible in frame.
 */
function isPushupPlank(side: SideCandidate): boolean {
  const { shoulder, wrist, hip, knee, ankle, armConfidence, bodyConfidence } = side
  if (armConfidence < 0.58 || bodyConfidence < 0.48) return false

  const bodyDx = Math.abs(shoulder.x - ankle.x)
  const bodyDy = Math.abs(shoulder.y - ankle.y)
  const bodySpan = Math.hypot(bodyDx, bodyDy)
  const horizontalRatio = bodyDx / Math.max(bodyDy, 0.025)
  const hipAlignment = angleAtJoint(shoulder, hip, ankle)
  const kneeAlignment = angleAtJoint(hip, knee, ankle)
  const handUnderShoulder = wrist.y >= shoulder.y - 0.03

  // The user must be approximately horizontal in the camera image and keep
  // hips/knees extended. Standing and sitting transitions fail these checks.
  return bodySpan >= 0.28 && horizontalRatio >= 1.15 && hipAlignment >= 145 && kneeAlignment >= 132 && handUnderShoulder
}

export class PushupRepCounter {
  private phase: 'up' | 'down' | 'finding' = 'finding'
  private count = 0
  private lastRepAt = 0
  private topCandidateSince = 0
  private bottomCandidateSince = 0
  private cycleStartedAt = 0

  private static readonly TOP_ANGLE = 155
  private static readonly BOTTOM_ANGLE = 105
  private static readonly TOP_HOLD_MS = 220
  private static readonly BOTTOM_HOLD_MS = 130
  private static readonly MIN_REP_DURATION_MS = 450
  private static readonly MIN_REP_INTERVAL_MS = 850

  reset(startingCount = 0) {
    this.phase = 'finding'
    this.count = Math.max(0, Math.trunc(startingCount))
    this.lastRepAt = 0
    this.topCandidateSince = 0
    this.bottomCandidateSince = 0
    this.cycleStartedAt = 0
  }

  private resetCycle() {
    this.phase = 'finding'
    this.topCandidateSince = 0
    this.bottomCandidateSince = 0
    this.cycleStartedAt = 0
  }

  update(landmarks: NormalizedLandmark[] | undefined): CounterUpdate {
    if (!landmarks || landmarks.length < 29) {
      this.resetCycle()
      return { angle: null, phase: 'finding', visible: false, bodyValid: false, count: this.count }
    }

    const side = getBestSide(landmarks)
    if (!side || side.armConfidence < 0.58) {
      this.resetCycle()
      return { angle: null, phase: 'finding', visible: false, bodyValid: false, count: this.count }
    }

    const angle = angleAtJoint(side.shoulder, side.elbow, side.wrist)
    const bodyValid = isPushupPlank(side)
    if (!bodyValid) {
      // Do not carry a partial rep across standing, sitting, walking or a lost
      // full-body pose. A fresh stable top position is required to resume.
      this.resetCycle()
      return { angle, phase: 'finding', visible: true, bodyValid: false, count: this.count }
    }

    const now = performance.now()

    if (this.phase === 'finding') {
      if (angle >= PushupRepCounter.TOP_ANGLE) {
        if (!this.topCandidateSince) this.topCandidateSince = now
        if (now - this.topCandidateSince >= PushupRepCounter.TOP_HOLD_MS) {
          this.phase = 'up'
          this.topCandidateSince = 0
        }
      } else {
        this.topCandidateSince = 0
      }
    } else if (this.phase === 'up') {
      if (angle <= PushupRepCounter.BOTTOM_ANGLE) {
        if (!this.bottomCandidateSince) this.bottomCandidateSince = now
        if (now - this.bottomCandidateSince >= PushupRepCounter.BOTTOM_HOLD_MS) {
          this.phase = 'down'
          this.cycleStartedAt = this.bottomCandidateSince
          this.bottomCandidateSince = 0
          this.topCandidateSince = 0
        }
      } else {
        this.bottomCandidateSince = 0
      }
    } else if (this.phase === 'down') {
      if (angle >= PushupRepCounter.TOP_ANGLE) {
        if (!this.topCandidateSince) this.topCandidateSince = now
        if (now - this.topCandidateSince >= PushupRepCounter.TOP_HOLD_MS) {
          const repDuration = now - this.cycleStartedAt
          const cooldownPassed = now - this.lastRepAt >= PushupRepCounter.MIN_REP_INTERVAL_MS
          if (repDuration >= PushupRepCounter.MIN_REP_DURATION_MS && cooldownPassed) {
            this.count += 1
            this.lastRepAt = now
          }
          this.phase = 'up'
          this.topCandidateSince = 0
          this.cycleStartedAt = 0
        }
      } else {
        this.topCandidateSince = 0
      }
    }

    return { angle, phase: this.phase, visible: true, bodyValid: true, count: this.count }
  }
}
