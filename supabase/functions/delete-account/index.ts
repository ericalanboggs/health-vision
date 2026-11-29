/**
 * delete-account — permanently deletes the signed-in user's Summit account.
 *
 * Called by the Summit user iOS app (Profile → Delete account). App Store guideline 5.1.1(v)
 * requires real deletion, not deactivation; the web's "Delete Account" (softDeleteAccount)
 * still only deactivates.
 *
 * POST {}  (no body needed; the user comes from the session JWT)
 *
 * Order matters, so a failure never leaves someone deleted but still billed:
 *   1. Cancel every live Stripe subscription for the customer (immediately, no proration).
 *      If Stripe fails, stop and return 502: nothing has been deleted yet.
 *   2. Delete rows that do NOT cascade from auth.users:
 *        - weekly_habits (no FK to auth.users in the migrations)
 *        - sms_messages (FK is ON DELETE SET NULL, which would keep message bodies; also matched
 *          by phone so unmatched inbound texts from this number go too)
 *        - lite_challenge_sms_log (no FK)
 *   3. auth.admin.deleteUser → cascades profiles and every other user_id table.
 *
 * Not done here (follow-up): revoking Sign in with Apple tokens via Apple's REST API. That needs
 * the Apple refresh token captured at sign-in plus a client secret signed with the .p8 key.
 *
 * Auth: the user's Supabase session JWT (gateway verification ON + re-checked here).
 * Deploy: supabase functions deploy delete-account
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import Stripe from 'https://esm.sh/stripe@14.14.0?target=deno'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const STRIPE_SECRET_KEY = Deno.env.get('STRIPE_SECRET_KEY')

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  const { data: { user }, error: authError } = await supabase.auth.getUser(jwt)
  if (authError || !user) return json({ error: 'Unauthorized' }, 401)
  const userId = user.id

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('phone, stripe_customer_id')
    .eq('id', userId)
    .maybeSingle()
  if (profileError) {
    console.error('[delete-account] profile load failed', profileError)
    return json({ error: 'Internal error' }, 500)
  }

  // 1. Stop billing first.
  const customerId = profile?.stripe_customer_id as string | null | undefined
  if (customerId) {
    if (!STRIPE_SECRET_KEY) {
      console.error('[delete-account] STRIPE_SECRET_KEY missing; refusing to delete a billed account')
      return json({ error: 'Billing is temporarily unavailable. Please try again later.' }, 502)
    }
    try {
      const stripe = new Stripe(STRIPE_SECRET_KEY, { apiVersion: '2023-10-16' })
      const subs = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 })
      for (const sub of subs.data) {
        if (sub.status === 'canceled' || sub.status === 'incomplete_expired') continue
        await stripe.subscriptions.cancel(sub.id, { prorate: false })
        console.log(`[delete-account] canceled ${sub.id} for ${userId}`)
      }
    } catch (e) {
      console.error('[delete-account] Stripe cancel failed', e)
      return json({ error: 'We couldn’t cancel your subscription, so nothing was deleted. Please try again.' }, 502)
    }
  }

  // 2. Rows that don't cascade from auth.users.
  const cleanups: Array<[string, () => PromiseLike<{ error: unknown }>]> = [
    ['weekly_habits', () => supabase.from('weekly_habits').delete().eq('user_id', userId)],
    ['sms_messages', () => supabase.from('sms_messages').delete().eq('user_id', userId)],
    ['lite_challenge_sms_log', () => supabase.from('lite_challenge_sms_log').delete().eq('user_id', userId)],
  ]
  if (profile?.phone) {
    cleanups.push(['sms_messages(phone)', () => supabase.from('sms_messages').delete().eq('phone', profile.phone)])
  }
  for (const [name, run] of cleanups) {
    const { error } = await run()
    if (error) {
      console.error(`[delete-account] cleanup ${name} failed`, error)
      return json({ error: 'Internal error' }, 500)
    }
  }

  // 3. The account itself; everything else cascades.
  const { error: deleteError } = await supabase.auth.admin.deleteUser(userId)
  if (deleteError) {
    console.error('[delete-account] deleteUser failed', deleteError)
    return json({ error: 'Internal error' }, 500)
  }

  console.log(`[delete-account] deleted ${userId}`)
  return json({ ok: true })
})

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } })
}
