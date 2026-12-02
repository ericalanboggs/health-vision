# Summit Health — Developer Handoff Guide

> Living document. Last updated: 2026-08-20.

**Scope: this repo only** — the product app at `go.summithealth.app` (React SPA,
Supabase edge functions, Postgres, Twilio, Stripe). The **marketing site**
(`summithealth.app`, including every `/use-cases/*` page and the blog) is a
separate Astro repo, **`summit-web`**, deployed by Vercel. Framer was retired
2026-08-19. See `CLAUDE.md` for the split before assuming a page lives here.

**Companion docs:**
- [`SUMMIT_COACH_VOICE.md`](./SUMMIT_COACH_VOICE.md) — voice and tone guide for all user-facing copy (SMS messages, email content, AI system prompts, challenge content). Read this before writing or editing any user-facing text.

---

## 1. System Overview

**Summit Health** is a habit coaching platform with SMS-based tracking, AI-powered responses, Stripe subscriptions, and structured multi-week challenges.

### Tech Stack
| Layer | Technology |
|-------|-----------|
| Frontend | React 18, Vite 5, Tailwind CSS 3 |
| Design System | `@summit/design-system` (monorepo workspace, Tailwind + CVA, Storybook) |
| Backend | Supabase Edge Functions (Deno runtime) |
| Database | PostgreSQL (Supabase-hosted), RLS on all tables |
| Auth | Supabase Auth (magic links, OAuth, password) with PKCE flow |
| Payments | Stripe (subscriptions + one-time payments) |
| SMS | Twilio (two accounts: main Summit + lite challenge) |
| Email | Resend (transactional + drip) |
| AI | OpenAI gpt-4o-mini (habit tracking parsing, coaching) |
| Analytics | PostHog (events, session recording) |
| Hosting | Vercel (auto-deploy on push to `main`) |

### Repository Structure
```
health-vision/
├── src/                          # React frontend
│   ├── pages/                    # Route components
│   ├── services/                 # Data layer (Supabase queries)
│   ├── components/               # Shared UI components
│   │   ├── admin/                # Admin dashboard components
│   │   └── steps/                # Onboarding journey steps
│   ├── data/                     # Hardcoded config (challengeConfig.js)
│   └── lib/                      # Supabase client, PostHog
├── design-system/                # @summit/design-system workspace
│   ├── components/               # Button, Card, Modal, Input, etc.
│   └── tokens/                   # Tailwind preset, design tokens
├── supabase/
│   ├── functions/                # Edge functions (Deno)
│   │   ├── _shared/              # Shared utilities (sms.ts, resend.ts)
│   │   └── [function-name]/      # One directory per function
│   └── migrations/               # SQL migrations (YYYYMMDD_name.sql)
└── vercel.json                   # SPA rewrites, domain redirects
```

---

## 2. Frontend Architecture

### Design System (`@summit/design-system`)

**All frontend work must use the design system by default.** The `design-system/` workspace provides shared components (Button, Card, Modal, Input, Toggle, Select, etc.), color tokens, and a Tailwind preset. When building or modifying UI:

1. **Use design system components** before reaching for raw HTML or one-off styled elements.
2. **Use design system color tokens** (`summit-forest`, `summit-emerald`, `summit-sage`, `summit-mint`, `summit-lime`, `summit-moss`) — never introduce ad-hoc colors (e.g., amber, orange, blue) unless explicitly requested.
3. **Use design system typography** (`text-h1`, `text-h2`, `text-h3`, `text-body`, `text-bodySmall`, `text-meta`) for consistent sizing and weight.
4. **If a needed component or token doesn't exist**, propose an addition or improvement to the design system rather than hardcoding a one-off solution.

Key files:
- `design-system/tokens/tailwind.preset.js` — Tailwind preset with all tokens
- `design-system/components/` — Shared React components
- Components are imported via `@summit/design-system` (workspace alias)

### Route Map (`src/App.jsx`)

**Public:**
- `/login` — Login page
- `/tech-neck` — Lite challenge landing page (signup form)
- `/privacy`, `/terms`, `/sms-consent` — Legal pages

**Auth Flow:**
- `/auth/callback` — OAuth/magic link callback
- `/profile-setup` — First-time profile setup
- `/verify-phone` — Phone OTP verification
- `/start` — Onboarding start
- `/vision` — Health vision builder

**Protected (require auth):**
- `/dashboard` — Main dashboard
- `/habits`, `/add-habit`, `/schedule-habits` — Habit management
- `/reflection` — Weekly reflection
- `/coaching` — Coaching page
- `/guides` — Resource library
- `/challenges`, `/challenges/:slug`, `/challenges/:slug/add-habit` — Challenge system
- `/tech-neck/status`, `/tech-neck/success` — Lite challenge status

**Subscription:**
- `/pricing` — Pricing page (subscription gate)
- `/subscription/success` — Post-checkout confirmation

**Admin:**
- `/admin` — User management dashboard
- `/admin/users/:userId` — User detail view

### Home.jsx Redirect Decision Tree

When a user hits `/`, `Home.jsx` determines where to send them:

```
1. Account soft-deleted?        → /welcome-back
2. Profile not completed?       → /profile-setup
3. Phone not verified + SMS on? → /verify-phone
4. challenge_type === 'lite'?   → /tech-neck/status
5. Onboarding not completed?    → /start
6. No active subscription?      → /pricing
7. Has subscription             → /dashboard
```

### Service Layer Pattern

All services in `src/services/` follow a consistent pattern:
```javascript
export const doSomething = async (params) => {
  try {
    const { data, error } = await supabase.from('table').select('*')
    if (error) throw error
    return { success: true, data }
  } catch (error) {
    return { success: false, error: error.message }
  }
}
```

**Key services:**
| Service | Purpose |
|---------|---------|
| `authService.js` | Auth, profile CRUD, soft delete |
| `habitService.js` | Habit CRUD + archive/unarchive (weekly_habits table) |
| `trackingService.js` | Tracking config + daily entries |
| `subscriptionService.js` | Stripe checkout, portal, subscription checks |
| `challengeService.js` | Challenge enrollment, week advancement, auto-completion, celebration |
| `reflectionService.js` | Weekly reflections |
| `adminService.js` | Admin operations (900+ lines) |
| `journeyService.js` | Health vision/journey (onboarding) |
| `resourceService.js` | User resource library |

### Auth Configuration

**`src/lib/supabase.js`** uses `flowType: 'pkce'`. This means:
- Server-generated magic links (`generateLink()`) **do not work** — the client has no `code_verifier` to exchange the auth code
- All auth flows must be client-initiated (sign in with password, OAuth, or client-side magic link)
- The lite challenge uses auto-confirm + `signInWithPassword` to work around this

---

## 3. Edge Functions Reference

### Shared Utilities (`supabase/functions/_shared/`)

**`sms.ts`** — outbound messaging: channel routing + Twilio SMS with exponential backoff retry (1s, 2s, 4s on 429)
- `sendSMS(payload, logOptions?)` — returns `{ success, sid?, error?, channel? }`. Despite the name it routes by channel: users on `profiles.messaging_channel = 'app'` get the message saved to Coach plus an APNs push, and are never texted as a backup (see §5 "App Messaging Channel"). The account comes from `extra.user_id`, never a phone lookup. `payload.channel: 'sms'` forces SMS (phone verification, HELP/START replies, crisis texts).
- `automated: true` — set on every scheduled send. Re-checks `canMessage()` right before sending. `CAN_MESSAGE_FILTER` is the same rule for queries.
- Supports `accountSid`, `authToken`, `from` overrides for multi-account Twilio
- Optional logging to `sms_messages` or `sms_reminders` table

**`user_context.ts`** — Shared user context loader for AI calls
- `loadUserContext(supabase, userId, timezone?)` — parallel-loads profile, vision, habits + completion rates, challenge, reflections, SMS history
- `formatContextForPrompt(ctx)` — formats as a prompt-ready string for injection into AI system prompts
- Used by `habit-sms-response` and `sms-reflection-response` to give AI full user background

**`resend.ts`** — Resend email with retry
- `sendEmail({ to, subject, html })` — single email
- `sendEmailBatch(emails)` — batch up to 100
- `sendEmailsInBatches(emails)` — handles large lists with delays

**`scheduleParse.ts`** — deterministic natural-language schedule parsing for SMS habit management
- `parseDays(input)` → sorted `day_of_week[]` (0=Sun…6=Sat) or null; handles "weekdays", "weekends", "every day", "mon/wed/fri"
- `parseTime(input)` → `"HH:MM:SS"` or null; handles "9am", "9:30pm", "noon", "17:00"
- `formatDays` / `formatTime` — for confirmation copy. Used by `sms-manage-habits` and `habit-sms-response`'s deterministic list

**`apns.ts`** — `sendApnsAlert(targets, payload)`: APNs push signed with the team `.p8` key; per-token bundle id (topic) and production/sandbox host. Reports dead tokens so callers can prune them.

**`isAdminHoldActive(profile)`** (exported from `sms.ts`) — true when a coach has taken over (`admin_sms_hold_until` in the future). Every proactive/automated sender checks it; see §5 "Admin SMS Hold".

### Function Reference

| Function | Trigger | `--no-verify-jwt` | Description |
|----------|---------|-------------------|-------------|
| `twilio-webhook` | Twilio inbound SMS | **YES** | Entry point for all inbound SMS; routes by keyword |
| `habit-sms-response` | Internal (from twilio-webhook) | **YES** | 3-step AI pipeline: pending clarification → followup context → smart parse |
| `sms-backup-plan` | Internal (from twilio-webhook) | **YES** | BACKUP keyword state machine for plan adjustment |
| `sms-reflection-response` | Internal (from twilio-webhook) | **YES** | Multi-turn Sunday reflection conversation (3 exchanges → parse → save) |
| `habit-sms-followup` | Cron (every 15 min) | **YES** | Sends habit tracking followup SMS (1 habit at a time). Branches on `profile.sms_conversational` — true → AI-generated Summit Coach voice, false → existing templated copy. **Asks only about habits with `tracking_enabled = true` that have no entry for today** — checking a habit off (or logging any count) in the web/app skips its follow-up. New habits get check-ins ON by default (`saveHabits` → `ensureCheckInsOnByDefault`, 2026-11-28); "pause" = check-ins off, reminders still fire. |
| `send-sms-reminders` | Cron | NO (live 2026-11-28; cron sends the service-role JWT) | Morning habit reminder SMS with vision-aligned messaging. Branches on `profile.sms_conversational` — true → terse conversational prompt, false → existing "Hi {name}!" prompt |
| `send-admin-sms` | Frontend POST | **YES** | Admin bulk SMS tool; sets 24h AI hold on recipients |
| `send-admin-email` | Frontend POST | **YES** | Admin email tool with `{{name}}` template support |
| `send-welcome-email` | DB trigger (pg_net) | **YES** | Day-1 founder letter; skips lite users |
| `notify-new-signup` | DB trigger (pg_net) | **YES** | Admin notification email on new signup |
| `send-onboarding-emails` | Cron | NO (live 2026-11-28; cron sends the service-role JWT) | Multi-day drip email campaign |
| `send-trial-drip-emails` | Cron | **YES** | Trial period education emails |
| `send-trial-expiry-sms` | Cron (daily 2PM UTC) | NO (live 2026-11-28; cron sends the service-role JWT) | Farewell SMS with SUMMIT50 promo code when the trial expires (fires off `trial_ends_at`, currently 14 days) |
| `send-habit-setup-emails` | Cron | **YES** | Habit setup confirmation emails |
| `send-habit-tracking-emails` | Cron | **YES** | Daily habit tracking reminder emails |
| `send-reflection-reminders` | Cron (Sunday 6PM UTC) | **YES** | AI-generated week synopsis opener → creates reflection session. Skips users who signed up Fri/Sat/Sun (too new for reflection). |
| `send-weekly-digest` | Cron | **YES** | Single-user weekly summary email |
| `send-all-weekly-digests` | Cron | **YES** | Batch runner for weekly digests |
| `generate-weekly-digest` | Internal | **YES** | Compute weekly digest data |
| `generate-all-weekly-digests` | Cron | **YES** | Batch digest generator |
| `send-confidence-check` | Cron (Monday 3:30PM UTC, `call_edge_function`) | NO (2026-12-02; requires a service-role JWT, `isServiceRoleJwt`) | **Biweekly** habit summary + confidence question (1-5). Cron runs weekly but each user is gated to once every ~2 weeks via a 13-day lookback on prior `confidence_check` sends. Skips users < 7 days old and **excludes Motivation Mode users** (`motivation_mode = false`). |
| `send-challenge-completion-sms` | Cron (Monday 2PM UTC, `call_edge_function`) | NO (2026-12-02; requires a service-role JWT, `isServiceRoleJwt`) | AI congratulations SMS + archive prompt when challenge completed |
| `send-weekly-synthesis-sms` | Cron | NO (live 2026-11-28; cron sends the service-role JWT) | SMS weekly summary |
| `daily-health-report` | Cron | **YES** | Daily summary report |
| `delivery-completeness-check` | Cron/manual | **YES** | Audit SMS/email delivery |
| `send-phone-verification` | Frontend POST | NO | Sends OTP for phone verification |
| `verify-phone-code` | Frontend POST | NO | Verifies OTP, sends opt-in confirmation |
| `create-lite-enrollment` | Frontend POST | **YES** | Lite challenge signup (creates user + profile + enrollment) |
| `capture-freebie-lead` | Frontend POST | **YES** | Freebie email capture — stores lead + emails the download link. Multi-freebie via `FREEBIES` config: `summit-weekly-reflection` (skill .zip, /freebies) and `lifestyle-changes-guide` (PDF guide, /lifestyle-changes). The trial link in that email points at `summithealth.app/use-cases/warning-signs` (renamed from `/use-cases/lifestyle-changes`). **Edited 2026-08-19, not yet redeployed.** |
| `send-freebie-drip-emails` | Cron (daily 4PM UTC) | **YES** | Nurture drip for freebie leads (days 2,4,7,10,13,17): why lifestyle change works → how → Summit system → founder video → 14-day trial CTA → last note. Dedups via `freebie_lead_emails`; skips leads who already signed up. Respects `freebie_leads.wants_tips`. `TRIAL_URL` now points at `/use-cases/warning-signs`. **Edited 2026-08-19, not yet redeployed.** |
| `freebie-unsubscribe` | Email link (GET) | **YES** | One-click unsubscribe from the freebie drip; sets `wants_tips=false`. Public — auth via link possession. |
| `send-lite-challenge-sms` | Cron (every 15 min) | **YES** | 5x/day SMS for lite challenge |
| `send-lite-challenge-email` | Cron (daily) | **YES** | Daily email + end-of-challenge summary |
| `stripe-webhook` | Stripe webhook | **YES** | Handles checkout, subscription updates/deletes |
| `create-checkout-session` | Frontend POST | NO | Creates Stripe Checkout (subscription or payment) |
| `create-portal-session` | Frontend POST | NO | Creates Stripe Customer Portal |
| `ai-chat` | Frontend POST | NO | Proxy to OpenAI chat completions |
| `habit-ai-suggest` | Frontend POST | NO | AI habit suggestions based on vision |
| `send-invite-email` | Frontend POST | NO | Invitation emails |
| `sms-add-habit` | Internal (from twilio-webhook) | **YES** | SMS habit creation state machine (ADD keyword) |
| `sms-manage-habits` | Internal (from habit-sms-response) | **YES** | Natural-language habit management (archive/pause/resume/edit-schedule/add), confirm-first. LLM only EXTRACTS intent; code resolves names, confirms, and executes gated writes. State in `sms_manage_habit_sessions`. See §5 "Habit Management". |
| `cal-webhook` | External webhook | NO | Calendar integration |
| `send-march-update` | Manual POST | **YES** | One-time March 2026 product update email to all users |
| `generate-weekly-tracker` | Manual POST (cron-ready) | **YES** | Generates a printable one-page weekly habit tracker PDF and emails it as an attachment via Resend. Uses pdf-lib + embedded Inter TTFs (fetched from jsdelivr, module-cached). Accepts `{userId}` or `{email}` and optional `{weekStart}`. |
| `export-coaching-brief` | Frontend POST (admin) | **YES** | Generates a session-ready coaching brief (Markdown) for a user. Gathers profile, vision, reflections, active habits, and merged SMS conversation; uses gpt-4o-mini to synthesize the brief + appends the full SMS transcript. Verifies admin JWT internally (returns sensitive data). Accepts `{userId}`, returns `{markdown, filename}`. Surfaced via the Summarize icon on the admin user detail page. |
| `generate-motivation-batch` | Cron (weekly) + admin POST | **YES** | Builds a week of Motivation Mode content (video/article/quote) per `motivation_mode` user. Two-pass: plan an arc from the steering prompt → resolve real candidates (YouTube + Tavily) → LLM picks + frames the actual piece → link-verify. Inserts `pending_review`. Admin body `{userId, regenerate}`. See §7.6. |
| `send-daily-motivation` | Cron (every 30 min) | NO (live 2026-11-28; cron sends the service-role JWT) | Sends the next approved Motivation Mode item at ~9:30am user-local (once/day guard) + the weekly readiness ruler on the user's `motivation_checkin_day`. See §7.6. |
| `app-send-message` | User iOS app POST | NO (user JWT) | A message typed in the user app's Coach chat. Authenticates the user, rate-limits (20 / 5 min), then forwards to `twilio-webhook` as `From=<user phone>` with `x-summit-channel: app` + service-role bearer, so it runs the same routing as an SMS. Requires `messaging_channel = 'app'`. See §5 "App Messaging Channel". |
| `app-register-device` | User iOS app POST | NO (user JWT) | Registers/unregisters the user app's APNs token (`user_push_tokens`); `action: 'use_app'` moves the user's messages to the app (their choice) and never touches `sms_opt_in`. Registering a device doesn't change the channel. |
| `sms-motivation-checkin` | Internal (from twilio-webhook) | **YES** | Multi-turn weekly readiness check-in (1–10 ruler → feedback → handoff). At readiness ≥7 twice (or early hand-raise) clears `motivation_mode` and hands off to `sms-add-habit`. See §7.6. |

### SMS Flow

```
Inbound SMS (Twilio)
  └→ twilio-webhook
       ├→ CRISIS keywords → 988 Lifeline resources
       ├→ STOP/UNSUBSCRIBE → Update sms_opt_in = false
       ├→ HELP → Info reply
       ├→ START/SUBSCRIBE/YES (not opted in AND no active session) → Opt-in confirmation
       │     ↳ a bare YES DEFERS past opt-in when the user has an active conversation
       │       session, so it can confirm a manage/backup/add/reflection action
       ├→ ARCHIVE → Archives completed challenge habits (inline handler)
       ├→ BACKUP → sms-backup-plan (state machine)
       ├→ ADD / NEW HABIT → sms-add-habit (state machine)
       ├→ Active reflection session → sms-reflection-response (AI conversation)
       └→ Everything else → habit-sms-response
            ├→ Step 0: Safety net for backup/reflection/add-habit sessions
            ├→ Step 0c: Active sms_manage_habit_sessions → sms-manage-habits (handles YES/NO)
            ├→ Step 1: Check sms_pending_clarification (10 min expiry)
            ├→ Step 1.5: Habit-management intent → sms-manage-habits (confirm-first)
            ├→ Step 1.6: "List my habits" → deterministic roster from DB (NOT the LLM)
            ├→ Step 2: Check sms_followup_log for context (Y/N reply)
            └→ Step 3: OpenAI smart-parse (suppressed during admin hold)
                  ├→ If understood as habit log → process entries
                  ├→ If habits matched but no values → coaching fallback
                  └→ If not understood → coaching fallback (with smart routing, escalation, FAQ)
```

---

## 4. Database Schema

### Core Tables

**`profiles`** — User profile (1:1 with auth.users)
- Identity: `id`, `first_name`, `last_name`, `email`, `phone`, `timezone`
- State: `profile_completed`, `onboarding_completed`, `has_seen_welcome`, `phone_verified`
- SMS: `sms_opt_in`, `tracking_followup_time` (default 17:00), `admin_sms_hold_until`, `sms_conversational` (default false; opt-in to Summit Coach voice prompts)
- Stripe: `stripe_customer_id`, `stripe_subscription_id`, `subscription_status`, `subscription_tier`, `trial_ends_at`, `subscription_current_period_end`
- Challenge: `challenge_type` ('lite' or NULL)
- Acquisition: `acquisition_source` (marketing landing segment the user came in from — e.g. 'burnout', 'postpartum', 'lifestyle-changes'; NULL for organic). Captured from the `?source=` tag on inbound links from the marketing site via `src/lib/acquisition.js` (localStorage, survives the OAuth redirect) and written in `ProfileSetup.jsx` at profile creation. Used to tailor onboarding. Migration `20260531`. **Note:** existing rows still carry `'lifestyle-changes'`; that page is now `/use-cases/warning-signs`, but the stored value is deliberately unchanged so historical attribution stays comparable.
- Soft delete: `deleted_at`

**`health_journeys`** — Onboarding vision data
- `user_id`, `form_data` (JSONB: visionStatement, whyMatters, etc.)

**`weekly_habits`** — Persistent habit schedule
- `user_id`, `habit_name`, `day_of_week` (0-6), `reminder_time`, `timezone`, `time_of_day`
- `challenge_slug` (NULL for personal, slug for challenge habits)
- `archived_at` (NULL = active, timestamp = archived/shelved)
- UNIQUE(user_id, habit_name, day_of_week)

**`habit_tracking_config`** — Per-habit tracking settings
- `user_id`, `habit_name`, `tracking_type` ('boolean'|'metric'), `metric_unit`, `metric_target`
- `challenge_slug`, `tracking_enabled`
- UNIQUE(user_id, habit_name)

**`habit_tracking_entries`** — Daily tracking data
- `user_id`, `habit_name`, `entry_date`, `completed` (boolean), `metric_value` (numeric)
- `entry_source` ('app'|'sms')
- UNIQUE(user_id, habit_name, entry_date)

**`weekly_reflections`** — Weekly journal
- `user_id`, `week_number`, `went_well`, `friction`, `adjustment`, `app_feedback`, `source` ('web'|'sms')
- UNIQUE(user_id, week_number)

### Marketing Tables

**`freebie_leads`** — Email leads from the public `/freebies` giveaway page (the shareable AI skill)
- `email`, `freebie_slug` (default 'summit-weekly-reflection'), `wants_tips`, `source`, `email_sent`
- UNIQUE(email, freebie_slug). Written by the `capture-freebie-lead` edge function; service-role-only RLS (no public/browser access). Migration `20260530`.

### SMS Tables

**`sms_messages`** — Complete 2-way SMS log
- `direction` ('inbound'|'outbound'), `user_id`, `phone`, `body`
- `sent_by_type` ('admin'|'system'|'coach'|'synthesis'|'trial_reminder'|'trial_drip'|'challenge_completion')
- `twilio_sid`, `twilio_status`

**`sms_followup_log`** — Followup tracking (dedup)
- `user_id`, `habit_name`, `sent_at`, `message_sent`

**`sms_pending_clarification`** — Conversation state (10 min expiry)
- `user_id`, `pending_type`, `context` (JSONB), `expires_at`

**`sms_backup_sessions`** — BACKUP flow state (30 min expiry)
- `user_id`, `step`, `context` (JSONB), `expires_at`

**`sms_add_habit_sessions`** — ADD habit flow state (30 min expiry)
- `user_id`, `step` (describe_habit|smart_refine), `context` (JSONB: proposed_habit_name, proposed_tracking_type, proposed_days, refinement_count, etc.), `expires_at`

**`sms_manage_habit_sessions`** — Habit-management confirm-first state (15 min expiry). Migration `20260818`.
- `user_id`, `step` (`awaiting_confirm`), `context` (JSONB: `plan` = resolved `[{op, habit_name, days?, time?, tracking_type?}]`), `expires_at`. See §5 "Habit Management".

**`sms_reflection_sessions`** — Sunday reflection conversation state (2 hr expiry)
- `user_id`, `week_number`, `step`, `context` (JSONB: opener, messages[], exchange_count, tracking_data, habit_names), `expires_at`

**`backup_plan_log`** — Audit trail for plan adjustments
- `user_id`, `habit_name`, `change_type`, `original_value`, `new_value`, `ai_reasoning`

### Challenge Tables

**`challenge_enrollments`** — Full 4-week challenges
- `user_id`, `challenge_slug`, `status` (active|completed|abandoned), `current_week` (1-4)
- `survey_scores` (JSONB: focus area ratings, `focusAreaOrder`, `week1StartDate`, `final_reflection`)
- `completion_sms_sent_at` (dedup guard for congratulations SMS)
- `celebration_seen_at` (one-time in-app celebration modal guard)

**`challenge_habit_log`** — Habits added per challenge week
- `enrollment_id`, `week_number`, `focus_area_slug`, `habit_name`

**`lite_challenge_enrollments`** — Lite 5-day challenges
- `user_id`, `challenge_slug`, `status` (pending|paid|active|completed)
- `delivery_track` ('sms'|'email_only'), `cohort_start_date`
- `stripe_payment_intent_id`, `paid_at`

**`lite_challenge_sms_log`** — Dedup for lite challenge delivery
- `enrollment_id`, `challenge_day` (1-5), `message_slot` ('8am'|'10am'|'12pm'|'3pm'|'5pm'|'daily_email'|'summary_email')
- UNIQUE(enrollment_id, challenge_day, message_slot)

### Other Tables

**`user_resources`** — Content library (admin-assigned or digest-generated)
**`coaching_sessions`** — 1:1 coaching session log per billing period
**`email_reminders`** — Email delivery log
**`sms_reminders`** — Legacy SMS reminder log
**`pilot_invites`** — Early access tracking
**`pilot_feedback`** — Pilot feedback collection
**`phone_verifications`** — OTP codes with 10-min expiry

### RLS Pattern

All tables have Row-Level Security enabled:
- **Service role**: Full access (edge functions use service role key)
- **Users**: Can read/write their own rows (`auth.uid() = user_id`)
- **Admin**: SELECT via `auth.jwt()->>'email' = 'eric.alan.boggs@gmail.com'`

### DB Triggers

- `trigger_welcome_email_on_profile_complete` → calls `send-welcome-email` via pg_net
- `trigger_notify_new_signup_on_profile_complete` → calls `notify-new-signup` via pg_net

---

## 5. SMS System Deep Dive

### Two Twilio Accounts

| | Main (Summit) | Lite (Tech Neck) |
|---|---|---|
| Env vars | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` | `TWILIO_ACCOUNT_SID_LITE`, `TWILIO_AUTH_TOKEN_LITE`, `TWILIO_PHONE_NUMBER_LITE` |
| Used for | All Summit habit tracking, reminders, admin SMS | Lite challenge enrollment verification, opt-in confirmation, challenge texts |

The shared `_shared/sms.ts` accepts optional `accountSid`, `authToken`, `from` overrides to route through either account.

### Habit Followup System

`habit-sms-followup` runs every 15 minutes via cron. Rules shared with `habit-sms-response` live in `_shared/followup.ts`.

**When:** `tracking_followup_time`, or today's last habit with check-ins on if that's later (a habit can't push it past 11pm). Never early; it can go out for 30 minutes, which allows one retry.

**App users** (`messaging_channel = 'app'`): one push a day listing open habits, `type: 'checkoff'`, which opens Today. Nothing is added to Coach, and `habit-sms-response` doesn't ask about the next habit. "Not today" isn't open; a count below its target is. Logged in `sms_followup_log` before sending; the rows are removed if the push fails, so it retries without sending twice. With no registered phone, nothing is sent. App users are never texted.

**Text users:**
1. Get today's habits with tracking enabled, and skip any already logged
2. **If any habit has a pending followup (sent but unanswered) → skip entire user**
3. Send followup for the **first** unasked habit only
4. On reply, `habit-sms-response` logs the entry and asks about the next habit

### Admin SMS Hold

When admin sends SMS via `send-admin-sms`:
- Sets `admin_sms_hold_until = NOW() + 24h` on recipient profiles
- **ALL automated/proactive SMS is paused during the hold** (updated 2026-08-18). Every scheduled
  sender checks the shared `isAdminHoldActive(profile)` helper in `_shared/sms.ts` and skips held
  users: `send-sms-reminders` (daily reminder), `habit-sms-followup` (followup — previously exempt,
  now paused too), `send-onboarding-emails`, `send-welcome-tour-sms`, `send-motivation-welcome`,
  `send-trial-expiry-sms`, `send-weekly-synthesis-sms`, `send-reflection-reminders`,
  `send-confidence-check`, `send-daily-motivation`, `send-challenge-completion-sms`.
- **Held skips must not consume the send** — skip with a plain `continue` BEFORE any "already sent"
  marking so the message still goes out after the hold clears (`send-challenge-completion-sms`
  defers without writing `completion_sms_sent_at`).
- On an inbound reply, `habit-sms-response` **Step 3 (AI coaching/smart-parse) is suppressed**, but
  **Steps 1-2 still work** — users can always reply to tracking prompts (Y/N, metric values).
- **Emails are NOT affected** — the hold is SMS-specific.
- Correctly exempt (always send): the coach's own `send-admin-sms`, phone verification/OTP, and
  `twilio-webhook`'s STOP/HELP/opt-in/crisis (user-initiated safety/compliance).
- "Resume AI" button in admin clears the hold early.

### Duplicate Phone Handling

When multiple profiles share the same phone number (e.g., Summit user + lite challenge user):
- `twilio-webhook` and `habit-sms-response` fetch ALL matching profiles
- Prefer the **non-lite** user (`challenge_type !== 'lite'`)
- Falls back to first result if all are lite

### SMS Habit Creation (ADD Keyword)

`sms-add-habit` is a state machine triggered by texting ADD or NEW HABIT:

```
ADD keyword → check habit cap (5 max)
  ↓ (if under cap)
Step 1: describe_habit
  Summit: "What habit do you want to build? Describe it in a sentence."
  User: "I want to start meditating"
  ↓
Step 2: smart_refine
  AI extracts: habit name, tracking type, frequency, target
  AI pressure-tests unrealistic plans (e.g., "7x/week is ambitious — try 4x?")
  Summit: "'10-minute morning meditation' 4x/week (Mon/Tue/Thu/Sat)? (Y/N or tell me what to change)"
  ↓ Y → write to DB    N → one re-refinement, then accept
  ↓
Write: Insert habit_tracking_config + weekly_habits rows
  Summit: "Done! Reminders set for Mon/Tue/Thu/Sat. Adjust in the app anytime."
```

Key details:
- Uses `sms_add_habit_sessions` table (30 min expiry)
- AI applies SMART goal principles (Specific, Measurable, Achievable, Relevant, Time-bound)
- Default reminder time: user's most common existing habit time, or 08:00
- Days assigned by AI based on frequency (evenly spread) — user adjusts in app
- Max 1 re-refinement round to keep exchanges under 4
- CANCEL/QUIT/EXIT exits at any step
- Duplicate habit names detected and flagged
- 5 personal habit cap enforced (challenge habits excluded)

### Habit Management, natural language (`sms-manage-habits`)

Lets a user **archive / pause / resume / edit-schedule / add** habits by texting plain English
("archive the walk", "pause meditation", "move snack to weekdays at 9am", "add stretching every
day at 7pm"). Added 2026-08-19; dogfooded working.

**Trust boundary (the whole design):** the LLM ONLY extracts intent into structured ops. Deterministic
code resolves habit names against the DB, normalizes the schedule (`scheduleParse.ts`), stores a
concrete plan, asks the user to confirm, and only on an explicit **YES** executes gated writes —
reporting only what actually wrote. This is deliberately **not** an agentic loop; it's what replaced
the old bug where the coaching LLM *claimed* "Archived your habits!" with no DB write.

```
"archive the walk and add stretching weekdays 9am"
  → habit-sms-response STEP 1.5 (isManageHabitsIntent) → sms-manage-habits
      → LLM extracts ops → resolve names vs active weekly_habits → normalize days/time
      → store sms_manage_habit_sessions (awaiting_confirm, 15-min expiry)
      → "Just to confirm, I'll archive 'X'; add 'Y' (weekdays at 9am). Reply YES to do it, or NO."
"YES"
  → STEP 0c (active manage session) → sms-manage-habits → executePlan (gated) → "Done: …"
```

Op → write:
- **archive** → `weekly_habits.archived_at = now()`
- **pause / resume** → `habit_tracking_config.tracking_enabled = false / true` (see §5 Admin hold note on what tracking_enabled gates — followups yes, the daily reminder no)
- **edit** → reconcile `weekly_habits` day rows + update `reminder_time`/`time_of_day` (preserves `challenge_slug`/`timezone`)
- **add** → insert honoring requested days AND time (unlike the ADD keyword flow, which ignores time); respects the 5-habit cap

Routing & gotchas:
- Detector `isManageHabitsIntent` is conservative but routes **strong verbs (archive/pause/resume/delete/reschedule) on their own** — a determiner ("the/my") is not required. Over-routing is harmless (function replies with the habit list); a miss breaks the flow.
- **"List my habits" is deterministic** (`buildHabitList`, STEP 1.6) — built from `weekly_habits`, NOT the coaching LLM, which sometimes omitted habits (e.g. challenge ones).
- A bare **YES** confirming an action defers past the opt-in handler in `twilio-webhook` when the user has an active session (else it was hijacked into the subscribe flow when `sms_opt_in=false`).
- v1 confirmation copy is **English-only** (the extractor still understands es/pt input); i18n is a known follow-up.
- Files: `sms-manage-habits/index.ts`, `_shared/scheduleParse.ts`, migration `20260818_create_manage_habit_sessions.sql`, wiring in `habit-sms-response`, opt-in defer in `twilio-webhook`.

### App Messaging Channel (added 2026-11-28)

Users of the native **user** iOS app (in design; coach app is separate) receive Summit's messages
in-app instead of by SMS — free push instead of paid Twilio, and works for users abroad.

- **Switch:** `profiles.messaging_channel` (`'sms'` default | `'app'`). The iOS app asks; only
  choosing the app (at sign-in, or later in Coach) calls `app-register-device` with `use_app`.
  Registering a phone never switches anyone. There's no switch back in the app. To move someone
  back, they must agree to texts first (`sms_opt_in`), then set `messaging_channel = 'sms'`. Early
  builds set `sms_opt_in = true` automatically, so don't treat it as proof for those users.
- **Consent:** `sms_opt_in` is consent for TEXTS only. Automated messages go to anyone on the app,
  or anyone with `sms_opt_in = true` (`canMessage` / `CAN_MESSAGE_FILTER`). Exception:
  `send-trial-expiry-sms` also requires `messaging_channel = 'sms'` (2026-12-02), so app users
  never get its offer or link.
- **Scheduled-job keys (2026-12-02):** the copies of the service-role key in `app_config` and
  Vault are NOT byte-for-byte `SUPABASE_SERVICE_ROLE_KEY` (the Vault copy also has stray
  whitespace), so `isInternalCall` refuses cron calls. Cron-only functions use
  `isServiceRoleJwt` with verify_jwt ON instead, and jobs call `call_edge_function()`.
- **Outbound:** every sender already calls `sendSMS()`; it looks up the recipient's channel by
  `user_id`. For `'app'` it saves the row with `channel = 'app'`, then pushes to each
  `user_push_tokens` device — **that
  logged row IS the in-app message** (app reads `sms_messages` + `sms_reminders` like the admin feed).
  **Never texted as a backup (2026-12-01):** no device or a failed push still counts as delivered,
  because the message is in Coach. If it can't be saved, nothing is pushed and `success` is false.
  If the recipient can't be looked up (after 3 tries), nothing is sent. Saving is now required, so
  **a new `sent_by_type` needs adding to `sms_messages_sent_by_type_check` first.** With no
  `user_id` it's a text (a reply to a number we couldn't match). Dead tokens (410 /
  BadDeviceToken) are deleted.
- **Always SMS:** `payload.channel: 'sms'` (phone verification OTP + opt-in confirmation, replies to
  HELP/START texts, replies to crisis texts) and any
  send overriding the Twilio account (lite challenge).
- **Inbound:** `app-send-message` → `twilio-webhook` (signature check skipped only for
  `x-summit-channel: app` + service-role bearer) → identical routing to SMS (crisis, keywords,
  reflection, ADD, BACKUP, motivation, habit-sms-response). Inbound row logged with `channel = 'app'`;
  coach app is notified as usual.
- **Visibility:** users can read their own `sms_messages` rows **except** `twilio_status = 'internal'`
  (e.g. `[COACH FLAG]` escalation notes) — RLS in `20261128_app_messaging_channel.sql`.
- **Deploy gotcha:** each function bundles its own copy of `_shared/sms.ts`, so a sender only routes
  to the app after it's **redeployed**. Apply the migration before redeploying senders. All 22 senders were redeployed 2026-11-28 with app routing + reply buttons;
  each kept its live `verify_jwt` setting (check `supabase functions list -o json` before redeploying —
  that, not this doc, is the source of truth).
- **Reply buttons (added 2026-11-29):** `sendSMS({ ..., quickReplies })` with a set from
  `_shared/quick_replies.ts` (`trackYesNoReplies`, `confidenceReplies`, `confirmReplies`,
  `readinessReplies`). For app delivery it's stored in `sms_messages.quick_replies` and sent in the
  push as `quick_replies` + `aps.category = SUMMIT_<KIND>` (the app registers those categories for
  lock-screen buttons). A tap sends the button's `value` ("Y", "3", "YES") as a normal inbound
  message, so reply handlers don't change. **A value must be text the existing handler already
  parses.** Ignored for SMS. Wired in: habit-sms-followup (yes/no habits), send-confidence-check,
  sms-manage-habits (confirm), sms-motivation-checkin (readiness ruler).
- **SMS compliance text never reaches the app (2026-11-28):** `stripSmsCompliance()` in
  `_shared/sms.ts` removes "Reply STOP to opt out." / "Reply HELP…" / "Msg & data rates may apply." /
  "Msg frequency varies." (en/es/pt-BR) from in-app deliveries, from both the push and the logged row.
  Texts keep the footer. So senders keep appending the footer
  unconditionally; don't branch on channel in each sender. In twilio-webhook, STOP/UNSUBSCRIBE/HELP/
  START/SUBSCRIBE/YES-opt-in are handled **only for real SMS**. From the app they go to the coach as
  ordinary words and never touch `sms_opt_in`. App users control notifications in iOS Settings.
- **Known v1 gap:** non-compliance copy is still SMS-flavoured ("Reply Y or N", "Text ADD").

### AI Coaching System

The coaching fallback in `habit-sms-response` → `generateCoachingResponse()` handles all non-tracking messages. It has several layers:

**User Context Bundle** (`_shared/user_context.ts`):
- Loaded via `loadUserContext()` — 11 parallel DB queries
- Includes: profile, health vision, all habits (with streaks, completion rates, last 4 weeks history, metric averages), active challenge, last 3 reflections, last 10 SMS messages, guides/resources, subscription tier, coaching sessions remaining
- Formatted via `formatContextForPrompt()` and injected into AI system prompts
- Used by `habit-sms-response` and `sms-reflection-response`

**Smart Routing** — AI detects intent and routes to existing features:
| User Intent | AI Suggests |
|------------|-------------|
| Add a new habit | "Text ADD" |
| Overwhelmed / reduce a habit | "Text BACKUP" |
| Clean up old challenge habits | "Text ARCHIVE" |
| Change schedule / times | go.summithealth.app/habits |
| Start a challenge | go.summithealth.app/challenges |
| Cancel / quit a habit | BACKUP first, then app for full removal |
| Needs more support | Coaching escalation (tier-aware) |

**Coaching Escalation** — tier-aware upsell:
- Helps directly first: 1-2 tips + relevant guide link from user's library
- After 3+ exchanges on same struggle OR user signals frustration → suggest coaching
- If user has sessions remaining (Plus/Premium): "Book at go.summithealth.app/coaching"
- If no sessions available (Core or used up): "Upgrade to Plus for 1-on-1 time — go.summithealth.app/pricing"
- Suggests coaching at most once per topic

**FAQ Block** — answers "how do I...?" questions about Summit features (ADD, BACKUP, ARCHIVE, challenges, reflections, guides, coaching, follow-up time, cancel/pause)

**Character limit**: 480 chars (3 SMS segments). Completeness over brevity.

### Conversational SMS Tone (Phase 1, opt-in)

A per-user flag (`profiles.sms_conversational`, boolean, default false) opts users into AI-generated prompts in the [Summit Coach voice](./SUMMIT_COACH_VOICE.md) instead of the existing templated copy. When true:
- `send-sms-reminders` produces terse direct messages ("Morning. Today's climb — walk after lunch?") instead of "Hi {name}! 🚶 Time for walk at 1pm. You've got this!"
- `habit-sms-followup` produces warm question prompts ("Walk happen today? Y or N") instead of "Hi {name}! Did you complete '{habit}' today? Reply Y or N"

Both functions fall back to the templated copy if the OpenAI call fails or exceeds the char budget. Cadence, cron schedule, and response handling are identical for both branches — only the prompt copy differs in Phase 1.

**Toggle**: Admin user detail page (`/admin/users/:id`) → User Snapshot card → "Conversational SMS" switch. Or `UPDATE profiles SET sms_conversational = true WHERE email = '…';`.

**Phases 2–5 (per-habit timing, threaded followups, `habit_kind` for daily-total vs avoidance habits, mid-week trend nudges) are planned but not built.** See `memory/conversational_sms.md` for the roadmap and design decisions.

---

## 6. Stripe & Subscriptions

### Subscription Tiers

| Tier | Price ID Env Var | Type |
|------|-----------------|------|
| Core | `STRIPE_PRICE_CORE` | Recurring |
| Plus | `STRIPE_PRICE_PLUS` | Recurring |
| Premium | `STRIPE_PRICE_PREMIUM` | Recurring |
| Lite Tech Neck | `STRIPE_PRICE_LITE_TECH_NECK` (frontend: `VITE_STRIPE_PRICE_LITE_TECH_NECK`) | One-time $1 |

### Checkout Flow

1. Frontend calls `create-checkout-session` with `priceId` and `mode` ('subscription' or 'payment')
2. Function looks up or creates Stripe customer
3. Returns Stripe Checkout URL → frontend redirects
4. After payment: `stripe-webhook` handles `checkout.session.completed`
   - **Subscription**: Updates profile with `subscription_status`, `subscription_tier`, period end
   - **Lite payment**: Updates `lite_challenge_enrollments` to `status: 'paid'`

### Trial
- 14-day free trial on all subscription tiers (set via `subscription_data.trial_period_days` in `create-checkout-session`, overrides any price-level trial config in Stripe Dashboard)
- Frontend signup paths (`ProfileSetup.jsx`, `SummaryPage.jsx`, `AddHabit.jsx`) also write `trial_ends_at = NOW + 14 days` directly on the profile so users get free access before any Stripe checkout
- Onboarding drip (`send-onboarding-emails`) has trial-ending emails at day 13 ("ends tomorrow") and day 14 ("last day") — keep these aligned with the trial length above
- `trial_ends_at` set by `stripe-webhook` when checkout completes (overwrites profile-side value with Stripe's `subscription.trial_end`)
- `send-onboarding-emails` runs days 2–7 (welcome series) plus days 29 and 30 (trial-end nudges)
- `send-trial-expiry-sms` fires daily at 2 PM UTC (8 AM Central) — catches trials that ended in the last 24h, sends farewell SMS with SUMMIT50 promo code
- `send-trial-drip-emails` sends 3 post-expiry re-engagement emails (days 1, 3, 5 after trial end)

### Subscription Gate

`Home.jsx` checks `hasActiveSubscription(profile)` which returns true if:
- `subscription_status` is 'active' or 'trialing'
- `challenge_type === 'lite'` (bypasses gate → routes to `/tech-neck/status`)

---

## 7. Challenges

### Full Challenges (4-week programs)

5 challenges hardcoded in `src/data/challengeConfig.js`:
- `stress-free` — Breathwork → Movement → Digital Boundaries → Recovery
- `healthy-hearts` — Movement → Nutrition → BP Awareness → Cardio
- `sound-sleepers` — Hygiene → Wind-down → Light/Temp → Consistency
- `energy-masters` — Morning Activation → Nutrition Timing → Afternoon Reset → Movement
- `gut-health` — Fiber → Fermented Foods → Hydration → Mindful Eating

Rules:
- One active challenge at a time
- 4 weeks, one focus area per week
- Challenge habits are separate from the personal habit cap (5)
- After weekly reflection, modal prompts for next week's habit

### Challenge Completion Flow

Challenges **auto-complete** when the 4-week period ends (28 days from `week1StartDate`). This is handled in `getActiveEnrollment()` in `challengeService.js` — when it detects the period is over, it sets `status: 'completed'` and returns `null`. No manual button is required.

**Completion sequence:**
1. `getActiveEnrollment()` detects 28+ days elapsed → auto-completes enrollment
2. Dashboard, Habits, or Challenges page loads → checks for unseen completed enrollments
3. **Celebration modal** fires (confetti + habit journey summary + social sharing)
4. User dismisses → `celebration_seen_at` set (one-time only)
5. Completed challenge detail page shows: survey scores, habit log, final reflection, share buttons
6. **Monday cron** (`send-challenge-completion-sms`, 2PM UTC): AI congratulations SMS + ARCHIVE prompt
7. User replies **ARCHIVE** via SMS → `twilio-webhook` archives all challenge habits

**Week 4 reflection prompt:** During week 4, the reflection page shows a modal asking "What did you learn?" and "Which habit will you keep?". This saves optional reflection data to `survey_scores.final_reflection` but is **not required** for completion — the challenge auto-completes regardless.

### Habit Archiving

Habits can be **archived** (shelved) instead of deleted:
- `archived_at` column on `weekly_habits`: NULL = active, timestamp = archived
- Archived habits are excluded from SMS reminders, followups, tracking, and AI context
- Users archive/unarchive from the Habits page (archive button on each card, "View Archive" in overflow menu)
- **ARCHIVE SMS keyword** archives habits from the most recently completed challenge
- Service functions: `archiveHabit(name)`, `unarchiveHabit(name)`, `getArchivedHabits()`
- All edge functions that query `weekly_habits` filter with `.is('archived_at', null)`

### Challenge Config Duplication

The 5 challenges are hardcoded in `src/data/challengeConfig.js` (frontend). The `send-challenge-completion-sms` edge function duplicates the slug/title/focus-area mappings as a Deno const since it can't import the React module. **If challenges are added or renamed, update both locations.**

### Lite Challenge (Tech Neck, 5-day)

- $1 one-time payment via Stripe
- 25 pre-written SMS messages (5/day: 8am, 10am, 12pm, 3pm, 5pm)
- Separate Twilio number
- Cohort-based start date (currently hardcoded: 2026-03-30)
- Users who skip SMS get daily email with all 5 messages
- End-of-challenge summary email with 2-min routine + Summit CTA

---

## 7.5 Weekly Tracker PDF (added 2026-04-26)

Printable one-page weekly habit tracker that gets emailed (PDF attachment) as a paper companion to the digital experience. Designed for users who like to mark a printed sheet and stick it on the fridge.

### Function

`generate-weekly-tracker` — single edge function. Accepts `{userId}` or `{email}` (and optional `{weekStart: YYYY-MM-DD}`). Currently invoked manually; cron-ready (intended Sunday evening per-user) but **not scheduled yet**.

### What it does

1. Loads user profile, vision, active habits (filters `archived_at IS NULL`), tracking config, and active challenge enrollment.
2. Computes the week's Monday→Sunday in the user's timezone.
3. Renders a US Letter (612×792pt) PDF via `pdf-lib`:
   - **Editorial masthead** — `SUMMIT` wordmark + right-aligned letterspaced small-caps `WEEK N OF 4 · CHALLENGE · FOCUS AREA` + date line.
   - **Pull-quote vision** — large Times Roman Bold `"` glyph + `YOUR NORTH STAR` meta + the user's vision statement.
   - **7-day matrix grid** — `THE CLIMB` heading + per-habit rows. Booleans get a moss-bordered circle, metrics get a labeled rectangular well (e.g. `oz`, `__:__`), un-scheduled days get a short gray dash. Habit names wrap to 2 lines if needed; row height is dynamic and the name + cells are vertically centered on the row midpoint.
   - **Two-column reflection** — `WINS THIS WEEK` / `WHAT SURPRISED YOU` with 4 dotted write-in lines each.
   - **Footer** — short code (deterministic hash of user_id + week_start) + `go.summithealth.app` + tagline.
4. Sends via Resend with the PDF as a base64 attachment (the shared `_shared/resend.ts` doesn't support attachments, so this function calls Resend directly).
5. Email template matches the rest of the Summit suite: 600px white card on `#f5f5f5`, Summit logo, H1 + subhead, `Coach Eric / Summit Founder` signoff, "Go to Summit" CTA.

### Fonts

Inter is embedded via `@pdf-lib/fontkit`. TTFs are fetched from `cdn.jsdelivr.net/npm/@expo-google-fonts/inter@0.2.3` (Regular/SemiBold/Bold) and cached at module scope. **Don't switch to `@fontsource/inter` — it ships only WOFF2, which fontkit can't decode without a brotli decoder.** Cold start downloads ~930KB of TTFs once; warm invocations reuse the cache.

### Design source

Source design lives in the Claude Design bundle (`Summit Tracker.html`). The implemented layout is a hybrid of **t01 Classic Grid** (compact 7-day matrix) + **t04 Data Journal** (editorial masthead, pull-quote vision, two-column reflection). Color palette comes from `summit-tracker/project/trackers/styles.css` — note `summit-forest` here is `#022C22` (darker than `#064E3B` used elsewhere in the design system).

### Deliberately not built yet

- **Scan-back** — the short code on the footer is a placeholder for a future "scan/sync your marks" flow. Not implemented.
- **`tracker_deliveries` table** — no dedup or history table yet; the function will happily re-send for the same week if invoked twice.
- **Cron schedule** — function exists but no cron entry. Schedule once we know we want it weekly.
- **Logo PNG** — uses text wordmark (`SUMMIT` in Inter Bold) inside the PDF. The email template fetches `${FRONTEND_URL}/summit-logo.png` via `<img>`, so that's the real logo. Could later embed the logo image into the PDF via `embedPng`.

---

## 7.6 Motivation Mode (added 2026-06-15)

A **pre-action-stage** track for users who aren't ready for habit tracking yet (TTM: pre-/contemplation — often burned out). Instead of habit reminders, they get a steady drip of curated inspiration (short videos, articles, quotes) plus a weekly **readiness ruler** that detects when they're ready to start a habit and hands them off. The check-in is the "conveyor belt" — without it, the feature is just a parking lot of nice quotes that never changes behavior.

### Flag + columns (`profiles`)

`motivation_mode` BOOLEAN is the master switch. When **true**, the user is in Motivation Mode and is **excluded from all action-stage senders** (habit reminders, followups, reflections, digests, confidence check — they each filter `motivation_mode = false`). Related columns:

- `motivation_prompt` (TEXT) — the **coach steering prompt**: the single source of truth for what this user's content is about. Set/edited by an admin in the composer.
- `motivation_cadence` (TEXT) — `'daily'` (7 items/week, 1/day) or `'weekly_x3'` (3 items/week, every other day).
- `motivation_checkin_day` (INTEGER 0–6, Sun..Sat) — the day the weekly readiness ruler is sent.

Migration: `20260615_motivation_mode.sql`.

### Content generation — `generate-motivation-batch`

Builds a week of `pending_review` content per user. **Two-pass, never trusts the LLM for URLs:**

1. **Plan the arc** — gpt-4o-mini plans N items (mix of `video`/`article`/`quote`) forming a coherent arc, pointed **only** at the steering prompt. Genre is "permission" ("do less, on purpose") — hustle/grind content is explicitly banned (it repels burned-out users). Every item ends with one absurdly small, optional micro-action.
2. **Resolve to real candidates** — videos via `youtube.searchShortVideos()` (Reels/Shorts), articles via `tavily.searchArticles()` (`tavilyApi.ts` — real ranked web results). A second LLM pass (`pickAndFrameContent`) picks the candidate that genuinely fits the genre + theme and writes SMS framing **grounded in that actual piece**, or rejects all. Chosen URLs are link-verified; video/article slots that resolve nothing **fall back to their quote**. We never persist a null/broken URL.

**Key design rules (easy to regress):**
- **Steering prompt is the ONLY topic source.** We deliberately do **not** feed the user's profile Vision/why (`loadUserContext`) into the prompts — it caused off-thesis drift. Only first name (greeting) and prior queue history (de-dup + arc continuity) are added.
- **Articles require `TAVILY_API_KEY`.** Without it, `searchArticles` returns `[]` and article slots degrade to quotes — no error.
- `content_type` already allows `'article'` (no migration needed). The admin UI and `send-daily-motivation` handle all three types generically.
- Trigger: weekly `pg_cron` (no body, all users) **or** admin POST `{userId, regenerate}`. `regenerate=true` wipes the existing `pending_review` batch first; otherwise it skips users who already have a pending batch.

### Delivery — `send-daily-motivation`

Runs every 30 min; per-user once-a-day guard based on local date. Sends the next **approved** item at ~9:30am user-local. On the user's `motivation_checkin_day`, also sends the weekly readiness ruler. SMS body = `coach_framing` + the URL (quotes prepend the quote text). Nothing sends until a human approves the `pending_review` rows in the admin composer.

### Readiness handoff — `sms-motivation-checkin`

Multi-turn weekly check-in (routed from `twilio-webhook`): asks a 1–10 readiness ruler → reflects back → at **readiness ≥7 on two consecutive check-ins** (or an early hand-raise) it **clears `motivation_mode`** and hands off to `sms-add-habit` to start their first habit. Session state in `sms_motivation_checkin_sessions` (2-hr expiry); scores logged to `motivation_checkins`.

### Admin composer — `MotivationModePanel.jsx`

On the admin user detail page. Edit the steering prompt, cadence, and check-in day; **Generate batch** / **Regenerate (replace pending)** call `generate-motivation-batch`; **+ Add my own** inserts a manual (`source='manual'`) item. Review queue shows each item with type badge + link; **Approve all pending** flips `pending_review → approved`.

### Tables

- `motivation_content_queue` — the content itself. `content_type` ∈ (`video`,`quote`,`article`); `status` ∈ (`pending_review`,`approved`,`sent`,`skipped`); `source` ∈ (`ai`,`manual`); `week_batch`, `scheduled_date`, `coach_framing`, `url`, `body`.
- `motivation_checkins` — permanent record of weekly readiness scores (1–10).
- `sms_motivation_checkin_sessions` — transient check-in conversation state (2-hr expiry).

### Deploy

All three functions need `--no-verify-jwt` (cron- and webhook-invoked):
```
supabase functions deploy generate-motivation-batch --no-verify-jwt
supabase functions deploy send-daily-motivation --no-verify-jwt
supabase functions deploy sms-motivation-checkin --no-verify-jwt
```

### Deliberately deferred

- **Podcasts** — same link-verification reason articles were originally deferred; not yet wired (would need a podcast search source).
- No automated tests for the generation pipeline yet.

---

## 8. Environment Variables

### Frontend (`VITE_*` — baked into build)

| Variable | Purpose |
|----------|---------|
| `VITE_SUPABASE_URL` | Supabase API endpoint |
| `VITE_SUPABASE_ANON_KEY` | Supabase anonymous key |
| `VITE_STRIPE_PRICE_LITE_TECH_NECK` | Stripe price ID for lite challenge |
| `VITE_POSTHOG_API_KEY` | PostHog analytics key |
| `VITE_POSTHOG_HOST` | PostHog API host |
| `VITE_APP_URL` | App base URL (for SMS links) |
| `VITE_ADMIN_EMAIL` | Admin email for route access |
| `VITE_PILOT_START_DATE` | Pilot program start date |

### Supabase Secrets (edge functions)

| Variable | Purpose |
|----------|---------|
| `SUPABASE_URL` | Auto-injected by Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | Auto-injected by Supabase |
| `TWILIO_ACCOUNT_SID` | Main Twilio account |
| `TWILIO_AUTH_TOKEN` | Main Twilio auth |
| `TWILIO_PHONE_NUMBER` | Main outbound SMS number |
| `TWILIO_ACCOUNT_SID_LITE` | Lite challenge Twilio account |
| `TWILIO_AUTH_TOKEN_LITE` | Lite challenge Twilio auth |
| `TWILIO_PHONE_NUMBER_LITE` | Lite challenge outbound number |
| `OPENAI_API_KEY` | OpenAI API key (gpt-4o-mini) |
| `STRIPE_SECRET_KEY` | Stripe secret key |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signature validation |
| `STRIPE_PRICE_CORE` | Core tier price ID |
| `STRIPE_PRICE_PLUS` | Plus tier price ID |
| `STRIPE_PRICE_PREMIUM` | Premium tier price ID |
| `STRIPE_PRICE_LITE_TECH_NECK` | Lite challenge price ID |
| `RESEND_API_KEY` | Resend email API key |
| `RESEND_FROM_EMAIL` | Sender address (default: Summit <hello@summithealth.app>) |
| `ADMIN_EMAILS` | Comma-separated admin email list |
| `FRONTEND_URL` | Frontend domain for email links (https://go.summithealth.app) |
| `YOUTUBE_API_KEY` | YouTube Data API — short-video search for weekly digest + Motivation Mode |
| `TAVILY_API_KEY` | Tavily web search — sources real article URLs for Motivation Mode (§7.6). If unset, article slots silently degrade to quotes. |

---

## 9. Gotchas & Need-to-Knows

### Deployment

**Frontend (the React app) deploys automatically — there is no manual deploy step.** Vercel is wired to the GitHub repo and builds + ships on every push to `main`. To deploy frontend changes (new pages, routes, copy, public assets like the freebie PDFs in `public/`):

```bash
git add -A
git commit -m "your message"
git push            # → Vercel auto-builds and deploys main to production
```

That's the whole flow — commit, push, done. New routes (e.g. `/lifestyle-changes`) and anything under `public/` (e.g. `public/freebies/*.pdf`) go live with the push. After it lands, hard-refresh (Cmd+Shift+R) to bust Vercel's cache. Adding a new `VITE_*` env var requires setting it in Vercel first, then a redeploy (see item 5).

**Workflow preference: ship finished work to `main`.** Vercel only auto-deploys `main`, so finished changes should be committed and merged to `main` — don't leave shippable work stranded on a feature branch. When work is ready, the default is: commit it, merge the branch to `main`, and push `main`. (If asked to "deploy" or "ship" the frontend, that means: get it onto `main`.)

**Backend (Supabase edge functions + migrations) is the part you deploy manually** — it does *not* ride along with the GitHub push. Use the `supabase` CLI:

> **Pending redeploy (as of 2026-08-19).** Two functions have committed URL
> changes that are not live yet, because edge functions don't ride along with a
> git push. Nothing is broken — the old URL 308s at the edge — but the emails
> ship a redirect hop until these go out:
>
> ```bash
> supabase functions deploy capture-freebie-lead --no-verify-jwt
> supabase functions deploy send-freebie-drip-emails --no-verify-jwt
> ```

1. **`--no-verify-jwt` resets on EVERY redeploy.** Any redeploy — CLI, dashboard, or auto-deploy — strips this flag. Always include it:
   ```bash
   supabase functions deploy twilio-webhook --no-verify-jwt
   supabase functions deploy habit-sms-response --no-verify-jwt
   supabase functions deploy sms-backup-plan --no-verify-jwt
   supabase functions deploy habit-sms-followup --no-verify-jwt
   supabase functions deploy send-admin-sms --no-verify-jwt
   supabase functions deploy send-admin-email --no-verify-jwt
   supabase functions deploy notify-new-signup --no-verify-jwt
   supabase functions deploy send-welcome-email --no-verify-jwt
   supabase functions deploy stripe-webhook --no-verify-jwt
   supabase functions deploy create-lite-enrollment --no-verify-jwt
   supabase functions deploy capture-freebie-lead --no-verify-jwt
   supabase functions deploy send-freebie-drip-emails --no-verify-jwt
   supabase functions deploy freebie-unsubscribe --no-verify-jwt
   supabase functions deploy send-lite-challenge-sms --no-verify-jwt
   supabase functions deploy send-lite-challenge-email --no-verify-jwt
   supabase functions deploy sms-reflection-response --no-verify-jwt
   supabase functions deploy sms-motivation-checkin --no-verify-jwt
   supabase functions deploy sms-add-habit --no-verify-jwt
   supabase functions deploy sms-manage-habits --no-verify-jwt
   supabase functions deploy send-challenge-completion-sms   # verify_jwt ON since 2026-12-02
   supabase functions deploy send-confidence-check           # verify_jwt ON since 2026-12-02
   supabase functions deploy send-march-update --no-verify-jwt
   supabase functions deploy generate-weekly-tracker --no-verify-jwt
   supabase functions deploy export-coaching-brief --no-verify-jwt
   ```

   Browser-called functions (`send-admin-sms`, `send-admin-email`, `export-coaching-brief`, …) need `--no-verify-jwt` because the gateway rejects the CORS preflight OPTIONS (no auth header). They must verify the caller's JWT + admin email *inside* the function — `--no-verify-jwt` removes gateway auth, so anything returning user data is otherwise wide open.

   **Why even browser-called functions need this:** the project's anon key is the new
   `sb_publishable_…` format, which is **not a JWT**. Any function invoked from the browser with just
   the anon key returns `401 UNAUTHORIZED_INVALID_JWT_FORMAT` unless deployed `--no-verify-jwt`. That's
   why `create-lite-enrollment`, `capture-freebie-lead`, and the `send-admin-*` functions all need the
   flag — not only the Twilio/cron ones. (Caught us on `capture-freebie-lead`'s first deploy: the
   gateway 401'd every browser call until it was redeployed with the flag.)

   **`ai-chat` + the onboarding 401 (was a FRONTEND bug, not a deploy-flag issue).** `ai-chat` powers
   the Step 5/5 "Generate Personalized Plan" suggestions (`src/utils/aiService.js` → `enhanceActionPlan`,
   NOT `habit-ai-suggest` — that one is the Track Details tracking-type guesser, called from
   `trackingService.js`). `ai-chat` keeps gateway JWT verification ON (authenticated users only) and also
   re-checks the user JWT inside via `supabase.auth.getUser`. The onboarding 401 happened because
   `aiService.js` used a hand-rolled `fetch()` that sent `Authorization` but **no `apikey` header**, so the
   gateway rejected it before it reached the function (surfaced as a raw "AI request failed (401)"). Fix:
   call via `supabase.functions.invoke('ai-chat', …)`, which attaches apikey + auth — matching the working
   `habit-ai-suggest` call. Debugging note: on `ai-chat` a **401 is always auth/gateway, never OpenAI** —
   the function returns **502** on an OpenAI failure and **500** if `OPENAI_API_KEY` is unset. If a 401
   recurs, first confirm the caller still uses `functions.invoke` (not a raw fetch missing apikey); the
   gateway-bypass backstop is `supabase functions deploy ai-chat --no-verify-jwt`.

2. **Migration file names must have unique YYYYMMDD prefixes.** Duplicate dates cause `duplicate key` errors in `supabase db push`. If two migrations land on the same day, use adjacent dates (e.g., 20260325 and 20260326).

3. **Cron functions must be deployed before scheduling.** If `send-lite-challenge-sms` isn't deployed but the cron is scheduled, you'll get 404 errors every 15 minutes. Deploy first, then schedule.

4. **Cron auth headers: use `jsonb_build_object`, never raw JSON strings.** Both vault concatenation (`'{"Authorization": "Bearer ' || secret || '"}'::jsonb`) and hardcoded JSON strings break — the SQL editor wraps long lines, injecting `\n` characters that are invalid in JSON. The only reliable approach is `jsonb_build_object('Authorization', 'Bearer <jwt>')` which builds JSON programmatically and is immune to line breaks. Always verify with `SELECT status FROM cron.job_run_details WHERE command LIKE '%function-name%' ORDER BY start_time DESC LIMIT 1;`

5. **Vercel caches aggressively.** After pushing frontend changes, users may need Cmd+Shift+R (hard refresh) to see updates. `VITE_*` env vars are baked into the JS bundle at build time — adding a new one requires a Vercel redeploy.

6. **DB triggers must invoke edge functions via the `app_config` pattern — NOT `current_setting('app.settings.*')`.** Those GUCs (`app.settings.supabase_url`, `app.settings.service_role_key`) are **not set on this project**. Any trigger that resolves its URL/key via `current_setting(...)` throws "unrecognized configuration parameter", the surrounding `EXCEPTION WHEN OTHERS THEN RAISE WARNING` **silently swallows it**, and `net.http_post` never fires — the edge function is never called: no `net._http_response` row, no function log, no DB write, no error surfaced. Several legacy triggers are written this way and are silently dead (`20260123_welcome_email_trigger.sql` → `send-welcome-email`; the original `20260307` notify trigger). The working pattern — used by every cron via `call_edge_function` — reads the key from the **`app_config` table** and hardcodes the project URL:
   ```sql
   DECLARE auth_token TEXT;
   BEGIN
     SELECT value INTO auth_token FROM app_config WHERE key = 'service_role_key';
     PERFORM net.http_post(
       url := 'https://oxszevplpzmzmeibjtdz.supabase.co/functions/v1/<fn-name>',
       headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||auth_token),
       body := jsonb_build_object('userId', NEW.id)
     );
   END;
   ```
   **Second gotcha (the 401):** the `app_config` `service_role_key` can DIVERGE from the function's injected `SUPABASE_SERVICE_ROLE_KEY` env (the key was rotated after `app_config` was seeded). Functions that strict-check the bearer (`token === SUPABASE_SERVICE_ROLE_KEY`) then return **401 to every trigger/cron call**, while functions that don't validate the key never notice. Fix: accept a bearer matching **either** the env key **or** the `app_config` key (the function reads `app_config` with its own service client). Reference: `20260627_fix_onboarding_trigger_invocation.sql` + the `isServiceRole()` auth in `send-motivation-welcome` / `generate-motivation-batch`.
   **Debugging triggers→functions:** `select created, status_code, content::text from net._http_response order by created desc` shows each call's result (`401` = auth mismatch; *no row at all* = the trigger never fired the http_post — i.e. the `current_setting` throw). A direct `select net.http_post(...)` from the SQL editor isolates function-vs-trigger. Edge Function logs live in the **dashboard** (the CLI has no `functions logs` command).

### Auth

6. **PKCE flow breaks server-generated links.** The Supabase client uses `flowType: 'pkce'`, so `generateLink({ type: 'magiclink' })` or `generateLink({ type: 'signup' })` will NOT create valid sessions. The client has no `code_verifier`. Use auto-confirm + `signInWithPassword` instead (as the lite challenge does).

### SMS

7. **Duplicate phone numbers across profiles.** If two profiles share a phone (e.g., Summit user + lite challenge user), `twilio-webhook` and `habit-sms-response` will error on `.maybeSingle()`. Both have been updated to fetch all matches and prefer the non-lite user.

8. **Inbound SMS logging: twilio-webhook only.** The `twilio-webhook` function logs all inbound messages to `sms_messages`. Downstream functions (`habit-sms-response`, `sms-backup-plan`) should NOT log the inbound message again.

9. **Admin SMS hold scope.** `admin_sms_hold_until` only suppresses Step 3 (AI coaching). Steps 1-2 (pending clarification replies, Y/N followup responses) still work. Scheduled followups (`habit-sms-followup`) are NOT blocked.

### Timezone

10. **Never filter timestamps with midnight UTC.** Using `.gte('sent_at', '2026-03-24T00:00:00')` filters at midnight UTC, not the user's local midnight. Compute `todayStartUtc` by converting the user's local midnight to UTC:
   ```typescript
   const todayStartLocal = `${dateStr}T00:00:00`
   const todayStartUtc = new Date(
     new Date(todayStartLocal).toLocaleString('en-US', { timeZone: timezone })
   ).toISOString()
   ```

### OpenAI

11. **All AI calls use gpt-4o-mini.** Responses are parsed as JSON. Some responses arrive wrapped in markdown code blocks (`` ```json ... ``` ``), so the parsing logic strips those before `JSON.parse()`.

### Database

12. **RLS admin policies use hardcoded email.** Admin access in RLS is granted via `auth.jwt()->>'email' = 'eric.alan.boggs@gmail.com'`. Adding a new admin requires new migration(s) for each table's policy.

13. **PostgREST join limitations.** Tables that both reference `auth.users` (like `lite_challenge_enrollments` and `profiles`) can't be joined with `!inner()` syntax. Query them separately and join in JavaScript.

### Habits

14. **Always filter `archived_at IS NULL` when querying `weekly_habits` for active habits.** Every edge function and frontend service that queries habits for reminders, tracking, followups, or AI context must include `.is('archived_at', null)`. Forgetting this will send reminders for archived habits. The only exceptions are informational queries (e.g., `notify-new-signup` showing admin what habits a user has, or `send-habit-setup-emails` checking if a user has any habits).

15. **Challenge auto-completion is client-triggered.** `getActiveEnrollment()` checks `isChallengeOver()` and auto-completes if 28+ days have passed. This means auto-completion only fires when a page loads that calls `getActiveEnrollment` (Dashboard, Habits, Challenges, Reflection). There is no server-side cron for auto-completion — the `send-challenge-completion-sms` cron only sends SMS for already-completed enrollments.

### Frontend / UI

16. **Material Symbols glyph names render as literal text when invalid.** The `MaterialSymbol` helper (the `material-symbols-outlined` web font, used in `Vision.jsx`/`QuickStartVision.jsx`) prints the raw name if the glyph isn't in the font — e.g. `<MaterialSymbol name="telescope" />` rendered the word "TELESCOPE" in production. Verify names against the Material Symbols set, or use an inline SVG (see `TelescopeIcon` in `Vision.jsx`). Prefer build-checked `@mui/icons-material` imports when the icon exists there — a bad import fails the build instead of shipping silently.

---

## 10. Admin Dashboard

### Two Tabs

- **Summit Users** — All profiles where `challenge_type` is NOT 'lite'. Shows name, email, phone, last login, habit count, engagement status.
- **Challenge Participants** — Queries `lite_challenge_enrollments` + matching profiles. Shows name, email, phone, registered date, status (Pending/Paid/Active/Completed).

### Admin Features

- **Bulk SMS**: Select users → compose message → sends via `send-admin-sms` → sets 24h AI hold
- **Bulk Delete**: Select users → cascading delete across all related tables
- **SMS Thread Viewer**: Side panel showing recent conversations per user
- **User Detail Page** (`/admin/users/:id`): Profile info, health vision, habits (with tracking config), reflections, resources, full SMS conversation, coaching session log
- **Export Coaching Brief**: Summarize icon in the user detail header → `export-coaching-brief` → AI-generated session-ready coaching brief (Markdown) downloaded to the admin's machine. Sibling to the Weekly Tracker PDF buttons
- **Engagement Filters**: All / New / Active / Inactive / No Habits + tier filter + SMS opt-out filter
- **Quiet Users Alert**: Yellow banner showing users with no login in 5+ days

### Admin Email

Hardcoded in two places:
1. `src/services/adminService.js` → `ADMIN_EMAILS` array (frontend route guard)
2. RLS policies on each table → `auth.jwt()->>'email' = 'eric.alan.boggs@gmail.com'`
3. `ADMIN_EMAILS` Supabase secret (edge function admin verification)

---

## Quick Reference: Deploy Checklist

```bash
# Frontend (auto on push to main)
git push origin main  # Vercel auto-deploys

# Edge function (manual)
supabase functions deploy FUNCTION_NAME --no-verify-jwt  # if applicable

# Database migration
supabase db push

# Check Supabase secrets
supabase secrets list
supabase secrets set KEY=value
```
