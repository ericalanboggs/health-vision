/**
 * Shared outbound messaging utility.
 * - Channel routing: users with profiles.messaging_channel = 'app' get an APNs push + an
 *   in-app message (the sms_messages / sms_reminders row IS the in-app message) instead of
 *   an SMS. No registered device, or every push fails → falls back to SMS so nothing is lost.
 * - Twilio SMS with exponential backoff on 429 and network errors (1s, 2s, 4s)
 * - Optional logging to sms_messages or sms_reminders table
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { sendApnsAlert, apnsConfigured, type ApnsEnvironment } from './apns.ts'
import { notificationCategory, type QuickReplySet } from './quick_replies.ts'

/**
 * True when a coach has manually taken over the SMS conversation (admin_sms_hold_until
 * is in the future). Proactive/automated senders MUST skip these users so the bot doesn't
 * step on a live human conversation. Set by send-admin-sms (NOW()+24h); cleared by "Resume AI".
 *
 * Does NOT apply to: the coach's own messages (send-admin-sms), user-initiated safety/compliance
 * replies (STOP/HELP/opt-in/crisis), phone verification, or a user's direct reply to a prompt.
 */
export function isAdminHoldActive(profile: { admin_sms_hold_until?: string | null } | null | undefined): boolean {
  const until = profile?.admin_sms_hold_until
  return !!until && new Date(until) > new Date()
}

const TWILIO_ACCOUNT_SID = Deno.env.get('TWILIO_ACCOUNT_SID')
const TWILIO_AUTH_TOKEN = Deno.env.get('TWILIO_AUTH_TOKEN')
const TWILIO_PHONE_NUMBER = Deno.env.get('TWILIO_PHONE_NUMBER')
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

export type MessageChannel = 'sms' | 'app'

export interface SMSPayload {
  to: string
  body: string
  from?: string
  accountSid?: string
  authToken?: string
  mediaUrl?: string
  /**
   * 'auto' (default): route by the recipient's profiles.messaging_channel.
   * 'sms': always send by SMS — use for phone verification / OTP, which must reach the phone.
   * Sends that override the Twilio account (accountSid/from, i.e. the lite challenge) are
   * always SMS.
   */
  channel?: 'auto' | 'sms'
  /**
   * Reply buttons for the iOS app (see _shared/quick_replies.ts). Shown in the chat and on the
   * lock screen when the message is delivered in-app; ignored for SMS, whose body already says
   * how to reply.
   */
  quickReplies?: QuickReplySet
}

export interface SMSLogOptions {
  supabase: ReturnType<typeof createClient>
  logTable: 'sms_messages' | 'sms_reminders'
  /** Extra columns to merge into the log row */
  extra?: Record<string, unknown>
}

export interface SMSResult {
  success: boolean
  sid?: string
  error?: string
  /** Where the message actually went */
  channel?: MessageChannel
}

/**
 * Send a message to a user: in-app (push) for app-channel users, otherwise SMS via Twilio
 * with exponential backoff retry. Name kept as sendSMS so the ~22 existing callers don't change.
 */
export async function sendSMS(
  payload: SMSPayload,
  logOptions?: SMSLogOptions,
  maxRetries = 3
): Promise<SMSResult> {
  if (payload.channel !== 'sms' && !payload.accountSid && !payload.from) {
    try {
      const appResult = await tryAppDelivery(payload, logOptions)
      if (appResult) return appResult
    } catch (err) {
      // Routing must never block a message — fall through to SMS.
      console.error('App delivery routing failed, falling back to SMS:', err)
    }
  }
  return await sendViaTwilio(payload, logOptions, maxRetries)
}

/**
 * Carrier/TCPA compliance boilerplate ("Reply STOP to opt out.", "Msg & data rates may apply.")
 * is required on SMS only. In the app it's noise, and STOP/HELP mean nothing there, so it's
 * stripped from in-app messages. Covers the en/es/pt-BR strings in _shared/i18n.ts and the
 * common English variants senders hard-code.
 */
const SMS_COMPLIANCE_PATTERNS: RegExp[] = [
  // "Reply STOP to opt out." / "Reply HELP for help, STOP to cancel." / "Text STOP to stop."
  /\b(?:Reply|Text|Txt)\s+(?:HELP\b[^.!\n]*?,\s*)?STOP\b[^.!\n]*[.!]?/gi,
  /\b(?:Reply|Text)\s+HELP\b[^.!\n]*[.!]?/gi,
  // es / pt-BR: "Responde/Responda (HELP para ayuda/ajuda,) STOP para cancelar."
  /\bRespond[ea]\s+(?:HELP\b[^.!\n]*?,\s*)?STOP\b[^.!\n]*[.!]?/gi,
  /\bMsg\s*(?:&|and)\s*data\s+rates\s+may\s+apply[.!]?/gi,
  /\bMsg\s+frequency\s+varies[.!]?/gi,
  /\bLa\s+frecuencia\s+varía[.!]?/gi,
  /\bA\s+frequência\s+varia[.!]?/gi,
  /\bPueden\s+aplicar\s+tarifas\s+de\s+mensajes\s+y\s+datos[.!]?/gi,
  /\bPodem\s+incidir\s+tarifas\s+de\s+mensagem\s+e\s+dados[.!]?/gi,
]

export function stripSmsCompliance(body: string): string {
  let out = body
  for (const re of SMS_COMPLIANCE_PATTERNS) out = out.replace(re, '')
  return out
    .replace(/[ \t]+([.,!?])/g, '$1')   // space left before punctuation
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Deliver to the user app if the recipient is on the 'app' channel and has a working device.
 * Returns null whenever the message should go by SMS instead.
 */
async function tryAppDelivery(rawPayload: SMSPayload, logOptions?: SMSLogOptions): Promise<SMSResult | null> {
  // Same message minus SMS-only compliance text. If routing falls back to SMS, sendSMS sends
  // the original payload, footer intact.
  const payload = { ...rawPayload, body: stripSmsCompliance(rawPayload.body) || rawPayload.body }
  if (!apnsConfigured()) return null
  // deno-lint-ignore no-explicit-any -- callers pass clients created with different generics
  const supabase: any = logOptions?.supabase ?? serviceClient()
  if (!supabase) return null

  // Resolve the recipient. Prefer the caller's user_id; else match by phone (same rule as
  // twilio-webhook: prefer the non-lite profile when several share a phone).
  const knownUserId = logOptions?.extra?.user_id as string | undefined
  let profile: { id: string; messaging_channel: string | null } | null = null
  if (knownUserId) {
    const { data } = await supabase
      .from('profiles').select('id, messaging_channel').eq('id', knownUserId).maybeSingle()
    profile = data
  } else {
    const { data } = await supabase
      .from('profiles').select('id, messaging_channel, challenge_type')
      .eq('phone', payload.to).is('deleted_at', null)
    profile = data?.find((p: any) => p.challenge_type !== 'lite') ?? data?.[0] ?? null
  }
  if (!profile || profile.messaging_channel !== 'app') return null

  const { data: devices } = await supabase
    .from('user_push_tokens').select('token, bundle_id, environment').eq('user_id', profile.id)
  if (!devices?.length) {
    console.log(`User ${profile.id} is on the app channel but has no registered device — sending SMS`)
    return null
  }

  // Push first, log after: if every push fails we fall back to SMS and must not leave an
  // orphan "app" row in the thread.
  const results = await sendApnsAlert(
    devices.map((d: any) => ({ token: d.token, bundleId: d.bundle_id, environment: d.environment as ApnsEnvironment })),
    {
      aps: {
        alert: { title: 'Summit', body: truncate(payload.body, 180) },
        sound: 'default',
        'thread-id': 'summit-coach',
        ...(payload.quickReplies ? { category: notificationCategory(payload.quickReplies.kind) } : {}),
      },
      type: 'message',
      ...(payload.quickReplies ? { quick_replies: payload.quickReplies } : {}),
    },
  )

  const dead = results.filter((r) => r.invalidToken).map((r) => r.token)
  if (dead.length) {
    const { error } = await supabase.from('user_push_tokens').delete().in('token', dead)
    if (error) console.error('Error pruning dead push tokens:', error)
  }

  if (!results.some((r) => r.ok)) {
    console.log(`All pushes failed for user ${profile.id} — falling back to SMS`)
    return null
  }

  // The logged row is what the app shows in the chat, so app messages are ALWAYS logged —
  // to the caller's table when given, otherwise to sms_messages.
  try {
    if (logOptions) {
      await logSMS(logOptions, payload.to, payload.body, null, 'sent', null, 'app', payload.quickReplies)
    } else {
      await logSMS(
        { supabase, logTable: 'sms_messages', extra: { user_id: profile.id, ...(payload.mediaUrl ? { media_url: payload.mediaUrl } : {}) } },
        payload.to, payload.body, null, 'sent', null, 'app', payload.quickReplies,
      )
    }
  } catch (err) {
    console.error('Error logging app message:', err)
  }

  return { success: true, channel: 'app' }
}

/**
 * Send an SMS via Twilio with exponential backoff retry
 */
async function sendViaTwilio(
  payload: SMSPayload,
  logOptions: SMSLogOptions | undefined,
  maxRetries: number,
): Promise<SMSResult> {
  const { to, body } = payload
  const sid = payload.accountSid || TWILIO_ACCOUNT_SID!
  const token = payload.authToken || TWILIO_AUTH_TOKEN!
  const fromNumber = payload.from || TWILIO_PHONE_NUMBER!

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Authorization: `Basic ${btoa(`${sid}:${token}`)}`,
          },
          body: (() => {
            const params = new URLSearchParams({
              To: to,
              From: fromNumber,
              Body: body,
              // Localization (Workstream G): let Twilio down-convert stray unicode (curly
              // quotes, some symbols) to GSM-7 where it can, so we don't get pushed into
              // expensive 70-char UCS-2 segments unnecessarily. True accented chars (á, ã, ç)
              // still require UCS-2 — that cost is inherent to Spanish/Portuguese and expected.
              SmartEncoded: 'true',
            })
            if (payload.mediaUrl) params.set('MediaUrl', payload.mediaUrl)
            return params
          })(),
        }
      )

      const data = await response.json()

      if (response.ok) {
        // Log success if logOptions provided
        if (logOptions) {
          try {
            await logSMS(logOptions, to, body, data.sid, data.status || 'sent', null)
          } catch (err) {
            console.error('Error logging outbound SMS:', err)
          }
        }
        return { success: true, sid: data.sid, channel: 'sms' }
      }

      // Rate limited — apply exponential backoff
      if (response.status === 429) {
        if (attempt < maxRetries) {
          const delay = Math.pow(2, attempt) * 1000 // 1s, 2s, 4s
          console.log(`SMS rate limited, retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`)
          await sleep(delay)
          continue
        }
        const errorMsg = 'Rate limit exceeded after retries'
        if (logOptions) {
          try { await logSMS(logOptions, to, body, null, 'failed', errorMsg) } catch {}
        }
        return { success: false, error: errorMsg }
      }

      // Non-retryable API error
      const errorMsg = data.message || `Twilio API error: ${response.status}`
      if (logOptions) {
        try { await logSMS(logOptions, to, body, null, 'failed', errorMsg) } catch {}
      }
      return { success: false, error: errorMsg }
    } catch (error) {
      // Network error — retry with backoff
      if (attempt < maxRetries) {
        const delay = Math.pow(2, attempt) * 1000
        console.log(`SMS request failed, retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`)
        await sleep(delay)
        continue
      }
      const errorMsg = error instanceof Error ? error.message : 'Unknown error'
      if (logOptions) {
        try { await logSMS(logOptions, to, body, null, 'failed', errorMsg) } catch {}
      }
      return { success: false, error: errorMsg }
    }
  }

  return { success: false, error: 'Max retries exceeded' }
}

/**
 * Log SMS to the specified table
 */
async function logSMS(
  opts: SMSLogOptions,
  phone: string,
  body: string,
  sid: string | null,
  status: string,
  errorMsg: string | null,
  channel: MessageChannel = 'sms',
  quickReplies?: QuickReplySet,
): Promise<void> {
  const { supabase, logTable, extra = {} } = opts

  if (logTable === 'sms_messages') {
    const row: Record<string, unknown> = {
      direction: 'outbound',
      phone,
      body,
      sent_by_type: 'system',
      twilio_sid: sid,
      twilio_status: status,
      ...extra,
      // Only written for app messages: SMS rows rely on the column default ('sms'), so SMS
      // logging keeps working even if a function ships before the channel migration.
      ...(channel === 'app' ? { channel } : {}),
      // Buttons only matter in the app. (sms_reminders has no such column — reminders don't ask.)
      ...(channel === 'app' && quickReplies ? { quick_replies: quickReplies } : {}),
    }
    if (errorMsg) row.error_message = errorMsg
    const { error } = await supabase.from('sms_messages').insert(row)
    if (error) console.error('Error logging to sms_messages:', error)
  } else if (logTable === 'sms_reminders') {
    const row: Record<string, unknown> = {
      phone,
      message: body,
      status,
      twilio_sid: sid,
      ...extra,
      // Only written for app messages: SMS rows rely on the column default ('sms'), so SMS
      // logging keeps working even if a function ships before the channel migration.
      ...(channel === 'app' ? { channel } : {}),
    }
    if (errorMsg) row.error_message = errorMsg
    const { error } = await supabase.from('sms_reminders').insert(row)
    if (error) console.error('Error logging to sms_reminders:', error)
  }
}

let _serviceClient: ReturnType<typeof createClient> | null = null
function serviceClient(): ReturnType<typeof createClient> | null {
  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null
  _serviceClient ??= createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  return _serviceClient
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + '…'
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
