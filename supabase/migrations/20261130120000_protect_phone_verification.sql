-- Make profiles.phone_verified mean what it says.
--
-- Before this migration:
--   * Users can update their own profile row, including phone_verified.
--   * Changing the phone number kept the old "verified" status.
--   * Users could read their own phone_verifications rows, including the code, so they could
--     "verify" a number they don't own.
--   * A code could be guessed without limit, and wasn't tied to the number on the profile.
--
-- Apply BEFORE deploying verify-phone-code (it calls verify_phone_code below).
-- Doesn't change any existing rows' verified status.

BEGIN;

-- 1. Only the server can mark a phone verified, and a new number always starts unverified.
--    SECURITY INVOKER (the default) on purpose: current_user must be the caller's role.
CREATE OR REPLACE FUNCTION public.protect_phone_verified()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.phone_verified := false;
    ELSE
      NEW.phone_verified := OLD.phone_verified;
    END IF;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.phone IS DISTINCT FROM OLD.phone THEN
    NEW.phone_verified := false;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_phone_verified_trigger ON public.profiles;
CREATE TRIGGER protect_phone_verified_trigger
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_phone_verified();

-- 2. Codes are server-only. Nothing in the web or iOS app reads this table.
DROP POLICY IF EXISTS "Users can read own phone verifications" ON public.phone_verifications;
DROP POLICY IF EXISTS "Service role can manage all phone verifications" ON public.phone_verifications;
REVOKE ALL ON public.phone_verifications FROM anon, authenticated;

-- 3. Check a code in one locked step: newest code only, at most 5 wrong tries, and only for
--    the number currently on the profile.
ALTER TABLE public.phone_verifications
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION public.verify_phone_code(p_user_id UUID, p_code TEXT)
RETURNS TEXT  -- 'ok' | 'invalid' | 'expired' | 'too_many_attempts'
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_phone TEXT;
  v public.phone_verifications%ROWTYPE;
BEGIN
  -- Locking the profile stops the number changing mid-check and makes guesses take turns.
  SELECT phone INTO v_phone FROM public.profiles WHERE id = p_user_id FOR UPDATE;
  IF v_phone IS NULL THEN RETURN 'invalid'; END IF;

  SELECT * INTO v FROM public.phone_verifications
   WHERE user_id = p_user_id
   ORDER BY created_at DESC, id DESC
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND OR v.verified_at IS NOT NULL OR v.phone <> v_phone THEN RETURN 'invalid'; END IF;
  IF v.expires_at <= now() THEN RETURN 'expired'; END IF;
  IF v.attempts >= 5 THEN RETURN 'too_many_attempts'; END IF;

  IF p_code IS NULL OR v.code <> p_code THEN
    UPDATE public.phone_verifications SET attempts = attempts + 1 WHERE id = v.id;
    RETURN 'invalid';
  END IF;

  UPDATE public.phone_verifications SET verified_at = now() WHERE id = v.id;
  UPDATE public.profiles SET phone_verified = true WHERE id = p_user_id;
  RETURN 'ok';
END;
$$;

REVOKE ALL ON FUNCTION public.verify_phone_code(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.verify_phone_code(UUID, TEXT) TO service_role;

COMMIT;
