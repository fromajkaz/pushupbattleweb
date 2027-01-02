import { createClient, type RealtimeChannel } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const key = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined

export const isSupabaseConfigured = Boolean(url && key && !url.includes('YOUR-PROJECT') && !key.includes('REPLACE_ME'))
export const supabase = isSupabaseConfigured ? createClient(url!, key!, { db: { timeout: 12000 } }) : null
export type BattleChannel = RealtimeChannel

export type PlayerState = {
  playerId: string
  name: string
  score: number
  ready: boolean
  target?: number
  isHost?: boolean
  updatedAt: number
}
