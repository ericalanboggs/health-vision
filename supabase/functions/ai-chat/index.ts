import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { reportOpenAIStatus, isOpenAIAccountError } from '../_shared/ops_alerts.ts'
import { aiAllowed, AI_CONSENT_REQUIRED } from '../_shared/access.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY')
/** Calls per member per UTC day. Generous for real use (habit ideas, vision help); stops abuse. */
const DAILY_LIMIT = Number(Deno.env.get('AI_CHAT_DAILY_LIMIT') ?? '50')
const MAX_TOKENS_CAP = 2000

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    // Require auth
    const authHeader = req.headers.get('Authorization')
    if (!authHeader) {
      return new Response(
        JSON.stringify({ error: 'Missing authorization header' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Verify JWT — any logged-in user can call this
    const supabase = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!)
    const token = authHeader.replace('Bearer ', '')
    const { data: { user }, error: authError } = await supabase.auth.getUser(token)

    if (authError || !user) {
      return new Response(
        JSON.stringify({ error: 'Invalid authorization token' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (!OPENAI_API_KEY) {
      return new Response(
        JSON.stringify({ error: 'OpenAI API key not configured' }),
        { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Parse request — same shape as OpenAI chat completions
    const { messages, temperature, max_tokens, response_format } = await req.json()

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return new Response(
        JSON.stringify({ error: 'messages array is required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // App members must have agreed to AI first (see _shared/access.ts aiAllowed).
    const { data: profile } = await supabase
      .from('profiles').select('messaging_channel, ai_consent_at').eq('id', user.id).maybeSingle()
    if (!aiAllowed(profile)) {
      return new Response(
        JSON.stringify(AI_CONSENT_REQUIRED),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Daily cap per member. If the counter itself fails, allow the call (log it) rather than
    // break AI for everyone over a bookkeeping error.
    const { data: withinLimit, error: usageError } = await supabase
      .rpc('bump_ai_chat_usage', { p_user_id: user.id, p_limit: DAILY_LIMIT })
    if (usageError) console.error('ai-chat usage count failed:', usageError)
    else if (withinLimit === false) {
      return new Response(
        JSON.stringify({ error: 'daily_limit', message: 'You’ve reached today’s limit for AI help. It resets tomorrow.' }),
        { status: 429, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Forward to OpenAI
    const openaiBody: Record<string, unknown> = {
      model: 'gpt-4o-mini',
      messages,
      max_tokens: Math.min(Number(max_tokens) || 1500, MAX_TOKENS_CAP),
    }
    if (temperature !== undefined) openaiBody.temperature = temperature
    if (response_format) openaiBody.response_format = response_format

    const openaiRes = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${OPENAI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(openaiBody),
    })

    if (!openaiRes.ok) {
      const errBody = await openaiRes.text()
      console.error('OpenAI API error:', openaiRes.status, errBody)
      if (isOpenAIAccountError(openaiRes.status, errBody)) {
        await reportOpenAIStatus(supabase, false, `ai-chat got ${openaiRes.status}: ${errBody.slice(0, 300)}`)
      }
      return new Response(
        JSON.stringify({ error: 'AI service error' }),
        { status: 502, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const openaiData = await openaiRes.json()

    // Return the content directly
    const content = openaiData.choices?.[0]?.message?.content
    return new Response(
      JSON.stringify({ content }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  } catch (error) {
    console.error('Error in ai-chat function:', error)
    return new Response(
      JSON.stringify({ error: error instanceof Error ? error.message : 'Unknown error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
