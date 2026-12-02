/**
 * app-onboarding — signup inside the Summit iOS app (the short /plan version, no web needed).
 *
 * The app runs the quiz before sign-in and keeps the answers on the phone. After the person
 * creates an account it calls, in order:
 *
 * POST { action: 'save_profile', firstName, lastName?, phone, timezone?, language? }
 *   Creates or updates their profile. Messages go to the app; texts stay off (sms_opt_in is
 *   only ever set by an explicit text opt-in). Refuses a number another account already
 *   verified (409 phone_in_use), so nobody ends up sharing a conversation key. Then the app
 *   calls send-phone-verification and verify-phone-code, unchanged.
 *
 * POST { action: 'save_answers', answers }
 *   Saves the quiz answers to health_journeys, the same row the web's /plan quiz fills, so AI
 *   habit suggestions and the web's vision page can use them.
 *
 * POST { action: 'ai_consent' }
 *   Records that they agreed to AI-generated suggestions and replies (profiles.ai_consent_at).
 *
 * POST { action: 'finish' }
 *   Requires a verified phone. Marks onboarding complete (which notifies Eric via the existing
 *   trigger), starts the trial clock like the web does, and, during TestFlight, gives accounts
 *   created in the app early access. Then sends the welcome email and seeds week 1 of Guides.
 *
 * Early access: on unless the APP_SIGNUP_EARLY_ACCESS secret is 'off'. Turn it off before the
 * public App Store launch. Only accounts whose profile was created by this function get it.
 *
 * Auth: the user's Supabase session JWT (gateway verification ON + re-checked here).
 * Deploy: supabase functions deploy app-onboarding
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const APP_SOURCE = 'ios-app'
const TRIAL_DAYS = 14

/** Quiz fields the app may save, and the most each can hold. */
const TEXT_FIELDS: Record<string, number> = {
  lifeContext: 40, lifeContextNote: 300, visionStatement: 1500, whyMatters: 1500,
  timeCapacity: 10, barriersNotes: 300, meaningfulMoment: 1000,
}
const LIST_FIELDS = ['barriers', 'habitsToImprove']
const LANGUAGES = ['en', 'es', 'pt-BR']

/**
 * Testing only: numbers (comma-separated, any US format) in the APP_SIGNUP_SHARED_PHONES secret
 * may sign up even though another account already verified them. While both accounts exist,
 * texts from that number match neither (see _shared/inbound.ts), so delete the test account
 * when done and unset the secret.
 */
function sharedPhoneAllowed(phone: string): boolean {
  return (Deno.env.get('APP_SIGNUP_SHARED_PHONES') ?? '')
    .split(',').map((p) => toE164(p.trim())).includes(phone)
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
    const { data: { user }, error: authError } = await supabase.auth.getUser(jwt)
    if (authError || !user) return json({ error: 'Unauthorized' }, 401)

    const input = await req.json().catch(() => ({}))
    const { data: profile, error: loadError } = await supabase
      .from('profiles')
      .select('id, phone, phone_verified, deleted_at, acquisition_source, trial_started_at, onboarding_completed')
      .eq('id', user.id)
      .maybeSingle()
    if (loadError) throw loadError
    if (profile?.deleted_at) return json({ error: 'account_deleted' }, 409)

    switch (input.action) {
      case 'save_profile': {
        const firstName = clean(input.firstName, 50)
        const lastName = clean(input.lastName, 50)
        const phone = toE164(input.phone)
        if (!firstName) return json({ error: 'first_name_required' }, 400)
        if (!phone) return json({ error: 'invalid_phone' }, 400)

        const { data: taken, error: takenError } = await supabase
          .from('profiles').select('id')
          .eq('phone', phone).eq('phone_verified', true).is('deleted_at', null)
          .neq('id', user.id).limit(1)
        if (takenError) throw takenError
        if (taken?.length && !sharedPhoneAllowed(phone)) return json({ error: 'phone_in_use' }, 409)

        const fields: Record<string, unknown> = {
          first_name: firstName,
          phone,
          profile_completed: true,
          messaging_channel: 'app',
          timezone: validTimezone(input.timezone) ?? 'America/New_York',
        }
        if (lastName) fields.last_name = lastName
        if (LANGUAGES.includes(input.language)) fields.preferred_language = input.language

        if (profile) {
          const { error } = await supabase.from('profiles').update(fields).eq('id', user.id)
          if (error) throw error
        } else {
          const { error } = await supabase.from('profiles').insert({
            id: user.id,
            email: user.email ?? null,
            sms_opt_in: false,
            acquisition_source: APP_SOURCE,
            ...fields,
          })
          if (error) throw error
        }
        return json({ ok: true, phone })
      }

      case 'save_answers': {
        if (!profile) return json({ error: 'profile_required' }, 409)
        const answers = cleanAnswers(input.answers)
        const { data: existing, error: findError } = await supabase
          .from('health_journeys').select('id, form_data').eq('user_id', user.id).limit(1)
        if (findError) throw findError
        const now = new Date().toISOString()
        if (existing?.length) {
          const { error } = await supabase.from('health_journeys')
            .update({ form_data: { ...(existing[0].form_data ?? {}), ...answers }, current_step: 'quickstart', updated_at: now })
            .eq('id', existing[0].id)
          if (error) throw error
        } else {
          const { error } = await supabase.from('health_journeys').insert({
            user_id: user.id, session_id: `${APP_SOURCE}-${user.id}`,
            form_data: answers, current_step: 'quickstart', completed: false,
          })
          if (error) throw error
        }
        return json({ ok: true })
      }

      case 'ai_consent': {
        if (!profile) return json({ error: 'profile_required' }, 409)
        const { error } = await supabase.from('profiles')
          .update({ ai_consent_at: new Date().toISOString() })
          .eq('id', user.id).is('ai_consent_at', null)
        if (error) throw error
        return json({ ok: true })
      }

      case 'finish': {
        if (!profile?.phone || profile.phone_verified !== true) return json({ error: 'phone_not_verified' }, 409)
        if (profile.onboarding_completed) return json({ ok: true, alreadyDone: true })

        const now = new Date()
        const fields: Record<string, unknown> = { onboarding_completed: true }
        if (!profile.trial_started_at) {
          fields.trial_started_at = now.toISOString()
          fields.trial_ends_at = new Date(now.getTime() + TRIAL_DAYS * 86_400_000).toISOString()
        }
        const earlyAccess = profile.acquisition_source === APP_SOURCE
          && Deno.env.get('APP_SIGNUP_EARLY_ACCESS') !== 'off'
        if (earlyAccess) fields.early_access = true

        const { error } = await supabase.from('profiles').update(fields).eq('id', user.id)
        if (error) throw error

        // Best effort: a failure here shouldn't block signup.
        await Promise.allSettled([
          callFunction('send-welcome-email', { userId: user.id }),
          callFunction('generate-weekly-digest', { user_id: user.id, week_number: 1 }),
        ])
        return json({ ok: true, earlyAccess })
      }

      default:
        return json({ error: 'Unknown action' }, 400)
    }
  } catch (e) {
    console.error('[app-onboarding]', e)
    return json({ error: 'Internal error' }, 500)
  }
})

/** US numbers only, like the web signup. Accepts 10 digits or 11 starting with 1. */
export function toE164(raw: unknown): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '')
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
  if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(ten)) return null
  return `+1${ten}`
}

function clean(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

function validTimezone(tz: unknown): string | null {
  if (typeof tz !== 'string' || tz.length > 64) return null
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz } catch { return null }
}

/** Only the quiz fields, trimmed and size-limited. */
export function cleanAnswers(raw: unknown): Record<string, unknown> {
  const a = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {}
  const out: Record<string, unknown> = {}
  for (const [key, max] of Object.entries(TEXT_FIELDS)) {
    const v = typeof a[key] === 'number' ? String(a[key]) : a[key]
    if (typeof v === 'string' && v.trim()) out[key] = v.trim().slice(0, max)
  }
  for (const key of LIST_FIELDS) {
    if (Array.isArray(a[key])) {
      out[key] = (a[key] as unknown[]).filter((x) => typeof x === 'string' && x.trim())
        .map((x) => (x as string).trim().slice(0, 80)).slice(0, 12)
    }
  }
  const score = Number(a.currentScore)
  if (Number.isInteger(score) && score >= 1 && score <= 10) out.currentScore = score
  return out
}

async function callFunction(name: string, body: unknown) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 8000)
  try {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!res.ok) console.error(`[app-onboarding] ${name} returned ${res.status}`)
  } catch (e) {
    console.error(`[app-onboarding] ${name} failed`, e)
  } finally {
    clearTimeout(timer)
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
