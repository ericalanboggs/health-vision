/**
 * Shared outbound messaging utility. profiles.messaging_channel decides where a message goes:
 *   'app': saved to the user's Coach chat first (the sms_messages / sms_reminders row IS the
 *          in-app message), then a push. NEVER texted as a backup: if there's no phone
 *          registered or the push fails, the message is still waiting in Coach.
 *   'sms': Twilio, with exponential backoff on 429 and network errors (1s, 2s, 4s).
 *
 * The account always comes from the caller's user_id, never from a phone number. With no
 * user_id the message is a reply to a text from a number we couldn't match, so it's a text.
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

/**
 * Who automated messages may go to: anyone who chose the app, or anyone who agreed to texts.
 * sms_opt_in is consent for TEXTS only; using the app never requires or changes it.
 * CAN_MESSAGE_FILTER is the same rule for queries: `.or(CAN_MESSAGE_FILTER)`.
 */
export const CAN_MESSAGE_FILTER = 'messaging_channel.eq.app,sms_opt_in.eq.true'

export function canMessage(
  profile: { messaging_channel?: string | null; sms_opt_in?: boolean | null } | null | undefined,
): boolean {
  return profile?.messaging_channel === 'app' || profile?.sms_opt_in === true
}

const TWILIO_ACCOUNT_SID = Deno.env.get('TWILIO_ACCOUNT_SID')
const TWILIO_AUTH_TOKEN = Deno.env.get('TWILIO_AUTH_TOKEN')
const TWILIO_PHONE_NUMBER = Deno.env.get('TWILIO_PHONE_NUMBER')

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
   * 'sms': always send by SMS — use for phone verification / OTP, which must reach the phone,
   * and for replies that must go back by text (HELP, START, a crisis text).
   * Sends that override the Twilio account (accountSid/from, i.e. the lite challenge) are
   * always SMS.
   */
  channel?: 'auto' | 'sms'
  /**
   * Set on every scheduled/automatic send (not on replies or messages a coach writes). Checks
   * canMessage() again right before sending, in case the user opted out or switched since the
   * caller loaded their profile. Needs extra.user_id.
   */
  automated?: boolean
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
 * Send a message to a user, in the app or by SMS (see the top of this file). Name kept as
 * sendSMS so the ~22 existing callers don't change.
 */
export async function sendSMS(
  payload: SMSPayload,
  logOptions?: SMSLogOptions,
  maxRetries = 3
): Promise<SMSResult> {
  const alwaysSms = payload.channel === 'sms' || !!payload.accountSid || !!payload.from
  if (!alwaysSms) {
    const userId = logOptions?.extra?.user_id as string | null | undefined
    if (logOptions && userId) {
      const recipient = await loadRecipient(logOptions.supabase, userId)
      // If we can't tell where this person wants messages, don't guess by texting them.
      if (!recipient) return { success: false, error: 'Could not look up the recipient' }
      if (payload.automated && (recipient.deleted_at || !canMessage(recipient))) {
        console.log(`Not sending to ${userId}: account deleted, or no longer agrees to texts`)
        return { success: false, error: 'Recipient can no longer be messaged' }
      }
      if (recipient.messaging_channel === 'app') return await deliverToApp(payload, logOptions, userId)
    } else if (payload.automated) {
      return { success: false, error: 'Automated messages need a user_id' }
    }
  }
  return await sendViaTwilio(payload, logOptions, maxRetries)
}

interface Recipient {
  messaging_channel: string | null
  sms_opt_in: boolean | null
  deleted_at: string | null
}

/** Null if the profile doesn't exist or still can't be read after three tries. */
// deno-lint-ignore no-explicit-any -- callers pass clients created with different generics
async function loadRecipient(supabase: any, userId: string): Promise<Recipient | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(attempt * 300)
    const { data, error } = await supabase
      .from('profiles').select('messaging_channel, sms_opt_in, deleted_at').eq('id', userId).maybeSingle()
    if (!error) {
      if (!data) console.error(`Not sending: no profile for user ${userId}`)
      return data
    }
    console.error(`Recipient lookup failed for user ${userId}:`, error)
  }
  return null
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
 * Save the message to Coach, then push. Saved = delivered: a failed push doesn't fail the send
 * and never becomes a text. If it can't be saved, nothing is pushed, so the caller can retry
 * without the user seeing it twice.
 */
async function deliverToApp(
  rawPayload: SMSPayload,
  logOptions: SMSLogOptions,
  userId: string,
): Promise<SMSResult> {
  // Same message minus SMS-only compliance text.
  const payload = { ...rawPayload, body: stripSmsCompliance(rawPayload.body) || rawPayload.body }

  let saved = false
  try {
    saved = await logSMS(logOptions, payload.to, payload.body, null, 'sent', null, 'app', payload.quickReplies)
  } catch (err) {
    console.error('Error saving app message:', err)
  }
  if (!saved) return { success: false, error: 'Could not save the message to Coach', channel: 'app' }

  try {
    await pushMessage(payload, logOptions.supabase, userId)
  } catch (err) {
    console.error(`Push failed for user ${userId}; the message is in Coach:`, err)
  }
  return { success: true, channel: 'app' }
}

// deno-lint-ignore no-explicit-any -- callers pass clients created with different generics
async function pushMessage(payload: SMSPayload, supabase: any, userId: string): Promise<void> {
  if (!apnsConfigured()) return
  const { data: devices, error } = await supabase
    .from('user_push_tokens').select('token, bundle_id, environment').eq('user_id', userId)
  if (error) throw new Error(`Device lookup failed: ${error.message}`)
  if (!devices?.length) {
    console.log(`User ${userId} has no registered phone; the message is in Coach`)
    return
  }

  const results = await sendApnsAlert(
    // deno-lint-ignore no-explicit-any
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
    const { error: pruneError } = await supabase.from('user_push_tokens').delete().in('token', dead)
    if (pruneError) console.error('Error pruning dead push tokens:', pruneError)
  }
  if (!results.some((r) => r.ok)) console.log(`Every push failed for user ${userId}; the message is in Coach`)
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
 * Log a message to the specified table. Returns false if it couldn't be saved.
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
): Promise<boolean> {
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
    return !error
  } else {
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
    return !error
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + '…'
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}
