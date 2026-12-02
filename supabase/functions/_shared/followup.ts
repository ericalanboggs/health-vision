/**
 * Evening follow-up rules shared by habit-sms-followup (sends it) and habit-sms-response
 * (asks about the next habit after a text reply).
 *
 *   App users:  one push a day listing what's still open. Tapping it opens Today. No Coach message.
 *   Text users: one question at a time, by text.
 */

import { apnsConfigured, sendApnsAlert, type ApnsEnvironment } from './apns.ts'
import { t } from './i18n.ts'

/** Minutes after the follow-up time that it can still go out. Cron runs every 15 minutes, so
 *  this allows one retry. */
export const FOLLOWUP_WINDOW_MINUTES = 30

const DEFAULT_TIME = 17 * 60
/** A late habit never pushes the follow-up past 11pm. */
const LATEST_FROM_HABIT = 23 * 60
/** A later saved time is honored up to here, so the whole window fits before midnight. */
const LATEST_SAVED = 23 * 60 + 30

export interface TimedHabit {
  reminder_time?: string | null
  time_of_day?: string | null
}

/** "21:00" or "21:00:00" → 1260. Null for anything else. */
export function parseMinutes(time?: string | null): number | null {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec((time || '').trim())
  if (!m) return null
  const hours = Number(m[1]), minutes = Number(m[2])
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null
}

/** The saved follow-up time: the earliest a follow-up can go out. */
export function savedFollowupMinutes(saved?: string | null): number {
  return Math.min(parseMinutes(saved) ?? DEFAULT_TIME, LATEST_SAVED)
}

/**
 * When today's follow-up goes out, in minutes after local midnight: the saved time, or the
 * last habit's time if that's later. Pass ALL of today's habits with check-ins on, done or not,
 * so finishing the last one early doesn't move the follow-up to a time that already passed.
 */
export function followupMinutes(saved: string | null | undefined, habits: TimedHabit[]): number {
  const times = habits
    .map((h) => parseMinutes(h.reminder_time || h.time_of_day))
    .filter((m): m is number => m !== null)
  const lastHabit = times.length ? Math.min(Math.max(...times), LATEST_FROM_HABIT) : 0
  return Math.max(savedFollowupMinutes(saved), lastHabit)
}

/** True from the follow-up time until the window closes. Never early. */
export function inFollowupWindow(nowMinutes: number, followupAt: number): boolean {
  const late = nowMinutes - followupAt
  return late >= 0 && late < FOLLOWUP_WINDOW_MINUTES
}

/**
 * Still open on the app's Today screen? Keep in step with TodayHabit.status (iOS).
 * "Not today" is an answer, so it isn't open. A count below its target is.
 */
export function isStillOpen(
  config: { tracking_type?: string | null; metric_target?: number | string | null },
  entry?: { completed: boolean | null; metric_value: number | string | null } | null,
): boolean {
  if (!entry) return true
  if (entry.completed === false) return false
  if (config.tracking_type !== 'metric') return entry.completed !== true
  if (entry.metric_value === null) return true
  const value = Number(entry.metric_value)
  return config.metric_target == null ? value <= 0 : value < Number(config.metric_target)
}

export interface AppDevice {
  token: string
  bundle_id: string
  environment: string
}

/**
 * The app user's registered phones. [] if there are none, push isn't set up, or they get texts,
 * so check messaging_channel (not this) to decide between app and text. Throws if the lookup fails.
 */
export async function appDevices(
  // deno-lint-ignore no-explicit-any -- callers pass clients created with different generics
  supabase: any,
  profile: { id: string; messaging_channel?: string | null },
): Promise<AppDevice[]> {
  if (profile.messaging_channel !== 'app' || !apnsConfigured()) return []
  const { data, error } = await supabase
    .from('user_push_tokens').select('token, bundle_id, environment').eq('user_id', profile.id)
  if (error) throw new Error(`Device lookup failed: ${error.message}`)
  return data ?? []
}

/** "Walk, Stretch, Read +2" */
export function listHabits(names: string[]): string {
  const extra = names.length - 3
  return names.slice(0, 3).join(', ') + (extra > 0 ? ` +${extra}` : '')
}

/**
 * The one evening push. `type: 'checkoff'` tells the app to open Today instead of Coach.
 * Nothing is added to the Coach conversation. Returns true if it reached at least one phone.
 */
export async function sendCheckoffPush(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  devices: AppDevice[],
  habitNames: string[],
  lang?: string | null,
): Promise<boolean> {
  const results = await sendApnsAlert(
    devices.map((d) => ({ token: d.token, bundleId: d.bundle_id, environment: d.environment as ApnsEnvironment })),
    {
      aps: {
        alert: {
          title: t('checkoff_title', lang || 'en'),
          body: t('checkoff_body', lang || 'en', { habits: listHabits(habitNames) }),
        },
        sound: 'default',
        'thread-id': 'summit-checkoff',
      },
      type: 'checkoff',
    },
  )
  const dead = results.filter((r) => r.invalidToken).map((r) => r.token)
  if (dead.length) {
    const { error } = await supabase.from('user_push_tokens').delete().in('token', dead)
    if (error) console.error('Error pruning dead push tokens:', error)
  }
  return results.some((r) => r.ok)
}
