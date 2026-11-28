-- Reply buttons on in-app Summit messages.
--
-- A Summit message that asks a question ("Did you walk today?") can carry a set of reply
-- buttons for the iOS app: { "kind": "track_yes_no", "options": [{ "label": "Done", "value": "Y" }, ...] }.
-- Tapping a button sends `value` as an ordinary inbound message, so the existing reply
-- pipeline handles it unchanged. SMS users never see this column; their text already says
-- "Reply Y or N". Written only for messages delivered in-app (channel = 'app').

ALTER TABLE sms_messages
  ADD COLUMN IF NOT EXISTS quick_replies JSONB
  CHECK (quick_replies IS NULL OR jsonb_typeof(quick_replies) = 'object');

COMMENT ON COLUMN sms_messages.quick_replies IS
  'In-app reply buttons: { kind, options: [{ label, value }] }. Tap sends value as an inbound message. App channel only.';
