/**
 * generate-motivation-batch
 * ─────────────────────────
 * Builds a week of Motivation Mode content for a contemplation-stage user.
 *
 * For each motivation_mode user:
 *   1. Load the coach-authored steering prompt (+ first name for the greeting). The
 *      steering prompt is the SOLE topic source — we deliberately do NOT feed the user's
 *      Vision/why from their profile, which is often stale or off-thesis.
 *   2. Load prior queue history so the content "builds on itself" (and to de-dup).
 *   3. gpt-4o-mini plans a coherent arc of N items (videos + articles + quotes) from the
 *      steering prompt + history. Each item ships a coach-voice framing line, and every
 *      video/article item ALSO ships a fallback quote.
 *   4. Resolve videos via youtube.searchShortVideos() (Reels/Shorts) and articles via
 *      tavily.searchArticles() (real, ranked web results — never an LLM-invented URL). If a
 *      video/article slot yields nothing (or fails link-verify), it degrades to its fallback
 *      quote — we NEVER persist a null/broken URL.
 *   5. Rows are written source='ai'. HYBRID APPROVAL: the user's first batch is written
 *      status='pending_review' (a human approves it to set the tone); once they have any
 *      approved/sent item, later batches are written status='approved' so the weekly cron
 *      is hands-off. Nothing sends until approved (see send-daily-motivation).
 *
 *   ┌── steering prompt + history ──► gpt-4o-mini ──► arc plan (JSON)
 *   │                                                            │
 *   │   video slot ─► searchShortVideos ─► verifyUrl ─┬─ ok ──► video row
 *   │                                                 └─ fail ─► fallback quote row
 *   │   quote slot ────────────────────────────────────────► quote row
 *   └──────────────────────────────────────────────► insert 'pending_review'
 *
 * Trigger: weekly pg_cron (no body) OR admin ({ userId, regenerate }).
 * Deploy with --no-verify-jwt (cron- and admin-invoked).
 */

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { loadUserContext } from '../_shared/user_context.ts'
import { coachKnowledgeBlock, languageDirective } from '../_shared/coach_knowledge.ts'
import { YouTubeAPI } from '../generate-weekly-digest/youtubeApi.ts'
import { TavilyAPI } from './tavilyApi.ts'
import { aiAllowed } from '../_shared/access.ts'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
const OPENAI_API_KEY = Deno.env.get('OPENAI_API_KEY')!
const YOUTUBE_API_KEY = Deno.env.get('YOUTUBE_API_KEY')!
const TAVILY_API_KEY = Deno.env.get('TAVILY_API_KEY') || ''
// Same fallback as send-admin-sms so admin auth works even without the secret set.
const ADMIN_EMAILS = (Deno.env.get('ADMIN_EMAILS') || 'eric.alan.boggs@gmail.com,eric@summithealth.app')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean)

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

// Shared voice directive for all generated SMS framing — keeps the planner and the
// video-framer consistent, and warmer than a plain "be warm" instruction.
const FRAMING_VOICE =
  'VOICE: warm, genuinely encouraging, and human — like a coach who is glad to see them. A little positivity ' +
  'goes a long way; celebrate the small stuff. Use 1–2 tasteful emoji that fit the moment (e.g. 🌿 ⛰️ ☀️ 💚 😌 🙌) ' +
  '— never more, never forced. Lead with a touch of warmth, close on the tiny action.'

interface PlannedItem {
  type: 'video' | 'article' | 'quote'
  theme: string
  search_query?: string
  quote_text?: string
  quote_author?: string
  coach_framing: string
}

async function callOpenAI(systemPrompt: string, userPrompt: string, temperature = 0.7, maxTokens = 1400): Promise<string> {
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENAI_API_KEY}` },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }],
      max_tokens: maxTokens,
      temperature,
      response_format: { type: 'json_object' },
    }),
  })
  if (!response.ok) {
    const errText = await response.text()
    console.error('OpenAI API error:', response.status, errText)
    throw new Error(`OpenAI API error: ${response.status}`)
  }
  const data = await response.json()
  return data.choices?.[0]?.message?.content || ''
}

function parseJSON(content: string): any {
  let jsonStr = content.trim()
  if (jsonStr.startsWith('```')) {
    jsonStr = jsonStr.replace(/^```json?\n?/, '').replace(/\n?```$/, '')
  }
  return JSON.parse(jsonStr)
}

/** Best-effort link check: drop anything that doesn't return 200. */
async function verifyUrl(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: 'HEAD', redirect: 'follow' })
    return res.ok
  } catch (_e) {
    return false
  }
}

/**
 * Returns the user's LOCAL calendar date, N days from today, as YYYY-MM-DD.
 * Anchors on the user's local "today" (not UTC) so late-evening generation doesn't
 * skew the first scheduled date a day forward.
 */
function localDatePlus(tz: string, days: number): string {
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: tz }) // user-local YYYY-MM-DD
  const [y, m, d] = todayStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  dt.setUTCDate(dt.getUTCDate() + days)
  return dt.toISOString().split('T')[0]
}

/** User's local day-of-week (0=Sun..6=Sat). */
function localDow(tz: string): number {
  const wd = new Date().toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' })
  const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
  return map[wd] ?? 0
}

/** Day name + arc phase for a YYYY-MM-DD date (Mon–Wed = expansion, Thu–Sat = consolidation). */
function dayInfo(dateStr: string): { day: string; phase: 'expansion' | 'consolidation' } {
  const dow = new Date(`${dateStr}T12:00:00Z`).getUTCDay() // noon UTC → weekday is TZ-stable
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
  return { day: names[dow], phase: dow >= 1 && dow <= 3 ? 'expansion' : 'consolidation' }
}

/**
 * Front-loaded weekly shape (9 items). More early in the week when the user has
 * the most time + attention, tapering to a gentle close; Sunday is the readiness
 * check-in (no content — see send-daily-motivation). offset = days from the week's
 * Monday. phase drives the arc: expansion (spark/introduce) → consolidation (let it land).
 */
const WEEK_SHAPE: { day: string; offset: number; phase: 'expansion' | 'consolidation' }[] = [
  { day: 'Monday',    offset: 0, phase: 'expansion' },
  { day: 'Monday',    offset: 0, phase: 'expansion' },
  { day: 'Tuesday',   offset: 1, phase: 'expansion' },
  { day: 'Tuesday',   offset: 1, phase: 'expansion' },
  { day: 'Wednesday', offset: 2, phase: 'expansion' },
  { day: 'Wednesday', offset: 2, phase: 'expansion' },
  { day: 'Thursday',  offset: 3, phase: 'consolidation' },
  { day: 'Friday',    offset: 4, phase: 'consolidation' },
  { day: 'Saturday',  offset: 5, phase: 'consolidation' },
]

// Deterministic pre-filter: drop obvious hustle/grind content before it reaches the LLM.
const HUSTLE_RE = /(no excuses|kill your|grind|hustle|beast mode|rise and shine|5\s?am|discipline equals|alpha|stop being lazy|motivational speech|crush it|pump.?up|sigma|warrior mindset|push harder|never quit|outwork)/i
function isHustle(title = ''): boolean {
  return HUSTLE_RE.test(title)
}

// Drop non-article results (video/social/shopping/files) before they reach the LLM.
const JUNK_DOMAIN_RE = /(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|twitter\.com|x\.com|pinterest\.|reddit\.com|amazon\.|\.pdf(?:$|\?))/i
function isJunkArticle(url = ''): boolean {
  return JUNK_DOMAIN_RE.test(url)
}

/**
 * Lenient link check for articles. Tavily only returns live, indexed URLs, so
 * the real risk isn't a hallucinated link — it's that a reputable publisher
 * (HBS, NYT, etc.) blocks our bot with a 401/403/405 even though the page is
 * fine. So we GET with a browser-ish UA and reject only clear dead ends.
 */
async function verifyArticleUrl(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; SummitHealthBot/1.0)' },
    })
    return res.status !== 404 && res.status !== 410
  } catch (_e) {
    return false
  }
}

/**
 * Second pass: given the REAL candidates (title + description/snippet) returned by a search
 * API, let the model pick the ONE that genuinely fits the permission genre + theme AND write
 * the framing grounded in that actual piece. Returns { fit:false } if none fit (caller falls
 * back to a quote). This is what keeps the SMS text connected to the video/article the user
 * actually receives. `kind` only tunes the wording — the logic is identical for both.
 */
async function pickAndFrameContent(
  kind: 'video' | 'article',
  item: PlannedItem,
  candidates: { title: string; description: string }[],
  steeringPrompt: string,
  knowledgeHaystack: string,
  lang = 'en',
): Promise<{ fit: boolean; index?: number; coach_framing?: string }> {
  const noun = kind === 'video' ? 'short video' : 'article'
  const contentWord = kind === 'video' ? 'video CONTENT' : 'article'
  const list = candidates.map((c, i) => `${i}. "${c.title}" — ${(c.description || '').slice(0, 200)}`).join('\n')
  const system = [
    coachKnowledgeBlock(knowledgeHaystack),
    '',
    `You are choosing ONE ${noun} for a burned-out, contemplation-stage user, and writing the SMS that ships with it.`,
    'PERMISSION genre only ("do less, on purpose"). REJECT hustle / grind / discipline / "no excuses" / pump-up /',
    `motivational-speech content — it repels this audience. The ${contentWord} must genuinely match the message you write;`,
    kind === 'video'
      ? 'do not describe a calm video if the clip is a hype speech.'
      : 'do not describe a thoughtful read if the piece is clickbait or a thinly-veiled ad.',
    `Write coach_framing: an SMS-length note in the Summit coach voice that reflects what THIS specific ${noun}`,
    'actually is, ties to the coach steering prompt, and ENDS with one absurdly small, optional action tied to it.',
    FRAMING_VOICE,
    'If NONE of the candidates fit the permission genre AND the theme, return {"fit":false}.',
    'Respond as JSON: {"fit":true|false,"index":<number>,"coach_framing":"..."}',
  ].join('\n') + languageDirective(lang)
  const user = [
    `THEME: ${item.theme}`,
    `COACH STEERING (the sole thesis — frame everything around this): ${steeringPrompt}`,
    '',
    `CANDIDATE ${kind === 'video' ? 'VIDEOS' : 'ARTICLES'}:`,
    list,
  ].join('\n')
  const raw = await callOpenAI(system, user, 0.6, 400)
  return parseJSON(raw)
}

/**
 * Build one user's batch and insert it. Returns a small summary.
 */
async function buildBatchForUser(
  supabase: ReturnType<typeof createClient>,
  youtube: YouTubeAPI,
  tavily: TavilyAPI,
  profile: { id: string; motivation_prompt: string | null; motivation_cadence: string | null; timezone: string | null; motivation_pref: string | null; preferred_language: string | null },
  regenerate: boolean,
  retune = false,
): Promise<{ userId: string; status: string; inserted?: number; detail?: string }> {
  const userId = profile.id

  // Guard: don't pile up un-reviewed batches unless explicitly regenerating.
  // (Skipped for retune — a mid-week re-tune intentionally rewrites upcoming content.)
  if (!retune) {
    const { data: pending } = await supabase
      .from('motivation_content_queue')
      .select('id')
      .eq('user_id', userId)
      .eq('status', 'pending_review')
      .limit(1)
    if (pending && pending.length > 0 && !regenerate) {
      return { userId, status: 'skipped', detail: 'pending_review batch already exists (pass regenerate=true to replace)' }
    }
    if (regenerate && pending && pending.length > 0) {
      await supabase.from('motivation_content_queue').delete().eq('user_id', userId).eq('status', 'pending_review')
    }
  }

  if (!profile.motivation_prompt) {
    return { userId, status: 'skipped', detail: 'no motivation_prompt set' }
  }

  const ctx = await loadUserContext(supabase, userId, profile.timezone || undefined)

  // History (last ~20 sent/queued) so the arc builds on itself + we de-dup.
  const { data: history } = await supabase
    .from('motivation_content_queue')
    .select('content_type, title, url, theme:body, week_batch')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(20)
  const seenUrls = new Set((history || []).map((h: any) => h.url).filter(Boolean))
  const historyLines = (history || [])
    .map((h: any) => `- [${h.content_type}] ${h.title || h.theme || ''}`)
    .join('\n') || '(none yet — this is the first batch)'

  // Closed-loop steer: the durable, accumulated content-preference note (written by
  // mid-week replies + weekly check-ins). High-priority steering alongside the prompt.
  const contentPref = (profile.motivation_pref || '').trim() || null
  const lang = profile.preferred_language || 'en'

  const tz = profile.timezone || 'America/Chicago'
  const todayStr = localDatePlus(tz, 0)

  // ── Determine the slots to fill (date + day + arc phase) ──────────────────
  // Normal weekly batch → the front-loaded WEEK_SHAPE anchored to the upcoming Monday.
  // Re-tune → the SAME dates as the user's not-yet-sent upcoming cards (which we replace),
  // so a mid-week ask reshapes what's coming without disturbing the weekly rhythm.
  let slots: { date: string; day: string; phase: 'expansion' | 'consolidation' }[]
  let newStatus: string
  let weekBatch: number

  if (retune) {
    const { data: unsent } = await supabase
      .from('motivation_content_queue')
      .select('id, scheduled_date, week_batch')
      .eq('user_id', userId)
      .in('status', ['approved', 'pending_review'])
      .gte('scheduled_date', todayStr)
      .order('scheduled_date', { ascending: true })
      .order('created_at', { ascending: true })
    if (!unsent || unsent.length === 0) {
      return { userId, status: 'skipped', detail: 'no unsent upcoming content to re-tune (preference saved for next week)' }
    }
    await supabase.from('motivation_content_queue').delete().in('id', unsent.map((u: any) => u.id))
    slots = unsent.map((u: any) => ({ date: u.scheduled_date, ...dayInfo(u.scheduled_date) }))
    newStatus = 'approved' // a re-tune replaces already-approved content mid-flow
    weekBatch = (unsent[0] as any).week_batch || 1
  } else {
    const daysUntilMonday = (1 - localDow(tz) + 7) % 7
    slots = WEEK_SHAPE.map(s => ({ date: localDatePlus(tz, daysUntilMonday + s.offset), day: s.day, phase: s.phase }))

    // Hybrid approval: the FIRST batch waits for an admin (sets the tone); once the user
    // has any approved/sent item, later batches auto-approve. Stateless — derived from history.
    const { data: priorApproved } = await supabase
      .from('motivation_content_queue')
      .select('id')
      .eq('user_id', userId)
      .in('status', ['approved', 'sent'])
      .limit(1)
    newStatus = (priorApproved && priorApproved.length > 0) ? 'approved' : 'pending_review'

    const { data: lastBatch } = await supabase
      .from('motivation_content_queue')
      .select('week_batch')
      .eq('user_id', userId)
      .order('week_batch', { ascending: false })
      .limit(1)
      .maybeSingle()
    weekBatch = (lastBatch?.week_batch || 0) + 1
  }

  const itemCount = slots.length
  const scheduleLines = slots
    .map((s, i) => `  ${i + 1}. ${s.day} — ${s.phase.toUpperCase()}`)
    .join('\n')

  // ── Plan the arc ──────────────────────────────────────────────────────────
  // Drive the haystack off the steering prompt ALONE so coach_knowledge surfaces
  // condition slices relevant to what the user actually asked for — not stale
  // themes from their profile Vision/why.
  const knowledgeHaystack = profile.motivation_prompt
  const systemPrompt = [
    coachKnowledgeBlock(knowledgeHaystack),
    '',
    'You are planning a week of daily "Motivation Mode" content for a user who is NOT yet ready for habit',
    'tracking — they are in the contemplation stage, and likely burned out and depleted. Your job is to build',
    'readiness, never to pressure them. They are an existing user (retention), so do NOT pitch sign-ups.',
    '',
    'GENRE (critical): this audience is burned out. "Rise and grind", hustle, discipline, 5am-club content',
    'REPELS them. The motivation that lands is PERMISSION: you do not have to earn rest, one small boundary is',
    'enough this week, movement counts even as a 5-minute walk. The message is "do less, on purpose" — never "be more".',
    '',
    'MICRO-ACTION (critical): every single piece must END with ONE absurdly small, near-zero-effort action tied',
    'to the steering prompt, framed as a gentle invitation they can take or leave — NOT an assignment. So small it',
    'is almost impossible to refuse (e.g. "decline one meeting this week", "lights out 10 minutes earlier tonight",',
    '"one 5-minute walk, that is it"). The content is the hook; this tiny action is the point.',
    '',
    `Plan exactly ${itemCount} items as ONE COHERENT WEEKLY ARC that builds across the week AND builds forward from`,
    'what they have already seen (below), pointed squarely at the COACH STEERING PROMPT — that prompt is the SOLE',
    'thesis. Do NOT introduce themes from anywhere else; if a topic is not in the steering prompt, it does not belong.',
    '',
    'WEEKLY SHAPE (front-loaded — the user has the most time + attention early in the week). Plan the items IN ORDER;',
    'item N maps to this slot:',
    scheduleLines,
    'PHASES: EXPANSION (Mon–Wed) = the richer, idea-introducing beats — favor short videos + articles that open a',
    'thread and give them something to chew on while they have bandwidth. CONSOLIDATION (Thu–Sat) = gentler, shorter —',
    'favor quotes and brief reflective nudges that help the early-week ideas LAND, not pile on more to process. The',
    'week should feel like it opens, deepens, then settles — a single build, not 9 disconnected cards. (Sunday is a',
    'separate readiness check-in, not your job here.)',
    'CROSS-WEEK: this is week-over-week continuous — pick up the throughline where last week left off (per the history',
    'below), deepening it, rather than restarting from scratch each Monday.',
    'Blend three content types across the arc — short videos (Reels/Shorts, under ~5 min), short articles',
    '(a quick, reputable read), and quotes — choosing whatever best serves the phase + steering prompt for each slot.',
    'For each VIDEO item: give a SPECIFIC, calming search_query (e.g. "gentle restorative yoga 5 minutes",',
    '"box breathing for stress relief", "short body scan for sleep"). AVOID the words "motivation",',
    '"motivational speech", "no excuses", "hustle", "discipline" — those surface grind content that repels',
    'this user. Also give a fallback quote_text/quote_author (used only if no good video is found).',
    'For each ARTICLE item: give a search_query written exactly like a thoughtful Google search for the BEST',
    'existing resources on the steering-prompt topic (e.g. "best articles on rediscovering purpose after burnout",',
    '"leaving a corporate career to follow your passion", "how to explore what to do next in your career"). Aim',
    'for reputable, reflective reads — not listicles or ads. Also give a fallback quote_text/quote_author (used',
    'only if no good article is found).',
    'For each QUOTE item: prefer a REAL, attributable quote that names a mechanism or lands a counterintuitive',
    'reframe. Do NOT use "Unknown" / "Anonymous" — if you cannot attribute it confidently, write an original',
    'one-line reframe in the coach voice and leave quote_author empty. Ban platitudes ("small changes lead to big',
    'results", "you can\'t pour from an empty cup") — they are filler.',
    'For EVERY item: write coach_framing — a warm, SMS-length note in the Summit coach voice that introduces the',
    'piece, ties it to the steering prompt, and ENDS with the one tiny action. Do not number them or say "today\'s".',
    FRAMING_VOICE,
    '',
    'Respond as JSON: {"items":[{"type":"video|article|quote","theme":"...","search_query":"...","quote_text":"...","quote_author":"...","coach_framing":"..."}]}',
  ].join('\n') + languageDirective(lang)

  const userPrompt = [
    `USER: ${ctx.firstName}`,
    '',
    retune
      ? `⚡ MID-WEEK RE-TUNE: the user just asked for a change (captured in CONTENT PREFERENCES below). ` +
        `Regenerate the remaining ${itemCount} card(s) for this week to honor it RIGHT NOW — pick up ` +
        `immediately from what they've already seen; this is a direct, responsive answer to their ask.`
      : '',
    '',
    `COACH STEERING PROMPT — the SOLE source of truth for what this content is about.`,
    `Build every item from this and nothing else; do not infer topics from elsewhere:`,
    profile.motivation_prompt,
    '',
    contentPref
      ? `CONTENT PREFERENCES — what this user has explicitly asked for (honor this strongly; shift the ` +
        `mix/tone/specificity/level accordingly, while staying within the steering prompt):\n${contentPref}`
      : '',
    '',
    `ALREADY SENT/QUEUED (do not repeat these; build FORWARD from them — continue the throughline):`,
    historyLines,
  ].filter(Boolean).join('\n')

  let planned: PlannedItem[]
  try {
    const raw = await callOpenAI(systemPrompt, userPrompt)
    const parsed = parseJSON(raw)
    planned = Array.isArray(parsed) ? parsed : (parsed.items || [])
  } catch (e) {
    console.error(`[${userId}] arc planning failed:`, e)
    return { userId, status: 'error', detail: 'arc planning failed' }
  }
  if (!planned || planned.length === 0) {
    return { userId, status: 'error', detail: 'planner returned no items' }
  }

  // ── Resolve each item to a concrete row ───────────────────────────────────
  // Each planned item lands on its pre-computed slot date (front-loaded curve for a
  // weekly batch, or the replaced cards' dates for a re-tune).
  const rows: any[] = []
  const plan = planned.slice(0, itemCount)
  for (let i = 0; i < plan.length; i++) {
    const item = plan[i]
    const scheduledDate = (slots[i] || slots[slots.length - 1]).date

    let resolved: any = null

    if (item.type === 'video' && item.search_query) {
      // Pass 1 already produced the query. Resolve REAL candidates, drop dupes + obvious hustle.
      const candidates = (await youtube.searchShortVideos(item.search_query, 6))
        .filter(v => !seenUrls.has(YouTubeAPI.watchUrl(v.videoId)) && !isHustle(v.title))
      if (candidates.length > 0) {
        try {
          // Pass 2: model picks the best-fitting real clip + writes framing grounded in it (or rejects all).
          const pick = await pickAndFrameContent('video', item, candidates, profile.motivation_prompt || '', knowledgeHaystack, lang)
          const chosen = pick?.fit && pick.index != null ? candidates[pick.index] : null
          if (chosen) {
            const url = YouTubeAPI.watchUrl(chosen.videoId)
            if (await verifyUrl(url)) {
              seenUrls.add(url)
              resolved = {
                content_type: 'video',
                title: chosen.title,
                url,
                body: item.theme || (chosen.description || '').slice(0, 280),
                coach_framing: pick.coach_framing || item.coach_framing,
              }
            }
          }
        } catch (e) {
          console.error(`[${userId}] video pick/frame failed:`, e)
        }
      }
    }

    if (!resolved && item.type === 'article' && item.search_query) {
      // Real, ranked web results from Tavily — never an LLM-invented URL.
      const candidates = (await tavily.searchArticles(item.search_query, 6))
        .filter(a => !seenUrls.has(a.url) && !isJunkArticle(a.url) && !isHustle(a.title))
      if (candidates.length > 0) {
        try {
          // Same two-pass pick+frame as video, grounded in the real article snippets.
          const pick = await pickAndFrameContent(
            'article',
            item,
            candidates.map(a => ({ title: a.title, description: a.content })),
            profile.motivation_prompt || '',
            knowledgeHaystack,
            lang,
          )
          const chosen = pick?.fit && pick.index != null ? candidates[pick.index] : null
          if (chosen && await verifyArticleUrl(chosen.url)) {
            seenUrls.add(chosen.url)
            resolved = {
              content_type: 'article',
              title: chosen.title,
              url: chosen.url,
              body: item.theme || (chosen.content || '').slice(0, 280),
              coach_framing: pick.coach_framing || item.coach_framing,
            }
          }
        } catch (e) {
          console.error(`[${userId}] article pick/frame failed:`, e)
        }
      }
    }

    // Quote, or video/article-slot fallback to its quote (used when no link fit the permission genre)
    if (!resolved) {
      const qText = item.quote_text
      if (qText) {
        // Drop placeholder attributions so we never ship "— Unknown".
        const rawAuthor = (item.quote_author || '').trim()
        const author = /^(unknown|anonymous|n\.?\/?a\.?)$/i.test(rawAuthor) ? '' : rawAuthor
        resolved = {
          content_type: 'quote',
          title: author ? `— ${author}` : 'Quote',
          url: null,
          body: author ? `"${qText}" — ${author}` : `"${qText}"`,
          coach_framing: item.coach_framing,
        }
      }
    }

    if (resolved) {
      rows.push({
        user_id: userId,
        ...resolved,
        week_batch: weekBatch,
        scheduled_date: scheduledDate,
        status: newStatus,
        source: 'ai',
      })
    }
  }

  if (rows.length === 0) {
    return { userId, status: 'error', detail: 'no items resolved (link + quote fallback both failed)' }
  }

  const { error: insertError } = await supabase.from('motivation_content_queue').insert(rows)
  if (insertError) {
    console.error(`[${userId}] insert failed:`, insertError)
    return { userId, status: 'error', detail: insertError.message }
  }

  return { userId, status: 'ok', inserted: rows.length, detail: `batch ${weekBatch} (${newStatus})` }
}

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY)
  const youtube = new YouTubeAPI(YOUTUBE_API_KEY)
  const tavily = new TavilyAPI(TAVILY_API_KEY)

  // ── Auth: allow cron/trigger (service-role bearer) OR an admin JWT ─────────
  const token = (req.headers.get('Authorization') || '').replace('Bearer ', '').trim()
  let authed = token === SUPABASE_SERVICE_ROLE_KEY
  if (!authed && token) {
    // DB triggers authenticate with the app_config service_role_key, which can differ
    // from the injected env key if the key was rotated after app_config was seeded.
    const { data: cfg } = await supabase.from('app_config').select('value').eq('key', 'service_role_key').maybeSingle()
    if (cfg?.value && token === cfg.value) authed = true
  }
  if (!authed && token) {
    try {
      const { data: { user } } = await supabase.auth.getUser(token)
      authed = !!user && ADMIN_EMAILS.includes((user.email || '').toLowerCase())
    } catch (_e) { authed = false }
  }
  if (!authed) {
    return new Response(JSON.stringify({ error: 'unauthorized' }), {
      status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  let body: { userId?: string; regenerate?: boolean; retune?: boolean } = {}
  try { body = await req.json() } catch (_e) { /* cron sends no body */ }

  // Target one user (admin/retune) or all motivation_mode users (cron).
  let query = supabase
    .from('profiles')
    .select('id, motivation_prompt, motivation_cadence, timezone, motivation_pref, preferred_language, messaging_channel, ai_consent_at')
    .eq('motivation_mode', true)
  if (body.userId) query = query.eq('id', body.userId)

  const { data: users, error: usersError } = await query
  if (usersError) {
    return new Response(JSON.stringify({ error: usersError.message }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const results = []
  for (const profile of users || []) {
    // The batch is written by AI from what they asked for. App members who haven't agreed to
    // AI get no new batch until they do (the app asks the next time they use an AI feature).
    if (!aiAllowed(profile)) {
      console.log(`[${profile.id}] skipped: no AI consent`)
      results.push({ userId: profile.id, status: 'skipped_no_ai_consent' })
      continue
    }
    try {
      results.push(await buildBatchForUser(supabase, youtube, tavily, profile as any, !!body.regenerate, !!body.retune))
    } catch (e) {
      console.error(`[${(profile as any).id}] batch error:`, e)
      results.push({ userId: (profile as any).id, status: 'error', detail: String(e) })
    }
  }

  return new Response(JSON.stringify({ success: true, count: results.length, results }), {
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
})
