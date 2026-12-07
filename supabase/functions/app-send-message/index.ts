/**
 * app-send-message — a user typed a message in the Summit iOS app's Coach chat.
 *
 * POST { body: string }
 *
 * Authenticates the user, then hands the message to twilio-webhook in the same form-encoded
 * shape Twilio uses (From = the user's phone), flagged `x-summit-channel: app` and carrying the
 * verified user id, which (not the phone) decides whose account it acts on. From there it
 * runs through the exact same routing as a text — crisis check, keywords, reflection, ADD,
 * BACKUP, motivation check-in, habit-sms-response — and every reply goes out via sendSMS,
 * which delivers in-app for app-channel users. twilio-webhook logs the inbound row
 * (channel 'app') and notifies the coach app, as it does for SMS.
 *
 * Replies arrive asynchronously (realtime on sms_messages + push), not in this response.
 *
 * Auth: the user's Supabase session JWT (gateway verification ON + re-checked here).
 * Deploy: supabase functions deploy app-send-message
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { forwardHeaders } from '../_shared/inbound.ts'
import { aiAllowed, AI_CONSENT_REQUIRED } from '../_shared/access.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const TWILIO_PHONE_NUMBER = Deno.env.get('TWILIO_PHONE_NUMBER') || ''

const MAX_LENGTH = 1600
// Every message can trigger an AI call — cap bursts.
const RATE_LIMIT = { messages: 20, windowMinutes: 5 }

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
    const { data: { user }, error: authError } = await supabase.auth.getUser(jwt)
    if (authError || !user) return json({ error: 'Unauthorized' }, 401)

    const input = await req.json().catch(() => ({}))
    const body = String(input.body ?? '').trim()
    if (!body) return json({ error: 'Empty message' }, 400)
    if (body.length > MAX_LENGTH) return json({ error: `Message is longer than ${MAX_LENGTH} characters` }, 400)

    const { data: profile } = await supabase
      .from('profiles')
      .select('id, phone, messaging_channel, deleted_at, ai_consent_at')
      .eq('id', user.id)
      .maybeSingle()
    if (!profile || profile.deleted_at) return json({ error: 'Profile not found' }, 404)
    // Message rows still need a phone. It no longer decides whose account is used.
    if (!profile.phone) return json({ error: 'Add a phone number to your profile to message Summit' }, 409)
    // Replies route by channel; on 'sms' they'd go to the phone, not back into the app.
    if (profile.messaging_channel !== 'app') return json({ error: 'In-app messaging is not turned on' }, 409)
    // Coach replies are written by AI, so the member must have agreed first. The app asks
    // before sending; this catches older builds and lock-screen replies.
    if (!aiAllowed(profile)) return json(AI_CONSENT_REQUIRED, 403)

    const since = new Date(Date.now() - RATE_LIMIT.windowMinutes * 60_000).toISOString()
    const { count } = await supabase
      .from('sms_messages')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('direction', 'inbound')
      .eq('channel', 'app')
      .gte('created_at', since)
    if ((count ?? 0) >= RATE_LIMIT.messages) return json({ error: 'Too many messages — try again in a few minutes' }, 429)

    const form = new URLSearchParams({
      From: profile.phone,
      To: TWILIO_PHONE_NUMBER,
      Body: body,
      MessageSid: `app-${crypto.randomUUID()}`,
    })

    const res = await fetch(`${SUPABASE_URL}/functions/v1/twilio-webhook`, {
      method: 'POST',
      headers: {
        ...forwardHeaders(SUPABASE_SERVICE_ROLE_KEY, user.id),
        'x-summit-channel': 'app',
      },
      body: form.toString(),
    })
    if (!res.ok) {
      console.error(`[app-send-message] twilio-webhook returned ${res.status}`)
      return json({ error: 'Message could not be processed' }, 502)
    }

    return json({ ok: true })
  } catch (e) {
    console.error('[app-send-message]', e)
    return json({ error: 'Internal error' }, 500)
  }
})

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } })
}
