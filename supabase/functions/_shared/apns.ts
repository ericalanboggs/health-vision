/**
 * Shared APNs (Apple Push Notification service) sender.
 *
 * Same auth as notify-coach-inbound: a short-lived ES256 JWT signed with the team's .p8 key
 * (one key works for every app on the team). Unlike the coach function, the topic (bundle id)
 * and host (production vs sandbox) are per-token, because the user app and the coach app are
 * different bundles, and Xcode debug builds register sandbox tokens.
 *
 * Env: APNS_KEY_P8, APNS_KEY_ID, APNS_TEAM_ID (already set for notify-coach-inbound).
 */

const APNS_KEY_P8 = Deno.env.get('APNS_KEY_P8')
const APNS_KEY_ID = Deno.env.get('APNS_KEY_ID')
const APNS_TEAM_ID = Deno.env.get('APNS_TEAM_ID')

const HOSTS = {
  production: 'api.push.apple.com',
  sandbox: 'api.development.push.apple.com',
} as const

export type ApnsEnvironment = keyof typeof HOSTS

export interface ApnsTarget {
  token: string
  bundleId: string
  environment: ApnsEnvironment
}

export interface ApnsResult {
  token: string
  status: number
  /** true when Apple says the token is dead and should be deleted */
  invalidToken: boolean
  ok: boolean
}

export function apnsConfigured(): boolean {
  return !!(APNS_KEY_P8 && APNS_KEY_ID && APNS_TEAM_ID)
}

// Apple accepts a provider token for up to 60 min and throttles over-frequent refreshes.
let cachedJwt: { token: string; madeAt: number } | null = null

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function pemToPkcs8(pem: string): ArrayBuffer {
  const body = pem
    .replace(/-----BEGIN PRIVATE KEY-----/, '')
    .replace(/-----END PRIVATE KEY-----/, '')
    .replace(/\s+/g, '')
  const raw = atob(body)
  const buf = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i)
  return buf.buffer
}

async function apnsJwt(): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000)
  if (cachedJwt && nowSec - cachedJwt.madeAt < 45 * 60) return cachedJwt.token

  const enc = new TextEncoder()
  const signingInput =
    b64url(enc.encode(JSON.stringify({ alg: 'ES256', kid: APNS_KEY_ID }))) + '.' +
    b64url(enc.encode(JSON.stringify({ iss: APNS_TEAM_ID, iat: nowSec })))

  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToPkcs8(APNS_KEY_P8!),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(signingInput))
  const token = signingInput + '.' + b64url(new Uint8Array(sig))
  cachedJwt = { token, madeAt: nowSec }
  return token
}

/**
 * Send one alert push to each target. Never throws; per-token results tell the caller which
 * tokens are dead (410 Unregistered, or 400 BadDeviceToken/DeviceTokenNotForTopic).
 */
export async function sendApnsAlert(
  targets: ApnsTarget[],
  payload: Record<string, unknown>,
): Promise<ApnsResult[]> {
  if (!apnsConfigured() || targets.length === 0) return []
  let jwt: string
  try {
    jwt = await apnsJwt()
  } catch (e) {
    console.error('[apns] JWT signing failed:', e)
    return targets.map((t) => ({ token: t.token, status: 0, invalidToken: false, ok: false }))
  }

  return await Promise.all(targets.map(async (t) => {
    try {
      const res = await fetch(`https://${HOSTS[t.environment] ?? HOSTS.production}/3/device/${t.token}`, {
        method: 'POST',
        headers: {
          authorization: `bearer ${jwt}`,
          'apns-topic': t.bundleId,
          'apns-push-type': 'alert',
          'apns-priority': '10',
        },
        body: JSON.stringify(payload),
      })
      let reason = ''
      if (!res.ok) {
        try { reason = (await res.json())?.reason || '' } catch { /* empty body */ }
        console.error(`[apns] ${res.status} ${reason} for token ${t.token.slice(0, 8)}…`)
      }
      const invalidToken =
        res.status === 410 ||
        (res.status === 400 && ['BadDeviceToken', 'DeviceTokenNotForTopic'].includes(reason))
      return { token: t.token, status: res.status, invalidToken, ok: res.ok }
    } catch (e) {
      console.error(`[apns] network error for token ${t.token.slice(0, 8)}…:`, e)
      return { token: t.token, status: 0, invalidToken: false, ok: false }
    }
  }))
}
