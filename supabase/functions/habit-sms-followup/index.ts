import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { sendSMS, isAdminHoldActive, CAN_MESSAGE_FILTER } from '../_shared/sms.ts'
import { trackYesNoReplies, trackCountReplies } from '../_shared/quick_replies.ts'
import { languageDirective } from '../_shared/coach_knowledge.ts'
import { hasAccess, aiAllowed } from '../_shared/access.ts'
import {
  appDevices, followupMinutes, inFollowupWindow, isStillOpen, savedFollowupMinutes, sendCheckoffPush,
  type AppDevice,
} from '../_shared/followup.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY')

interface Profile {
  id: string
  first_name: string
  phone: string
  sms_opt_in: boolean
  timezone: string
  tracking_followup_time: string
  sms_conversational?: boolean
  messaging_channel?: string | null
  preferred_language?: string | null
}

interface TrackingConfig {
  id: string
  habit_name: string
  user_id: string
  tracking_enabled: boolean
  tracking_type: string
  metric_unit: string | null
  metric_target: number | null
}

interface Habit {
  id: string
  user_id: string
  habit_name: string
  day_of_week: number
  reminder_time?: string | null
  time_of_day?: string | null
}

/**
 * Get current time in a specific timezone
 */
function getCurrentTimeInTimezone(timezone: string): { hours: number; minutes: number; dayOfWeek: number; dateStr: string; todayStartUtc: string } {
  try {
    const now = new Date()

    // Get time parts
    const timeFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hour12: false,
    })

    const timeParts = timeFormatter.formatToParts(now)
    const hours = parseInt(timeParts.find(p => p.type === 'hour')?.value || '0')
    const minutes = parseInt(timeParts.find(p => p.type === 'minute')?.value || '0')
    const weekdayStr = timeParts.find(p => p.type === 'weekday')?.value || 'Sun'

    const dayMap: Record<string, number> = {
      'Sun': 0, 'Mon': 1, 'Tue': 2, 'Wed': 3, 'Thu': 4, 'Fri': 5, 'Sat': 6
    }
    const dayOfWeek = dayMap[weekdayStr] ?? 0

    // Get date string for today in user's timezone
    const dateFormatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
    const dateStr = dateFormatter.format(now)

    // Compute midnight in user's timezone as a UTC ISO string
    // This avoids timezone bugs when filtering timestamptz columns
    const midnightLocal = new Date(`${dateStr}T00:00:00`)
    // Get the UTC offset for this timezone at midnight
    const utcFormatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      timeZoneName: 'shortOffset',
    })
    const offsetPart = utcFormatter.formatToParts(midnightLocal).find(p => p.type === 'timeZoneName')?.value || ''
    // Parse offset like "GMT-4" or "GMT+5:30" into minutes
    const offsetMatch = offsetPart.match(/GMT([+-]?)(\d+)(?::(\d+))?/)
    let offsetMinutes = 0
    if (offsetMatch) {
      const sign = offsetMatch[1] === '-' ? -1 : 1
      offsetMinutes = sign * (parseInt(offsetMatch[2]) * 60 + parseInt(offsetMatch[3] || '0'))
    }
    // Midnight in user's tz = dateStr T00:00:00 minus their UTC offset
    const todayStartUtcMs = new Date(`${dateStr}T00:00:00Z`).getTime() - offsetMinutes * 60 * 1000
    const todayStartUtc = new Date(todayStartUtcMs).toISOString()

    return { hours, minutes, dayOfWeek, dateStr, todayStartUtc }
  } catch (error) {
    console.error(`Error getting time for timezone ${timezone}:`, error)
    const now = new Date()
    return {
      hours: now.getUTCHours(),
      minutes: now.getUTCMinutes(),
      dayOfWeek: now.getUTCDay(),
      dateStr: now.toISOString().split('T')[0],
      todayStartUtc: `${now.toISOString().split('T')[0]}T00:00:00Z`,
    }
  }
}

/**
 * Generate a CONVERSATIONAL habit follow-up in the Summit Coach voice.
 * Falls back to the templated message if OpenAI fails.
 *
 * Examples from voice guide:
 *   "Walk happen today?"
 *   "How'd the afternoon walk land?"
 *   "Where'd water land today?"
 */
async function generateConversationalFollowup(
  firstName: string,
  habitName: string,
  trackingType: string,
  metricUnit: string | null,
  fallback: string,
  lang = 'en',
): Promise<string> {
  if (!OPENAI_API_KEY) return fallback

  try {
    const replyHint = trackingType === 'boolean'
      ? 'Tell them they can reply Y or N (do not say "Yes or No", say "Y or N").'
      : `Tell them to reply with a number${metricUnit ? ` (${metricUnit})` : ''}.`

    const prompt = `Write an end-of-day SMS check-in in the Summit Coach voice.

VOICE:
- Direct. No "Hi ${firstName}!" opener. No "you've got this".
- Short. Concrete nouns. Active voice.
- One small question, warm but matter-of-fact.
- Light emoji use — usually none. Maybe one if it earns its place.

HABIT TO CHECK: "${habitName}"
TRACKING TYPE: ${trackingType}${metricUnit ? ` (${metricUnit})` : ''}
INSTRUCTION FOR USER: ${replyHint}

REQUIREMENTS:
- Under 130 characters total
- Open with the habit or a casual question — not the user's name
- Sound like a sharp friend texting between meetings, not a form

EXAMPLES OF VOICE:
- "Walk happen today? Y or N"
- "How'd the afternoon walk land? Y or N"
- "Meditation today? Y or N"
- "Where'd water land today? Reply with oz."
- "How many minutes of stretching today? Reply with a number."

Write the SMS now (under 130 chars, no quotes):`

    const response = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: `You write SMS coaching nudges in the Summit Coach voice: direct, warm, terse, no fluff.${languageDirective(lang)}` },
          { role: 'user', content: prompt },
        ],
        max_tokens: 60,
        temperature: 0.7,
      }),
    })

    if (!response.ok) throw new Error(`OpenAI API error: ${response.status}`)
    const data = await response.json()
    let message = data.choices[0]?.message?.content?.trim()
    if (!message) throw new Error('No message generated')
    message = message.replace(/^["']|["']$/g, '')
    if (message.length > 140) {
      console.log('Conversational followup too long, using fallback')
      return fallback
    }
    console.log(`✨ Conversational followup (${message.length} chars): ${message}`)
    return message
  } catch (error) {
    console.error('Error generating conversational followup:', error)
    return fallback
  }
}

/**
 * Send an app user's one check-off push for today. The log rows are saved first and removed if
 * the push fails, so it can be retried but never sent twice. Returns null if there's nothing to send.
 */
async function sendCheckoff(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  profile: Profile,
  devices: AppDevice[],
  habits: Habit[],
  configs: TrackingConfig[],
  local: { dateStr: string; todayStartUtc: string },
  now: Date,
): Promise<'sent' | 'failed' | null> {
  const [sentToday, entriesToday] = await Promise.all([
    supabase.from('sms_followup_log').select('id')
      .eq('user_id', profile.id).gte('sent_at', local.todayStartUtc).limit(1),
    supabase.from('habit_tracking_entries').select('habit_name, completed, metric_value')
      .eq('user_id', profile.id).eq('entry_date', local.dateStr),
  ])
  if (sentToday.error || entriesToday.error) {
    console.error(`User ${profile.id}: check-off lookup failed`, sentToday.error || entriesToday.error)
    return 'failed'
  }
  if (sentToday.data.length > 0) return null

  // deno-lint-ignore no-explicit-any
  const entries = new Map<string, any>(entriesToday.data.map((e: any) => [e.habit_name, e]))
  const open = [...new Set(habits.map((h) => h.habit_name))].filter((name) =>
    isStillOpen(configs.find((c) => c.habit_name === name)!, entries.get(name))
  )
  if (open.length === 0) return null

  // message_sent must not match anything in Coach: habit-sms-response compares it with the
  // last Coach message to decide whether a reply is a habit answer. This push isn't a question.
  const { data: claimed, error: claimError } = await supabase.from('sms_followup_log')
    .insert(open.map((habit_name) => ({
      user_id: profile.id, habit_name, sent_at: now.toISOString(), message_sent: '[check-off push]',
    })))
    .select('id')
  if (claimError) {
    console.error(`User ${profile.id}: couldn't log the check-off push, not sending`, claimError)
    return 'failed'
  }

  if (await sendCheckoffPush(supabase, devices, open, profile.preferred_language)) return 'sent'

  const { error: undoError } = await supabase.from('sms_followup_log')
    .delete().in('id', claimed.map((row: { id: string }) => row.id))
  if (undoError) console.error(`User ${profile.id}: couldn't clear the failed check-off push`, undoError)
  return 'failed'
}

serve(async (req) => {
  try {
    // Verify authorization
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    // Initialize Supabase client
    const supabase = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!)

    const now = new Date()
    console.log(`Running habit follow-up check at ${now.toISOString()}`)

    // Everyone we can message (app, or agreed to texts) with tracking_followup_time set
    const { data: profiles, error: profilesError } = await supabase
      .from('profiles')
      .select('*')
      .or(CAN_MESSAGE_FILTER)
      .eq('motivation_mode', false) // Motivation Mode users are off the action-stage track
      .not('phone', 'is', null)
      .not('tracking_followup_time', 'is', null)
      .is('deleted_at', null)

    if (profilesError) {
      console.error('Error fetching profiles:', profilesError)
      throw profilesError
    }

    if (!profiles || profiles.length === 0) {
      return new Response(
        JSON.stringify({ message: 'No eligible users found', count: 0 }),
        { headers: { 'Content-Type': 'application/json' } }
      )
    }

    // Filter to users with active subscription or active trial
    const activeProfiles = profiles.filter((p: Profile) => {
      return hasAccess(p)
    })

    console.log(`Found ${activeProfiles.length} users with active subscription/trial (filtered from ${profiles.length})`)

    if (activeProfiles.length === 0) {
      return new Response(
        JSON.stringify({ message: 'No users with active subscription/trial', count: 0 }),
        { headers: { 'Content-Type': 'application/json' } }
      )
    }

    const results = []

    for (const profile of activeProfiles as Profile[]) {
      // Skip if a coach has taken over this conversation (admin SMS hold active).
      if (isAdminHoldActive(profile)) continue

      const userTimezone = profile.timezone || 'America/Chicago'
      const userLocalTime = getCurrentTimeInTimezone(userTimezone)

      // The follow-up never goes out before the saved time, so skip the lookups until then.
      const userTimeInMinutes = userLocalTime.hours * 60 + userLocalTime.minutes
      if (userTimeInMinutes < savedFollowupMinutes(profile.tracking_followup_time)) continue

      // Get user's tracking configs that are enabled
      const { data: trackingConfigs, error: configError } = await supabase
        .from('habit_tracking_config')
        .select('*')
        .eq('user_id', profile.id)
        .eq('tracking_enabled', true)

      if (configError || !trackingConfigs || trackingConfigs.length === 0) {
        console.log(`User ${profile.id}: No tracking configs enabled`)
        continue
      }

      // Get user's active (non-archived) habits for today
      const { data: todayHabits, error: habitsError } = await supabase
        .from('weekly_habits')
        .select('*')
        .eq('user_id', profile.id)
        .eq('day_of_week', userLocalTime.dayOfWeek)
        .is('archived_at', null)

      if (habitsError || !todayHabits || todayHabits.length === 0) {
        console.log(`User ${profile.id}: No habits scheduled for today`)
        continue
      }

      // Find habits that have tracking enabled
      const habitsWithTracking = todayHabits.filter((habit: Habit) =>
        trackingConfigs.some((config: TrackingConfig) => config.habit_name === habit.habit_name)
      )

      if (habitsWithTracking.length === 0) {
        console.log(`User ${profile.id}: No tracked habits for today`)
        continue
      }

      // Saved time, or today's last habit with check-ins on if that's later.
      const followupAt = followupMinutes(profile.tracking_followup_time, habitsWithTracking)
      if (!inFollowupWindow(userTimeInMinutes, followupAt)) {
        console.log(`User ${profile.id}: Outside followup window (now: ${userTimeInMinutes}, followup: ${followupAt} min)`)
        continue
      }

      // App users get one push that opens Today, instead of questions in Coach. Never a text:
      // with no phone registered there's nothing to push to, and Today shows what's open.
      if (profile.messaging_channel === 'app') {
        let devices: AppDevice[]
        try {
          devices = await appDevices(supabase, profile)
        } catch (error) {
          console.error(`User ${profile.id}:`, error)
          continue // Try again next run.
        }
        if (devices.length === 0) {
          console.log(`User ${profile.id}: No phone to notify, skipping check-off push`)
          continue
        }
        const status = await sendCheckoff(
          supabase, profile, devices, habitsWithTracking, trackingConfigs, userLocalTime, now,
        )
        if (status) results.push({ userId: profile.id, type: 'checkoff', status })
        continue
      }

      // Skip if user is mid-reflection conversation. Only treat as "active" if
      // the user actually engaged — once they reply, `step` transitions from
      // 'awaiting_reply' to 'conversing'. An unanswered opener should NOT block
      // habit followups; its 18h expiry would otherwise silently kill Sunday
      // evening followups for any user who didn't reply to the reflection.
      const { data: activeReflection } = await supabase
        .from('sms_reflection_sessions')
        .select('id, step')
        .eq('user_id', profile.id)
        .gt('expires_at', new Date().toISOString())
        .neq('step', 'awaiting_reply')
        .limit(1)
        .maybeSingle()

      if (activeReflection) {
        console.log(`User ${profile.id}: Active reflection session — skipping followup`)
        continue
      }

      // Check for existing entries today (only count actually completed/logged entries)
      const { data: existingEntries } = await supabase
        .from('habit_tracking_entries')
        .select('habit_name, completed, metric_value')
        .eq('user_id', profile.id)
        .eq('entry_date', userLocalTime.dateStr)

      const existingHabitNames = new Set(
        (existingEntries || [])
          .filter(e => e.completed !== null || e.metric_value !== null)
          .map(e => e.habit_name)
      )

      // Filter to habits that don't have entries yet
      const habitsNeedingFollowup = habitsWithTracking.filter(
        (habit: Habit) => !existingHabitNames.has(habit.habit_name)
      )

      if (habitsNeedingFollowup.length === 0) {
        console.log(`User ${profile.id}: All tracked habits already have entries`)
        continue
      }

      // Check which habits already have a followup sent today (using timezone-aware UTC midnight)
      const { data: existingFollowups } = await supabase
        .from('sms_followup_log')
        .select('habit_name, sent_at')
        .eq('user_id', profile.id)
        .gte('sent_at', userLocalTime.todayStartUtc)

      const habitsWithFollowupSent = new Set(existingFollowups?.map(f => f.habit_name) || [])

      // Check if there's a PENDING followup (sent but not yet answered).
      // Expire pending followups older than 4 hours so a single overnight
      // unanswered prompt doesn't block the user for the entire next day.
      const fourHoursAgo = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString()
      const pendingFollowups = (existingFollowups || []).filter(
        f => !existingHabitNames.has(f.habit_name) && f.sent_at > fourHoursAgo
      )

      if (pendingFollowups.length > 0) {
        console.log(`User ${profile.id}: Has ${pendingFollowups.length} pending followup(s) awaiting response - skipping`)
        continue
      }

      // Filter to habits that haven't had a followup sent yet today
      const habitsNeedingFirstFollowup = habitsNeedingFollowup.filter(
        (habit: Habit) => !habitsWithFollowupSent.has(habit.habit_name)
      )

      if (habitsNeedingFirstFollowup.length === 0) {
        console.log(`User ${profile.id}: All tracked habits already have followups sent today`)
        continue
      }

      // Send followup SMS for the first habit needing followup
      const habitToFollowup = habitsNeedingFirstFollowup[0]
      const trackingConfig = trackingConfigs.find(
        (c: TrackingConfig) => c.habit_name === habitToFollowup.habit_name
      )

      if (!trackingConfig) continue

      const firstName = profile.first_name || 'there'
      let message: string

      const templatedMessage = trackingConfig.tracking_type === 'boolean'
        ? `Hi ${firstName}! Did you complete "${trackingConfig.habit_name}" today? Reply Y or N`
        : `Hi ${firstName}! How many ${trackingConfig.metric_unit || 'units'} for "${trackingConfig.habit_name}" today? Reply with a number`

      // AI-written only with the member's OK (app members); otherwise the template.
      if (profile.sms_conversational === true && aiAllowed(profile)) {
        message = await generateConversationalFollowup(
          firstName,
          trackingConfig.habit_name,
          trackingConfig.tracking_type,
          trackingConfig.metric_unit,
          templatedMessage,
          profile.preferred_language || 'en',
        )
      } else {
        message = templatedMessage
      }

      console.log(`Sending followup to ${profile.id}: "${message}"`)

      const smsResult = await sendSMS(
        {
          to: profile.phone,
          body: message,
          automated: true,
          quickReplies: trackingConfig.tracking_type === 'boolean'
            ? trackYesNoReplies(profile.preferred_language)
            : trackCountReplies(profile.preferred_language, trackingConfig.metric_target, trackingConfig.metric_unit),
        },
        {
          supabase,
          logTable: 'sms_messages',
          extra: { user_id: profile.id, user_name: `${profile.first_name || ''}`.trim() || null },
        }
      )

      // Log the followup
      await supabase.from('sms_followup_log').insert({
        user_id: profile.id,
        habit_name: trackingConfig.habit_name,
        sent_at: now.toISOString(),
        message_sent: message,
      })

      results.push({
        userId: profile.id,
        habitName: trackingConfig.habit_name,
        status: smsResult.success ? 'sent' : 'failed',
        error: smsResult.error,
      })
    }

    return new Response(
      JSON.stringify({
        message: 'Habit followup check complete',
        followupsSent: results.filter(r => r.status === 'sent').length,
        results,
      }),
      { headers: { 'Content-Type': 'application/json' } }
    )

  } catch (error) {
    console.error('Error in habit-sms-followup:', error)
    return new Response(
      JSON.stringify({ error: error.message }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }
})
