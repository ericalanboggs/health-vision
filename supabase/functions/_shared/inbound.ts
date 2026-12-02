/**
 * Who sent this inbound message?
 *
 * The message handlers (habit-sms-response, sms-*) run with the service role, so they must only
 * accept calls from our own functions, and must act on the account the caller already resolved:
 *   app message: app-send-message verifies the session → user id
 *   SMS:         twilio-webhook verifies Twilio's signature → account matched by phone
 * Either way the id travels in INBOUND_USER_HEADER. A phone number alone is not proof of who
 * someone is: profiles.phone is user-editable and isn't unique.
 *
 * INBOUND_USER_HEADER means nothing unless isInternalCall(req) is true. Always check that first.
 */

export const INBOUND_USER_HEADER = 'x-summit-user-id'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** True only when the caller holds the service-role key. Works whatever verify_jwt is set to. */
export function isInternalCall(
  req: Request,
  serviceRoleKey: string | undefined = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
): boolean {
  if (!serviceRoleKey) return false
  const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  return bearer === serviceRoleKey
}

/**
 * True when the caller sent a service-role JWT, whichever copy of the key it is (the scheduled
 * jobs store their own copies, which aren't byte-for-byte SUPABASE_SERVICE_ROLE_KEY).
 *
 * ONLY SAFE WITH verify_jwt ON: this reads the token's claims without checking its signature,
 * because the Supabase gateway already did. With verify_jwt off, anyone could forge one.
 * The public anon key and user logins carry other roles, so they're refused.
 */
export function isServiceRoleJwt(req: Request): boolean {
  if (isInternalCall(req)) return true
  const bearer = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  const payload = bearer.split('.')[1]
  if (!payload) return false
  try {
    const b64 = payload.replace(/-/g, '+').replace(/_/g, '/')
    const claims = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)))
    return claims?.role === 'service_role'
  } catch {
    return false
  }
}

export function forbidden(): Response {
  return new Response('Forbidden', { status: 403 })
}

/** Headers for passing an inbound message on to a handler as `userId`. */
export function forwardHeaders(serviceRoleKey: string | undefined, userId: string): Record<string, string> {
  return {
    'Content-Type': 'application/x-www-form-urlencoded',
    Authorization: `Bearer ${serviceRoleKey}`,
    [INBOUND_USER_HEADER]: userId,
  }
}

export interface PhoneCandidate {
  challenge_type?: string | null
  phone_verified?: boolean | null
}

/**
 * Choose the account for a real SMS when only the phone number is known. A verified account
 * always beats an unverified one, then Summit beats lite. If that still leaves more than one,
 * return null: no match is better than acting on the wrong person's account.
 */
export function pickProfileForPhone<T extends PhoneCandidate>(candidates: T[] | null | undefined): T | null {
  const all = candidates ?? []
  const verified = all.filter((p) => p.phone_verified === true)
  const pool = verified.length ? verified : all
  const summit = pool.filter((p) => p.challenge_type !== 'lite')
  const best = summit.length ? summit : pool
  return best.length === 1 ? best[0] : null
}

/**
 * Load the sender's profile. Call only after isInternalCall(req).
 * If the user-id header is present but invalid or unknown, this returns null. It never falls
 * back to phone, or a bad id could end up acting on someone else's account.
 */
// deno-lint-ignore no-explicit-any -- callers pass clients created with different generics
export async function resolveInboundProfile(supabase: any, req: Request, phone: string): Promise<any | null> {
  const userId = req.headers.get(INBOUND_USER_HEADER)
  if (userId !== null) {
    if (!UUID_RE.test(userId)) return null
    const { data, error } = await supabase
      .from('profiles').select('*').eq('id', userId).is('deleted_at', null).maybeSingle()
    if (error) console.error('Inbound profile lookup by id failed:', error)
    return error ? null : data ?? null
  }

  if (!phone) return null
  const { data, error } = await supabase
    .from('profiles').select('*').eq('phone', phone).is('deleted_at', null)
  if (error) {
    console.error('Inbound profile lookup by phone failed:', error)
    return null
  }
  const profile = pickProfileForPhone(data as PhoneCandidate[])
  if (!profile && data?.length) console.warn(`Inbound phone matches ${data.length} accounts; not guessing`)
  return profile
}
