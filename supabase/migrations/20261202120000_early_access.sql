-- Early access: TestFlight testers get Summit free, with no trial countdown or upgrade messages.
--
-- Only Eric sets this, in the SQL Editor or table editor:
--   update profiles set early_access = true where email = 'tester@example.com';
-- Users can't change it themselves: the trigger below keeps the old value for any app or web
-- request, the same way phone_verified is protected.
--
-- Apply BEFORE deploying the functions that read it (they select early_access).

BEGIN;

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS early_access BOOLEAN NOT NULL DEFAULT false;

COMMENT ON COLUMN public.profiles.early_access IS
  'TestFlight / early-access tester: free access, no trial or upgrade messages. Set by Eric only.';

CREATE OR REPLACE FUNCTION public.protect_early_access()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.early_access := false;
    ELSE
      NEW.early_access := OLD.early_access;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS protect_early_access_trigger ON public.profiles;
CREATE TRIGGER protect_early_access_trigger
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_early_access();

COMMIT;
