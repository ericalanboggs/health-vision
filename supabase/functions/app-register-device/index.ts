/**
 * app-register-device — called by the Summit user iOS app.
 *
 * POST { action: 'register', token, bundleId, environment?: 'production'|'sandbox' }
 *   Saves the APNs device token for the signed-in user. Done with the service role so a device
 *   that changes hands (sign-out → someone else signs in) is reassigned instead of hitting an
 *   RLS conflict on the token primary key. Never changes where messages go: early builds sent
 *   channel: 'app' here automatically, so `channel` is ignored.
 *
 * POST { action: 'use_app' }
 *   The user chose to get their messages in the app. Works before a device is registered.
 *   Only changes messaging_channel. sms_opt_in is consent for texts, so it's never touched.
 *
 * POST { action: 'unregister', token }
 *   Removes the device (on sign-out). Messages keep going to Coach; they're never texted.
 *
 * Auth: the user's Supabase session JWT (gateway verification ON + re-checked here).
 * Deploy: supabase functions deploy app-register-device
 */

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

const TOKEN_RE = /^[0-9a-f]{64,200}$/i
const BUNDLE_RE = /^[A-Za-z0-9.-]{3,155}$/

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  try {
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
    const jwt = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
    const { data: { user }, error: authError } = await supabase.auth.getUser(jwt)
    if (authError || !user) return json({ error: 'Unauthorized' }, 401)

    const input = await req.json().catch(() => ({}))
    const action = input.action

    if (action === 'use_app') {
      const { data, error } = await supabase
        .from('profiles').update({ messaging_channel: 'app' })
        .eq('id', user.id).is('deleted_at', null)
        .select('messaging_channel')
      if (error) throw error
      if (!data?.length) return json({ error: 'Profile not found' }, 404)
      return json({ ok: true, channel: 'app' })
    }

    const token = String(input.token || '')
    if (!TOKEN_RE.test(token)) return json({ error: 'Invalid device token' }, 400)

    if (action === 'unregister') {
      const { error } = await supabase
        .from('user_push_tokens').delete().eq('token', token).eq('user_id', user.id)
      if (error) throw error
      return json({ ok: true })
    }

    if (action !== 'register') return json({ error: 'Unknown action' }, 400)

    const bundleId = String(input.bundleId || '')
    if (!BUNDLE_RE.test(bundleId)) return json({ error: 'Invalid bundleId' }, 400)
    const environment = input.environment === 'sandbox' ? 'sandbox' : 'production'

    const { error: tokenError } = await supabase.from('user_push_tokens').upsert(
      { token, user_id: user.id, bundle_id: bundleId, environment, updated_at: new Date().toISOString() },
      { onConflict: 'token' },
    )
    if (tokenError) throw tokenError

    const { data: profile } = await supabase
      .from('profiles').select('messaging_channel').eq('id', user.id).maybeSingle()
    return json({ ok: true, channel: profile?.messaging_channel ?? 'sms' })
  } catch (e) {
    console.error('[app-register-device]', e)
    return json({ error: 'Internal error' }, 500)
  }
})

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } })
}
