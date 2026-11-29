/**
 * Reply buttons for Summit messages shown in the iOS app.
 *
 * A button's `value` is sent back as a normal inbound message, so it must be text the existing
 * SMS reply handlers already understand ("Y", "N", "3", "YES", "NO"). Labels are what the user
 * sees. Each kind maps to an iOS notification category (`SUMMIT_<KIND>`) that the app registers
 * at launch, which gives the same buttons on the lock screen.
 *
 * Only used for app-channel delivery; SMS users get the plain text, which already says how to reply.
 */

export type QuickReplyKind = 'track_yes_no' | 'track_count' | 'confidence_5' | 'confirm' | 'readiness_10'

export interface QuickReply {
  label: string
  value: string
}

export interface QuickReplySet {
  kind: QuickReplyKind
  options: QuickReply[]
}

type Lang = 'en' | 'es' | 'pt-BR'

const LABELS: Record<Lang, { done: string; notToday: string; yes: string; no: string }> = {
  en: { done: 'Done', notToday: 'Not today', yes: 'Yes', no: 'No' },
  es: { done: 'Hecho', notToday: 'Hoy no', yes: 'Sí', no: 'No' },
  'pt-BR': { done: 'Feito', notToday: 'Hoje não', yes: 'Sim', no: 'Não' },
}

function labelsFor(lang?: string | null) {
  return LABELS[(lang as Lang) in LABELS ? (lang as Lang) : 'en']
}

function scale(from: number, to: number): QuickReply[] {
  const out: QuickReply[] = []
  for (let n = from; n <= to; n++) out.push({ label: String(n), value: String(n) })
  return out
}

/** Yes/no habit check-in ("Did you walk today?"). */
export function trackYesNoReplies(lang?: string | null): QuickReplySet {
  const l = labelsFor(lang)
  return { kind: 'track_yes_no', options: [{ label: l.done, value: 'Y' }, { label: l.notToday, value: 'N' }] }
}

/**
 * Counted habit check-in ("How many glasses today?"). In the chat: the target as a one-tap
 * answer when there is one, plus "Not today". On the lock screen the app's SUMMIT_TRACK_COUNT
 * category offers a typed amount and "Not today" (buttons there can't carry per-habit values).
 */
export function trackCountReplies(lang?: string | null, target?: number | null, unit?: string | null): QuickReplySet {
  const l = labelsFor(lang)
  const options: QuickReply[] = []
  if (target && target > 0) {
    const n = Number.isInteger(target) ? String(target) : String(Number(target.toFixed(2)))
    options.push({ label: unit ? `${n} ${unit}` : n, value: n })
  }
  options.push({ label: l.notToday, value: 'N' })
  return { kind: 'track_count', options }
}

/** Monday 1–5 confidence check. */
export function confidenceReplies(): QuickReplySet {
  return { kind: 'confidence_5', options: scale(1, 5) }
}

/** Confirm a habit change ("Reply YES to do it, or NO to cancel"). */
export function confirmReplies(lang?: string | null): QuickReplySet {
  const l = labelsFor(lang)
  return { kind: 'confirm', options: [{ label: l.yes, value: 'YES' }, { label: l.no, value: 'NO' }] }
}

/** Motivation Mode weekly 1–10 readiness ruler. */
export function readinessReplies(): QuickReplySet {
  return { kind: 'readiness_10', options: scale(1, 10) }
}

/** iOS notification category the app registers for this kind. */
export function notificationCategory(kind: QuickReplyKind): string {
  return `SUMMIT_${kind.toUpperCase()}`
}
