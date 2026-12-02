/**
 * Who gets Summit's messages and coaching: paying members, people still on their free trial,
 * and early-access accounts (TestFlight testers, profiles.early_access, set by Eric only).
 *
 * Early access also means no trial countdown, no upgrade suggestions and no pricing links.
 * Neither do app users: Apple doesn't allow links to outside payment inside apps.
 */

export interface AccessProfile {
  subscription_status?: string | null
  trial_ends_at?: string | null
  early_access?: boolean | null
  messaging_channel?: string | null
}

export function hasAccess(p: AccessProfile | null | undefined): boolean {
  if (!p) return false
  if (p.early_access === true) return true
  if (p.subscription_status === 'active') return true
  return !!p.trial_ends_at && new Date(p.trial_ends_at) > new Date()
}

/** False for early-access accounts and app users: never mention upgrading, plans or pricing. */
export function mayMentionPricing(p: AccessProfile | null | undefined): boolean {
  return p?.early_access !== true && p?.messaging_channel !== 'app'
}
