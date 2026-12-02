/**
 * Operational alerts to Eric, sent only when something changes state (starts failing, or
 * recovers), so an outage means one email, not one per call. State lives in public.ops_alerts.
 */
import { sendEmail } from './resend.ts'

const ADMIN_EMAIL = 'eric@summithealth.app'

/**
 * Record whether OpenAI is working. Emails on a change: failing → "OpenAI is failing" with the
 * reason, working again → "OpenAI is back". Never throws; alerts must not break the caller.
 */
// deno-lint-ignore no-explicit-any -- callers pass clients created with different generics
export async function reportOpenAIStatus(supabase: any, ok: boolean, detail = ''): Promise<void> {
  try {
    const key = 'openai'
    const { data: row } = await supabase.from('ops_alerts').select('failing').eq('key', key).maybeSingle()
    const wasFailing = row?.failing === true
    if (ok === !wasFailing) return // no change

    const { error } = await supabase.from('ops_alerts')
      .upsert({ key, failing: !ok, detail: detail.slice(0, 500), changed_at: new Date().toISOString() })
    if (error) { console.error('[ops_alerts] save failed', error); return }

    const subject = ok ? 'Summit: OpenAI is working again' : 'Summit: OpenAI is failing'
    const body = ok
      ? '<p>OpenAI calls are succeeding again. AI replies, habit ideas and digests are back.</p>'
      : `<p>OpenAI calls are failing, so Coach AI replies, habit ideas, texted habit help and Sunday digests won't work until this is fixed.</p>
         <p><b>Reason:</b> ${escapeHtml(detail) || 'unknown'}</p>
         <p>If it says <code>insufficient_quota</code>, add credit at platform.openai.com → Settings → Billing.
         If it says <code>invalid_api_key</code>, the OPENAI_API_KEY secret needs replacing.</p>`
    await sendEmail({ to: ADMIN_EMAIL, subject, html: body })
  } catch (e) {
    console.error('[ops_alerts] reportOpenAIStatus failed', e)
  }
}

/** True for OpenAI errors that won't fix themselves: no credit, bad or revoked key. */
export function isOpenAIAccountError(status: number, body: string): boolean {
  return status === 401 || (status === 429 && body.includes('insufficient_quota')) || status === 402
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!))
}
