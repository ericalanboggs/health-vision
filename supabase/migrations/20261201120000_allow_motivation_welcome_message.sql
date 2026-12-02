-- Let the Motivation Mode welcome be saved in sms_messages.
--
-- send-motivation-welcome logs sent_by_type = 'motivation_welcome', which this check rejected,
-- so the welcome was never recorded and its "already sent" check never found it. App messages
-- are now saved before they're sent, so without this, app users wouldn't get the welcome.
--
-- Apply BEFORE deploying the functions that use the new _shared/sms.ts.

BEGIN;

ALTER TABLE public.sms_messages DROP CONSTRAINT IF EXISTS sms_messages_sent_by_type_check;
ALTER TABLE public.sms_messages ADD CONSTRAINT sms_messages_sent_by_type_check
  CHECK (sent_by_type IN (
    'admin', 'system', 'coach', 'synthesis',
    'trial_reminder', 'trial_drip', 'challenge_completion',
    'onboarding_sms_day_2', 'onboarding_sms_day_3', 'onboarding_sms_day_4',
    'onboarding_sms_day_5', 'onboarding_sms_day_6', 'onboarding_sms_day_7',
    'confidence_check', 'motivation_welcome'
  ));

COMMIT;
