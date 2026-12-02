/**
 * openai-health-check — hourly cron. Makes the smallest possible OpenAI call (1 token) and
 * emails Eric when OpenAI starts failing (no credit, bad key, outage) and again when it
 * recovers. Every AI feature depends on it, and the app hides AI failures behind fallbacks,
 * so without this an outage can go unnoticed.
 *
 * Deploy with verify_jwt ON. Scheduled via call_edge_function (service-role JWT):
 *   select cron.schedule('openai-health-check', '7 * * * *',
 *     $$select call_edge_function('openai-health-check')$$);
 */
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { isServiceRoleJwt } from '../_shared/inbound.ts'
import { reportOpenAIStatus } from '../_shared/ops_alerts.ts'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

Deno.serve(async (req) => {
  if (!isServiceRoleJwt(req)) return json({ error: 'Unauthorized' }, 401)

  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  const key = Deno.env.get('OPENAI_API_KEY')
  if (!key) {
    await reportOpenAIStatus(supabase, false, 'OPENAI_API_KEY is not set')
    return json({ ok: false, reason: 'no_key' })
  }

  let ok = false
  let detail = ''
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'ok' }], max_tokens: 1 }),
      signal: AbortSignal.timeout(20000),
    })
    ok = res.ok
    if (!ok) detail = `${res.status}: ${(await res.text()).slice(0, 300)}`
  } catch (e) {
    detail = `request failed: ${e instanceof Error ? e.message : String(e)}`
  }

  // A plain rate limit (429 without insufficient_quota) or a one-off network blip isn't an
  // outage; only alert on real failures. One bad hour of 5xx is still worth knowing about.
  const transient = !ok && detail.startsWith('429') && !detail.includes('insufficient_quota')
  if (!transient) await reportOpenAIStatus(supabase, ok, detail)
  return json({ ok, detail: detail || undefined })
})
