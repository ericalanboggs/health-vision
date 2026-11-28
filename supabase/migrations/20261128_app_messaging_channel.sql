-- App messaging channel (2026-11-28)
--
-- Lets a user receive Summit's messages in the native iOS app (APNs push + in-app chat)
-- instead of SMS. ADDITIVE: every existing user stays on 'sms' and nothing changes for them.
--
--   profiles.messaging_channel  'sms' (default) | 'app'  — set by the user app on opt-in
--   sms_messages.channel        where a logged message actually went/came from
--   sms_reminders.channel       same, for the daily reminder log
--   user_push_tokens            APNs device tokens for the USER app (coach tokens stay in
--                               admin_push_tokens)
--
-- Routing lives in supabase/functions/_shared/sms.ts (sendSMS). App inbound arrives via the
-- `app-send-message` edge function, which hands off to twilio-webhook's normal routing.

-- 1. Per-user channel preference
ALTER TABLE profiles
  ADD COLUMN IF NOT EXISTS messaging_channel TEXT NOT NULL DEFAULT 'sms';

ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_messaging_channel_check;
ALTER TABLE profiles
  ADD CONSTRAINT profiles_messaging_channel_check CHECK (messaging_channel IN ('sms', 'app'));

-- 2. Channel on the message logs (existing rows are all SMS)
ALTER TABLE sms_messages
  ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'sms';
ALTER TABLE sms_messages DROP CONSTRAINT IF EXISTS sms_messages_channel_check;
ALTER TABLE sms_messages
  ADD CONSTRAINT sms_messages_channel_check CHECK (channel IN ('sms', 'app'));

ALTER TABLE sms_reminders
  ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT 'sms';
ALTER TABLE sms_reminders DROP CONSTRAINT IF EXISTS sms_reminders_channel_check;
ALTER TABLE sms_reminders
  ADD CONSTRAINT sms_reminders_channel_check CHECK (channel IN ('sms', 'app'));

-- 3. Users must not see internal-only rows (e.g. habit-sms-response's "[COACH FLAG] …"
--    escalation notes, twilio_status = 'internal') once the app reads its own thread.
DROP POLICY IF EXISTS "Users can read own sms_messages" ON sms_messages;
CREATE POLICY "Users can read own sms_messages"
  ON sms_messages FOR SELECT
  USING (auth.uid() = user_id AND COALESCE(twilio_status, '') <> 'internal');

-- 4. APNs device tokens for the user app
CREATE TABLE IF NOT EXISTS public.user_push_tokens (
  token        TEXT PRIMARY KEY,                 -- APNs device token (hex)
  user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  bundle_id    TEXT NOT NULL,                    -- APNs topic: the app's bundle id
  environment  TEXT NOT NULL DEFAULT 'production'
               CHECK (environment IN ('production', 'sandbox')),  -- Xcode debug = sandbox
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_push_tokens_user_id ON public.user_push_tokens(user_id);

ALTER TABLE public.user_push_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users manage own push tokens" ON public.user_push_tokens;
CREATE POLICY "Users manage own push tokens"
  ON public.user_push_tokens FOR ALL
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Service role full access to user_push_tokens" ON public.user_push_tokens;
CREATE POLICY "Service role full access to user_push_tokens"
  ON public.user_push_tokens FOR ALL
  USING (auth.role() = 'service_role')
  WITH CHECK (auth.role() = 'service_role');

GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_push_tokens TO authenticated;
GRANT ALL ON public.user_push_tokens TO service_role;
