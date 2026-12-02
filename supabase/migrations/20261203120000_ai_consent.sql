-- AI consent: when the person agreed to AI-generated habit suggestions and replies.
-- Set during in-app signup (app-onboarding, action 'ai_consent'). NULL means not asked yet.
-- Enforcing it in ai-chat is a separate step on the TestFlight list.
--
-- Apply BEFORE deploying app-onboarding.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS ai_consent_at TIMESTAMPTZ;

COMMENT ON COLUMN public.profiles.ai_consent_at IS
  'When the user agreed to AI-generated suggestions and replies. NULL = not asked yet.';
