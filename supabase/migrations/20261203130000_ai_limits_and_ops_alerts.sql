-- AI limits and OpenAI failure alerts.
--
-- 1. ai_chat_usage: per-member daily count of ai-chat calls (the one AI endpoint the web and the
--    iOS app call directly). ai-chat refuses calls over the limit (AI_CHAT_DAILY_LIMIT, default 50).
-- 2. ops_alerts: remembers which operational alerts are active, so openai-health-check emails
--    once when OpenAI starts failing (and once when it recovers), not every hour.
--
-- Only the service role touches these tables (RLS on, no policies).
-- Apply BEFORE deploying ai-chat and openai-health-check.

CREATE TABLE IF NOT EXISTS public.ai_chat_usage (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
ALTER TABLE public.ai_chat_usage ENABLE ROW LEVEL SECURITY;

-- Counts this call and says whether it's within the limit, in one atomic step.
CREATE OR REPLACE FUNCTION public.bump_ai_chat_usage(p_user_id UUID, p_limit INTEGER)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_calls INTEGER;
BEGIN
  INSERT INTO public.ai_chat_usage (user_id, day, calls)
  VALUES (p_user_id, (now() AT TIME ZONE 'UTC')::date, 1)
  ON CONFLICT (user_id, day) DO UPDATE SET calls = public.ai_chat_usage.calls + 1
  RETURNING calls INTO v_calls;
  RETURN v_calls <= p_limit;
END;
$$;
REVOKE ALL ON FUNCTION public.bump_ai_chat_usage(UUID, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.bump_ai_chat_usage(UUID, INTEGER) TO service_role;

CREATE TABLE IF NOT EXISTS public.ops_alerts (
  key TEXT PRIMARY KEY,
  failing BOOLEAN NOT NULL DEFAULT false,
  detail TEXT,
  changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.ops_alerts ENABLE ROW LEVEL SECURITY;
