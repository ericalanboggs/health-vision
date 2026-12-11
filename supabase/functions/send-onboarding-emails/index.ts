import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.0'
import { sendEmail, sendEmailsInBatches, type EmailPayload } from '../_shared/resend.ts'
import { sendSMS, isAdminHoldActive, canMessage } from '../_shared/sms.ts'
import { hasAccess } from '../_shared/access.ts'
import { isServiceRoleJwt } from '../_shared/inbound.ts'

const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY')
const SUPABASE_URL = Deno.env.get('SUPABASE_URL')
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')

const APP_URL = 'https://go.summithealth.app'
const LOGO_URL = 'https://go.summithealth.app/summit-logo.png'

interface Profile {
  id: string
  first_name: string
  email: string
  phone: string | null
  sms_opt_in: boolean
  messaging_channel?: string | null
  early_access?: boolean | null
  motivation_mode?: boolean | null
  created_at: string
}

/** Days 2-7 walk through the action track (vision, habits, reflection, digest). Motivation
 *  Mode members are off that track, so they get none of it; trial-ending notes still apply. */
const WELCOME_WEEK_LAST_DAY = 7
function skipsWelcomeWeek(user: Profile, day: number): boolean {
  return !!user.motivation_mode && day <= WELCOME_WEEK_LAST_DAY
}

// ─── Shared email chrome ───────────────────────────────────────────────

function wrapEmail(title: string, bodyHtml: string): string {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
</head>
<body style="margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; background-color: #f5f5f5;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #f5f5f5;">
    <tr>
      <td align="center" style="padding: 40px 20px;">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width: 600px; background-color: #ffffff; border-radius: 12px; box-shadow: 0 2px 8px rgba(0,0,0,0.05);">
          <!-- Logo -->
          <tr>
            <td align="center" style="padding: 40px 40px 20px 40px;">
              <img src="${LOGO_URL}" alt="Summit" width="120" style="display: block; max-width: 120px; height: auto;">
            </td>
          </tr>
${bodyHtml}
          <!-- Footer -->
          <tr>
            <td style="padding: 20px 40px 40px 40px; background-color: #f9fafb; border-radius: 0 0 12px 12px;">
              <p style="margin: 0; font-size: 13px; color: #9a9a9a; text-align: center; line-height: 1.5;">
                You're receiving this email because you signed up for Summit.<br>
                Questions? Just reply to this email.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
}

function ctaButton(label: string, url: string): string {
  return `
          <tr>
            <td align="center" style="padding: 0 40px 30px 40px;">
              <a href="${url}" style="display: inline-block; padding: 16px 32px; background-color: #15803d; color: #ffffff; text-decoration: none; font-size: 16px; font-weight: 600; border-radius: 8px;">
                ${label}
              </a>
            </td>
          </tr>`
}

function heading(text: string): string {
  return `
          <tr>
            <td align="center" style="padding: 0 40px 20px 40px;">
              <h1 style="margin: 0; font-size: 28px; font-weight: 700; color: #1a1a1a; line-height: 1.3;">
                ${text}
              </h1>
            </td>
          </tr>`
}

function paragraph(text: string): string {
  return `
          <tr>
            <td style="padding: 0 40px 16px 40px;">
              <p style="margin: 0; font-size: 16px; color: #4a4a4a; line-height: 1.7;">
                ${text}
              </p>
            </td>
          </tr>`
}

function bulletList(items: string[]): string {
  const lis = items.map(i => `<li style="margin-bottom: 10px;">${i}</li>`).join('\n                ')
  return `
          <tr>
            <td style="padding: 0 40px 20px 40px;">
              <ul style="margin: 0; padding-left: 20px; font-size: 15px; color: #4a4a4a; line-height: 1.7;">
                ${lis}
              </ul>
            </td>
          </tr>`
}

function divider(): string {
  return `
          <tr>
            <td style="padding: 0 40px 20px 40px;">
              <hr style="border: none; border-top: 1px solid #e5e5e5; margin: 0;">
            </td>
          </tr>`
}

function spacer(px: number = 10): string {
  return `
          <tr><td style="height: ${px}px;"></td></tr>`
}

function subheading(text: string): string {
  return `
          <tr>
            <td style="padding: 0 40px 12px 40px;">
              <p style="margin: 0; font-size: 18px; font-weight: 600; color: #1a1a1a; line-height: 1.4;">
                ${text}
              </p>
            </td>
          </tr>`
}

function signoff(): string {
  return `
          <tr>
            <td style="padding: 0 40px 30px 40px;">
              <p style="margin: 0; font-size: 16px; color: #4a4a4a; line-height: 1.7;">
                Best,<br>
                <strong>Coach Eric</strong><br>
                <span style="font-size: 14px; color: #6a6a6a;">Summit Founder</span>
              </p>
            </td>
          </tr>`
}

// ─── Day 2: Why We Start with Vision ──────────────────────────────────

function buildDay2Html(firstName: string): string {
  const body = [
    heading(`${firstName}, let's talk about your vision`),
    paragraph(`Too often, we jump into habits and routines without understanding <em>why</em> we truly want to change. That's where most wellness plans fall apart — not from lack of effort, but from lack of clarity.`),
    paragraph(`During onboarding, we offer two approaches to defining your vision — a <strong>quick version</strong> and a <strong>reflective version</strong>. We know not everyone has 10 minutes to spare, and that's OK. You can always come back and add to it.`),
    subheading('Why vision matters'),
    bulletList([
      `<strong>It becomes your foundation.</strong> Taking the moment to document your vision creates a clear starting point for everything that follows.`,
      `<strong>It becomes motivational.</strong> The clearer a picture you paint of where you want to be, the more it pulls you forward on hard days.`,
      `<strong>It helps us help you.</strong> We use your vision to shape how we communicate — what we say, how we say it, what resources and support we send you.`,
      `<strong>It's sacred.</strong> Your vision belongs to you. We respect it and protect it.`,
    ]),
    spacer(10),
    ctaButton('Review or Set My Vision', `${APP_URL}/start`),
  ].join('')

  return wrapEmail('Why We Start with Vision', body)
}

// ─── Day 3: Habits in Summit ──────────────────────────────────────────

function buildDay3Html(firstName: string): string {
  const body = [
    heading(`${firstName}, let's set up your habits`),
    paragraph(`Habit suggestions in Summit are built around <strong>your reality</strong> — what you want to work on, when you're available, and how much time you have. We try to keep it realistic from the start.`),
    subheading('How habits work in Summit'),
    bulletList([
      `<strong>We limit the number of habits you track</strong> to keep you from burning out. This is about incremental growth and support — not an unrealistic daily checklist.`,
      `<strong>Tracking is optional.</strong> If you don't track, you'll still get SMS reminders at the right times (if you've opted in). The main point is to surface the intention you set.`,
      `<strong>Track your way.</strong> If you do track, you can track as simple "yes/no" — you did or didn't do it — or as specific metrics if you'd like. Progress isn't just in the numbers; it's in your awareness and identity with those habits.`,
      `<strong>Personalized suggestions.</strong> When adding habits, Summit recommends actions based on your focus area and available time.`,
    ]),
    spacer(10),
    ctaButton('Review My Habits', `${APP_URL}/habits`),
  ].join('')

  return wrapEmail('Habits in Summit', body)
}

// ─── Day 4: Pivoting, aka Reality ─────────────────────────────────────

function buildDay4Html(firstName: string): string {
  const body = [
    heading('Pivoting, aka reality'),
    paragraph(`Hi ${firstName} — let's be honest: sometimes we bite off more than we can chew. That's not failure. That's life.`),
    paragraph(`Summit is built for adaptation, not perfection. Here's how you can adjust when things aren't working:`),
    bulletList([
      `<strong>Update your habits anytime.</strong> This isn't a judgement zone. If something isn't fitting your schedule or energy, change it. The best habit is the one you'll actually do.`,
      `<strong>Text "BACKUP" to Summit.</strong> Work with Summit AI to adjust and downshift your plan through a quick text conversation — no login required.`,
      `<strong>Talk to a coach.</strong> For Plus and Premium members, you can book time with a trained health coach in the Guides section to troubleshoot what's getting in the way.`,
    ]),
    paragraph(`The ability to pivot — not the ability to be perfect — is what separates people who build lasting habits from people who give up.`),
    spacer(10),
    divider(),
    subheading('Meet your coach'),
    paragraph(`Summit isn't just an app — there's a real person behind it. I'm Eric, and I built Summit because I went through my own health transformation. If you'd like to talk through your plan, get advice on what habits to focus on, or just say hi — I'd love to hear from you.`),
    ctaButton('Book a Free 15-Min Call', 'https://cal.com/summit-health/15min'),
  ].join('')

  return wrapEmail('Plans Change — And That\'s OK', body)
}

// ─── Day 5: Reflections ───────────────────────────────────────────────

function buildDay5Html(firstName: string): string {
  const body = [
    heading(`${firstName}, let's talk about reflection`),
    paragraph(`As your week moves along, you'll start to notice what works and what blocks you. Your <strong>Reflection</strong> area on your dashboard is where you capture those insights.`),
    subheading('Why reflection matters'),
    bulletList([
      `<strong>Document and learn.</strong> What will you do next time to adjust? That single question is more powerful than any streak counter.`,
      `<strong>Build pre-planning skills.</strong> Anticipating challenges before they happen is an advanced skill that you'll develop over time. It applies far beyond health.`,
      `<strong>Get ahead, not behind.</strong> With reflection, you'll soon have contingency plans in place when the inevitable challenge occurs next time.`,
    ]),
    paragraph(`Reflections are due each week by the end of the week. If you miss one, no worries — you can always pick it up the following week.`),
    spacer(10),
    ctaButton('Start My Weekly Reflection', `${APP_URL}/reflection`),
    paragraph(`<em>P.S. You've still got time left in your free trial.</em>`),
  ].join('')

  return wrapEmail('The Power of Weekly Reflection', body)
}

// ─── Day 6: Weekly Fuel ───────────────────────────────────────────────

function buildDay6Html(firstName: string): string {
  const body = [
    heading('Your weekly fuel'),
    paragraph(`Hi ${firstName} — each Monday, Summit sends you a personalized <strong>Weekly Digest</strong>. Here's what makes it different from a typical brand email:`),
    bulletList([
      `<strong>It's personal.</strong> We use your vision, habits, and weekly reflection to craft coaching and resources that are relevant to <em>your</em> journey.`,
      `<strong>It starts with a TLDR</strong> and a "if you could do just one thing, try this" suggestion — in the spirit of experimentation and learning.`,
      `<strong>Resources are saved for you.</strong> Every article, video, or guide from your digest is dropped into the Guides section of your dashboard. You can pin your favorites, share them, or delete what's not useful.`,
    ]),
    paragraph(`Digests are sent on Mondays, so look for your first one soon.`),
    spacer(10),
    paragraph(`<em>No action needed today. Your first digest is on its way.</em>`),
    spacer(10),
    paragraph(`<em>P.S. Plenty of time left in your trial — keep exploring.</em>`),
  ].join('')

  return wrapEmail('Your Weekly Fuel', body)
}

// ─── Day 7: Your Progress ─────────────────────────────────────────────

function buildDay7Html(firstName: string): string {
  const body = [
    heading(`${firstName}, you've made it a week`),
    paragraph(`Behavior change is hard, and it takes time. This is why so many apps lose users so quickly — especially ones that demand daily interaction and punish you for missing a day.`),
    paragraph(`Summit is different. We aim to support you through ups <em>and</em> downs, and we fully understand that behavior change isn't a straight line.`),
    subheading('What to know going forward'),
    bulletList([
      `<strong>You have dials, not switches.</strong> You can adjust habits, days, tracking, and SMS at any time. Turn things down when life gets heavy. Turn them back up when you're ready.`,
      `<strong>Real outcomes take many forms.</strong> Summit users have reported feeling better, having greater confidence and autonomy, more peace, and more energy. Progress isn't always what you expect.`,
      `<strong>Refine your vision.</strong> Your vision isn't a one-time exercise — it grows with you. Return to it over time to add detail, shift your focus, or update where you are on the mountain. The clearer it gets, the more useful Summit becomes.`,
      `<strong>It's OK to take a break.</strong> If you ever need to step away, Summit will be here when you come back. No guilt. No "you missed 47 days" notifications.`,
    ]),
    spacer(10),
    ctaButton('Go to Dashboard', `${APP_URL}/dashboard`),
    paragraph(`<em>P.S. One week in, three more weeks to go — keep at it.</em>`),
  ].join('')

  return wrapEmail('Your First Week with Summit', body)
}

// ─── App members (messaging_channel = 'app') ─────────────────────────
// The web emails above link to web pages; app members set up in the iOS app and may have no
// web login, so their versions point to the right place in the app instead. No trial lines:
// app members never hear about pricing (see _shared/access.ts).

function isAppMember(user: Profile): boolean {
  return user.messaging_channel === 'app'
}

function appNote(text: string): string {
  return paragraph(`<strong>In the Summit app:</strong> ${text}`)
}

function buildDay2AppHtml(firstName: string): string {
  const body = [
    heading(`${firstName}, let's talk about your vision`),
    paragraph(`Too often, we jump into habits and routines without understanding <em>why</em> we truly want to change. That's where most wellness plans fall apart — not from lack of effort, but from lack of clarity.`),
    subheading('Why vision matters'),
    bulletList([
      `<strong>It becomes your foundation.</strong> Your vision is the starting point for everything that follows.`,
      `<strong>It becomes motivational.</strong> The clearer a picture you paint of where you want to be, the more it pulls you forward on hard days.`,
      `<strong>It helps us help you.</strong> Summit uses your vision to suggest habits and shape how it coaches you.`,
      `<strong>It's sacred.</strong> Your vision belongs to you. We respect it and protect it.`,
    ]),
    appNote(`your vision is at the top of <strong>Today</strong>. Tap it to read it, or tap <strong>Edit</strong> to add how you want to feel and why it matters.`),
  ].join('')
  return wrapEmail('Why We Start with Vision', body)
}

function buildDay3AppHtml(firstName: string): string {
  const body = [
    heading(`${firstName}, let's talk about your habits`),
    paragraph(`Habits in Summit are built around <strong>your reality</strong> — what you want to work on, when you're available, and how much time you have.`),
    subheading('How habits work in Summit'),
    bulletList([
      `<strong>A few at a time.</strong> Up to five habits, to keep you from burning out. This is about incremental growth, not an unrealistic daily checklist.`,
      `<strong>Check off or count.</strong> Tap a habit on Today when it's done, or count it (glasses, minutes, steps). Progress is also in your awareness, not just the numbers.`,
      `<strong>Reminders before your first habit.</strong> Summit reminds you once a day, shortly before your first habit, and checks in in the evening if something's still open.`,
      `<strong>Ideas when you want them.</strong> Ask for habit ideas based on your vision and the time you have.`,
    ]),
    appNote(`open the <strong>Habits</strong> tab to add, change days and times, or archive a habit.`),
  ].join('')
  return wrapEmail('Habits in Summit', body)
}

function buildDay4AppHtml(firstName: string): string {
  const body = [
    heading('Pivoting, aka reality'),
    paragraph(`Hi ${firstName} — let's be honest: sometimes we bite off more than we can chew. That's not failure. That's life.`),
    paragraph(`Summit is built for adaptation, not perfection. Here's how you can adjust when things aren't working:`),
    bulletList([
      `<strong>Change your habits anytime.</strong> In the Habits tab, adjust days and times, or archive what isn't fitting right now. The best habit is the one you'll actually do.`,
      `<strong>Tell Coach.</strong> Message Summit in the <strong>Coach</strong> tab — what's getting in the way, or what you'd like to change — and it'll help you adjust your plan.`,
      `<strong>Skip a day.</strong> Missed one? Skip it on Today. A fresh start tomorrow.`,
    ]),
    paragraph(`The ability to pivot — not the ability to be perfect — is what separates people who build lasting habits from people who give up.`),
    spacer(10),
    divider(),
    subheading('Meet your coach'),
    paragraph(`Summit isn't just an app — there's a real person behind it. I'm Eric, and I built Summit because I went through my own health transformation. If you'd like to talk through your plan, get advice on what habits to focus on, or just say hi — I'd love to hear from you.`),
    ctaButton('Book a Free 15-Min Call', 'https://cal.com/summit-health/15min'),
  ].join('')
  return wrapEmail('Plans Change — And That\'s OK', body)
}

function buildDay5AppHtml(firstName: string): string {
  const body = [
    heading(`${firstName}, let's talk about reflection`),
    paragraph(`As your week moves along, you'll start to notice what works and what blocks you. A quick weekly reflection is where you capture it.`),
    subheading('Why reflection matters'),
    bulletList([
      `<strong>Document and learn.</strong> What will you do next time to adjust? That single question is more powerful than any streak counter.`,
      `<strong>Build pre-planning skills.</strong> Anticipating challenges before they happen is a skill you'll develop over time. It applies far beyond health.`,
      `<strong>Get ahead, not behind.</strong> With reflection, you'll have a plan ready when the inevitable challenge comes next time.`,
    ]),
    appNote(`on Sunday, Summit checks in with you in <strong>Coach</strong> to walk through your week. It takes a couple of minutes. Your past reflections are in the <strong>Habits</strong> tab. Miss a week? No worries — pick it up the next one.`),
  ].join('')
  return wrapEmail('The Power of Weekly Reflection', body)
}

function buildDay6AppHtml(firstName: string): string {
  const body = [
    heading('Your weekly fuel'),
    paragraph(`Hi ${firstName} — each Monday, Summit emails you a personalized <strong>Weekly Digest</strong>. Here's what makes it different from a typical brand email:`),
    bulletList([
      `<strong>It's personal.</strong> We use your vision, habits, and weekly reflection to craft coaching and resources that are relevant to <em>your</em> journey.`,
      `<strong>It starts with a TLDR</strong> and a "if you could do just one thing, try this" suggestion — in the spirit of experimentation and learning.`,
      `<strong>Resources are saved for you.</strong> Every article and video from your digest shows up in the <strong>Guides</strong> tab. Pin your favorites, share them, or swipe away what's not useful.`,
    ]),
    paragraph(`<em>No action needed today. Your first digest is on its way.</em>`),
  ].join('')
  return wrapEmail('Your Weekly Fuel', body)
}

function buildDay7AppHtml(firstName: string): string {
  const body = [
    heading(`${firstName}, you've made it a week`),
    paragraph(`Behavior change is hard, and it takes time. This is why so many apps lose users so quickly — especially ones that demand daily interaction and punish you for missing a day.`),
    paragraph(`Summit is different. We aim to support you through ups <em>and</em> downs, and we fully understand that behavior change isn't a straight line.`),
    subheading('What to know going forward'),
    bulletList([
      `<strong>You have dials, not switches.</strong> Adjust habits, days, times and check-ins anytime. Turn things down when life gets heavy. Turn them back up when you're ready.`,
      `<strong>Real outcomes take many forms.</strong> Summit users have reported feeling better, having greater confidence and autonomy, more peace, and more energy. Progress isn't always what you expect.`,
      `<strong>Refine your vision.</strong> It grows with you. Tap it at the top of Today to add detail or shift your focus. The clearer it gets, the more useful Summit becomes.`,
      `<strong>It's OK to take a break.</strong> If you ever need to step away, Summit will be here when you come back. No guilt. No "you missed 47 days" notifications.`,
    ]),
  ].join('')
  return wrapEmail('Your First Week with Summit', body)
}

// ─── Day 13: Trial ends tomorrow ─────────────────────────────────────

/** Removes the "P.S. ... trial ..." paragraph from an onboarding email. */
function stripTrialPostscript(html: string): string {
  return html.replace(/<tr>(?:(?!<tr>)[\s\S])*?<em>P\.S\.[^<]*trial[^<]*<\/em>[\s\S]*?<\/tr>/g, '')
}

function buildTrialEndsTomorrowHtml(firstName: string): string {
  const body = [
    heading('Your trial ends tomorrow'),
    paragraph(`Hi ${firstName} — quick heads-up. Your Summit trial ends tomorrow.`),
    paragraph(`If Summit's been useful, pick a plan to keep your habits, reminders, weekly digests, and reflections going. If you're not ready, no pressure — your account stays put either way.`),
    spacer(10),
    ctaButton('Choose a Plan', `${APP_URL}/pricing`),
    signoff(),
  ].join('')

  return wrapEmail('Your trial ends tomorrow', body)
}

// ─── Day 14: Last day ────────────────────────────────────────────────

function buildLastDayHtml(firstName: string): string {
  const body = [
    heading('Today is your last day'),
    paragraph(`Hi ${firstName} — today is the final day of your free Summit trial.`),
    paragraph(`I'm rooting for you either way. If you'd like to keep building, pick a plan now and you won't miss a beat. Otherwise, the door's always open.`),
    spacer(10),
    ctaButton('Pick a Plan', `${APP_URL}/pricing`),
    signoff(),
  ].join('')

  return wrapEmail('Today is your last day', body)
}

// ─── Email config per day ─────────────────────────────────────────────

interface OnboardingDay {
  day: number
  emailType: string
  subject: (firstName: string) => string
  buildHtml: (firstName: string) => string
  /** App members' version (no web links). Falls back to buildHtml. */
  buildAppHtml?: (firstName: string) => string
}

const ONBOARDING_DAYS: OnboardingDay[] = [
  {
    day: 2,
    emailType: 'onboarding_day_2',
    subject: (name) => `${name}, let's talk about your vision`,
    buildHtml: buildDay2Html,
    buildAppHtml: buildDay2AppHtml,
  },
  {
    day: 3,
    emailType: 'onboarding_day_3',
    subject: (name) => `${name}, let's set up your habits`,
    buildHtml: buildDay3Html,
    buildAppHtml: buildDay3AppHtml,
  },
  {
    day: 4,
    emailType: 'onboarding_day_4',
    subject: () => `Plans change — and that's OK`,
    buildHtml: buildDay4Html,
    buildAppHtml: buildDay4AppHtml,
  },
  {
    day: 5,
    emailType: 'onboarding_day_5',
    subject: (name) => `${name}, let's talk about reflection`,
    buildHtml: buildDay5Html,
    buildAppHtml: buildDay5AppHtml,
  },
  {
    day: 6,
    emailType: 'onboarding_day_6',
    subject: () => `Your weekly fuel is coming`,
    buildHtml: buildDay6Html,
    buildAppHtml: buildDay6AppHtml,
  },
  {
    day: 7,
    emailType: 'onboarding_day_7',
    subject: (name) => `${name}, you've made it a week!`,
    buildHtml: buildDay7Html,
    buildAppHtml: buildDay7AppHtml,
  },
  {
    day: 13,
    emailType: 'onboarding_day_13',
    subject: (name) => `${name}, your trial ends tomorrow`,
    buildHtml: buildTrialEndsTomorrowHtml,
  },
  {
    day: 14,
    emailType: 'onboarding_day_14',
    subject: (name) => `${name}, today's your last day`,
    buildHtml: buildLastDayHtml,
  },
]

// ─── Onboarding SMS per day ──────────────────────────────────────────

interface OnboardingSms {
  day: number
  smsType: string
  buildBody: (firstName: string) => string
  /** App members get this in Coach instead (no web links, no "text me"). */
  buildAppBody: (firstName: string) => string
}

const ONBOARDING_SMS: OnboardingSms[] = [
  {
    day: 2,
    smsType: 'onboarding_sms_day_2',
    buildBody: (name) =>
      `${name}, your health vision is what makes Summit \u26f0\ufe0f personal to you. The clearer it gets, the better we can coach and support you. Take a minute to revisit yours: go.summithealth.app/start`,
    buildAppBody: (name) =>
      `${name}, your vision is what makes Summit ⛰️ personal to you. It's at the top of Today — tap it to read it or add to it. The clearer it gets, the better we can coach you.`,
  },
  {
    day: 3,
    smsType: 'onboarding_sms_day_3',
    buildBody: (_name) =>
      `Your habits in Summit \u26f0\ufe0f are intentionally focused \u2014 we'd rather you build real momentum with a few than burn out on a long list. Set yours up here: go.summithealth.app/habits \ud83c\udfaf`,
    buildAppBody: (_name) =>
      `Your habits in Summit ⛰️ are intentionally focused — a few done well beats a long list. You can change days and times anytime in the Habits tab 🎯`,
  },
  {
    day: 4,
    smsType: 'onboarding_sms_day_4',
    buildBody: (name) =>
      `Hey ${name} \u2014 did you know Summit \u26f0\ufe0f can see your vision, your habits, and your progress? Text me anything \u2014 questions, goals, what's on your mind \u2014 and I'll work with what I know about you to help. You can also text BACKUP anytime to adjust your plan, or book a call with Coach Eric: cal.com/summit-health/15min \ud83d\udcac`,
    buildAppBody: (name) =>
      `Hey ${name} — plans change, and that's OK. Tell me here what's getting in the way or what you'd like to adjust, and we'll work it out together. Or book a call with Coach Eric: cal.com/summit-health/15min 💬`,
  },
  {
    day: 5,
    smsType: 'onboarding_sms_day_5',
    buildBody: (_name) =>
      `End of your week is coming up! Take 2 minutes to reflect \u2014 what worked, what got in the way. You can do it in the app or just wait for Sunday \u2014 I'll text you to walk through it together, nice and easy \ud83c\udf31 go.summithealth.app/reflection`,
    buildAppBody: (_name) =>
      `End of your week is coming up! On Sunday I'll check in here to reflect on what worked and what got in the way — nice and easy 🌱`,
  },
  {
    day: 6,
    smsType: 'onboarding_sms_day_6',
    buildBody: (_name) =>
      `Starting Monday, you'll get a personalized Weekly Digest \u2014 coaching, resources, and a 'try this' suggestion built around your journey. Keep an eye out for it \ud83d\udcec`,
    buildAppBody: (_name) =>
      `Starting Monday, you'll get a personalized Weekly Digest by email — coaching and a 'try this' suggestion built around your journey. The resources it picks for you show up in Guides 📬`,
  },
  {
    day: 7,
    smsType: 'onboarding_sms_day_7',
    buildBody: (_name) =>
      `One week in \u2014 that's a real milestone \ud83c\udf89 Summit \u26f0\ufe0f is built for real life, not perfection. Adjust anytime, reflect often, keep moving forward. You've got this \ud83d\udcaa`,
    buildAppBody: (_name) =>
      `One week in — that's a real milestone 🎉 Summit ⛰️ is built for real life, not perfection. Adjust anytime, reflect often, keep moving forward. You've got this 💪`,
  },
]

// ─── Day calculation ──────────────────────────────────────────────────

/**
 * Calculate how many days since account creation (1-indexed).
 * Day 1 = signup day, Day 2 = next day, etc.
 */
function getOnboardingDay(createdAt: string): number {
  const created = new Date(createdAt)
  const now = new Date()
  // Normalize to UTC dates (ignore time)
  const createdDate = Date.UTC(created.getUTCFullYear(), created.getUTCMonth(), created.getUTCDate())
  const nowDate = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  const diffDays = Math.floor((nowDate - createdDate) / (1000 * 60 * 60 * 24))
  return diffDays + 1 // Day 1 = signup day
}

// ─── Handler ──────────────────────────────────────────────────────────

serve(async (req) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      },
    })
  }

  try {
    // Parse request body for test mode
    let testEmail: string | null = null
    let testName: string = 'Friend'
    let testDay: number | null = null
    try {
      const body = await req.json()
      testEmail = body.testEmail || null
      testName = body.testName || 'Friend'
      testDay = body.testDay || null
    } catch {
      // No body or invalid JSON - proceed with normal operation
    }

    // Scheduled job only (call_edge_function sends a service-role JWT). Deployed with
    // verify_jwt ON, so the gateway has checked the signature; this rejects the public anon
    // key and user logins, including for testEmail sends to arbitrary addresses.
    if (!isServiceRoleJwt(req)) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    if (!RESEND_API_KEY) {
      return new Response(JSON.stringify({ error: 'RESEND_API_KEY not configured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    // Test mode: send a specific day's email to a test address
    if (testEmail && testDay) {
      const dayConfig = ONBOARDING_DAYS.find(d => d.day === testDay)
      if (!dayConfig) {
        const validDays = ONBOARDING_DAYS.map(d => d.day).join(', ')
        return new Response(
          JSON.stringify({ error: `No onboarding email for day ${testDay}. Valid days: ${validDays}` }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        )
      }

      const subject = dayConfig.subject(testName)
      const html = dayConfig.buildHtml(testName)
      const result = await sendEmail({ to: testEmail, subject, html })

      if (result.success) {
        return new Response(
          JSON.stringify({ message: `Test day ${testDay} email sent`, email: testEmail, resendId: result.id }),
          { headers: { 'Content-Type': 'application/json' } }
        )
      } else {
        return new Response(
          JSON.stringify({ error: 'Failed to send test email', details: result.error }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        )
      }
    }

    // Production mode: find all users in onboarding window (days 2-7) and send appropriate email
    const supabase = createClient(SUPABASE_URL!, SUPABASE_SERVICE_ROLE_KEY!)

    const now = new Date()
    console.log(`Running onboarding email check at ${now.toISOString()}`)

    // Get users created within the last 31 days (covers welcome week + day 29/30 trial-end emails)
    const windowStart = new Date(now)
    windowStart.setUTCDate(windowStart.getUTCDate() - 31)

    const { data: profiles, error: profilesError } = await supabase
      .from('profiles')
      .select('id, first_name, email, phone, sms_opt_in, messaging_channel, created_at, subscription_status, trial_ends_at, early_access, motivation_mode, admin_sms_hold_until')
      .eq('profile_completed', true)
      .not('email', 'is', null)
      .is('deleted_at', null)
      .gte('created_at', windowStart.toISOString())

    if (profilesError) {
      console.error('Error fetching profiles:', profilesError)
      throw profilesError
    }

    console.log(`Found ${profiles?.length || 0} users in onboarding window`)

    if (!profiles || profiles.length === 0) {
      return new Response(
        JSON.stringify({ message: 'No users in onboarding window', count: 0 }),
        { headers: { 'Content-Type': 'application/json' } }
      )
    }

    // Filter to users with active subscription or active trial
    const activeProfiles = (profiles || []).filter(p => {
      return hasAccess(p)
    })

    console.log(`${activeProfiles.length} users with active subscription or trial`)

    if (activeProfiles.length === 0) {
      return new Response(
        JSON.stringify({ message: 'No users with active subscription/trial in onboarding window', count: 0 }),
        { headers: { 'Content-Type': 'application/json' } }
      )
    }

    // Group users by their onboarding day — include any day that has a configured email
    const validDays = new Set(ONBOARDING_DAYS.map(d => d.day))
    const usersByDay: Record<number, Profile[]> = {}
    for (const profile of activeProfiles) {
      const day = getOnboardingDay(profile.created_at)
      if (validDays.has(day)) {
        if (!usersByDay[day]) usersByDay[day] = []
        usersByDay[day].push(profile)
      }
    }

    console.log('Users by onboarding day:', Object.entries(usersByDay).map(([d, u]) => `Day ${d}: ${u.length}`).join(', '))

    // Check which onboarding emails have already been sent
    const allUserIds = activeProfiles.map(p => p.id)
    const { data: existingEmails, error: existingError } = await supabase
      .from('email_reminders')
      .select('user_id, email_type')
      .in('user_id', allUserIds)
      .like('email_type', 'onboarding_day_%')

    if (existingError) {
      console.error('Error checking existing emails:', existingError)
      throw existingError
    }

    // Build a set of "userId:email_type" for fast lookup
    const sentSet = new Set(
      (existingEmails || []).map(e => `${e.user_id}:${e.email_type}`)
    )

    // Prepare emails to send
    const emailPayloads: Array<EmailPayload & { userId: string; emailType: string; emailSubject: string; day: number }> = []

    for (const dayConfig of ONBOARDING_DAYS) {
      const usersForDay = usersByDay[dayConfig.day] || []

      for (const user of usersForDay) {
        // Testers aren't on a trial: no trial-ending emails, and no trial P.S. lines.
        if (user.early_access && dayConfig.day >= 13) continue
        if (skipsWelcomeWeek(user, dayConfig.day)) continue
        const key = `${user.id}:${dayConfig.emailType}`
        if (sentSet.has(key)) {
          console.log(`Skipping ${user.email} - ${dayConfig.emailType} already sent`)
          continue
        }

        const firstName = user.first_name || 'there'
        const subject = dayConfig.subject(firstName)
        let html = isAppMember(user) && dayConfig.buildAppHtml
          ? dayConfig.buildAppHtml(firstName)
          : dayConfig.buildHtml(firstName)
        if (user.early_access) html = stripTrialPostscript(html)

        emailPayloads.push({
          to: user.email,
          subject,
          html,
          userId: user.id,
          emailType: dayConfig.emailType,
          emailSubject: subject,
          day: dayConfig.day,
        })
      }
    }

    console.log(`${emailPayloads.length} onboarding emails to send`)

    if (emailPayloads.length === 0) {
      return new Response(
        JSON.stringify({ message: 'No onboarding emails to send', count: 0 }),
        { headers: { 'Content-Type': 'application/json' } }
      )
    }

    // Send emails in batches
    const batchResults = await sendEmailsInBatches(
      emailPayloads.map(p => ({ to: p.to, subject: p.subject, html: p.html })),
      100,
      1000
    )

    // Process results and log to database
    const results = []

    for (let i = 0; i < batchResults.length; i++) {
      const result = batchResults[i]
      const payload = emailPayloads[i]

      if (result.success) {
        await supabase.from('email_reminders').insert({
          user_id: payload.userId,
          email: payload.to,
          email_type: payload.emailType,
          subject: payload.emailSubject,
          status: 'sent',
          resend_id: result.id,
        })

        results.push({ userId: payload.userId, email: payload.to, day: payload.day, status: 'sent', resendId: result.id })
        console.log(`✓ Day ${payload.day} email sent to ${payload.to}`)
      } else {
        console.error(`✗ Failed day ${payload.day} email to ${payload.to}: ${result.error}`)

        await supabase.from('email_reminders').insert({
          user_id: payload.userId,
          email: payload.to,
          email_type: payload.emailType,
          subject: payload.emailSubject,
          status: 'failed',
          error_message: result.error,
        })

        results.push({ userId: payload.userId, email: payload.to, day: payload.day, status: 'failed', error: result.error })
      }
    }

    // ─── Send onboarding SMS alongside emails ───────────────────────────
    let smsSent = 0

    // Check which onboarding SMS have already been sent (dedup via sms_messages)
    const { data: existingSms } = await supabase
      .from('sms_messages')
      .select('user_id, sent_by_type')
      .in('user_id', allUserIds)
      .in('sent_by_type', ONBOARDING_SMS.map(s => s.smsType))
      .eq('direction', 'outbound')

    const smsSentSet = new Set(
      (existingSms || []).map(e => `${e.user_id}:${e.sent_by_type}`)
    )

    for (const smsConfig of ONBOARDING_SMS) {
      const usersForDay = usersByDay[smsConfig.day] || []

      for (const user of usersForDay) {
        if (!user.phone || !canMessage(user)) continue
        if (skipsWelcomeWeek(user, smsConfig.day)) continue

        // A coach has taken over this conversation — don't let an automated onboarding
        // nudge step on it. (Emails above still send; the hold is SMS-specific.)
        if (isAdminHoldActive(user)) {
          console.log(`Skipping SMS ${smsConfig.smsType} for ${user.id} - admin SMS hold active`)
          continue
        }

        const smsKey = `${user.id}:${smsConfig.smsType}`
        if (smsSentSet.has(smsKey)) {
          console.log(`Skipping SMS ${smsConfig.smsType} for ${user.id} - already sent`)
          continue
        }

        const firstName = user.first_name || 'there'
        const body = isAppMember(user) ? smsConfig.buildAppBody(firstName) : smsConfig.buildBody(firstName)

        const smsResult = await sendSMS(
          { to: user.phone, body, automated: true },
          { supabase, logTable: 'sms_messages', extra: { user_id: user.id, sent_by_type: smsConfig.smsType } }
        )

        if (smsResult.success) {
          console.log(`✓ Day ${smsConfig.day} SMS sent to user ${user.id}`)
          smsSent++
        } else {
          console.error(`✗ Failed day ${smsConfig.day} SMS for user ${user.id}:`, smsResult.error)
        }

        // Small delay between SMS to avoid rate limits
        await new Promise(resolve => setTimeout(resolve, 300))
      }
    }

    console.log(`Onboarding SMS: sent ${smsSent}`)

    return new Response(
      JSON.stringify({
        message: 'Onboarding email + SMS check complete',
        usersInWindow: profiles.length,
        emailsSent: results.filter(r => r.status === 'sent').length,
        emailsFailed: results.filter(r => r.status === 'failed').length,
        smsSent,
        results,
      }),
      { headers: { 'Content-Type': 'application/json' } }
    )
  } catch (error) {
    console.error('Error in send-onboarding-emails function:', error)
    return new Response(
      JSON.stringify({ error: error.message }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }
})
