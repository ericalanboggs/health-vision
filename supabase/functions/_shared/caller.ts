/**
 * Who is calling: one of our own functions (service-role key), a signed-in user, or nobody we
 * trust. For functions deployed with verify_jwt OFF, where the gateway checks nothing: a bare
 * Authorization header proves nothing, so check it here.
 */
import { isInternalCall } from './inbound.ts'

export type Caller = { kind: 'internal' } | { kind: 'user'; id: string }

// deno-lint-ignore no-explicit-any -- callers pass clients created with different generics
export async function identifyCaller(req: Request, supabase: any): Promise<Caller | null> {
  if (isInternalCall(req)) return { kind: 'internal' }
  const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
  if (!token) return null
  const { data, error } = await supabase.auth.getUser(token)
  if (error || !data?.user?.id) return null
  return { kind: 'user', id: data.user.id }
}
