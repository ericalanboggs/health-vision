-- Close "service role" policies that were never restricted to the service role.
--
-- Each policy below was written as FOR ALL USING (true) WITH CHECK (true) with no TO clause,
-- so it applies to every role, including `anon`. Anyone holding the public anon key (shipped
-- in the web and iOS apps) could read, insert, update and delete every row in these tables.
-- Verified 2026-11-29: anon reads returned rows from user_resources (855), sms_reflection_sessions
-- (142), motivation_content_queue (83), weekly_reflections (36), phone_verifications (35) and others.
--
-- The policies are unnecessary: the service role bypasses RLS, so edge functions keep working.
-- Every client path (web app, coach app, user app) is covered by the per-user and admin
-- policies already on these tables, which this migration leaves alone.

DROP POLICY IF EXISTS "Service role can manage all pending clarifications" ON sms_pending_clarification;
DROP POLICY IF EXISTS "Service role can manage all backup sessions" ON sms_backup_sessions;
DROP POLICY IF EXISTS "Service role can manage all backup plan logs" ON backup_plan_log;
DROP POLICY IF EXISTS "Service role full access" ON user_resources;
DROP POLICY IF EXISTS "Service role can manage all phone verifications" ON phone_verifications;
DROP POLICY IF EXISTS "Service role can manage all reflection sessions" ON sms_reflection_sessions;
DROP POLICY IF EXISTS "Service role can manage all reflections" ON weekly_reflections;
DROP POLICY IF EXISTS "Service role full access on add habit sessions" ON sms_add_habit_sessions;
DROP POLICY IF EXISTS "Service role can manage all motivation content" ON motivation_content_queue;
DROP POLICY IF EXISTS "Service role can manage all motivation checkins" ON motivation_checkins;
DROP POLICY IF EXISTS "Service role can manage all motivation checkin sessions" ON sms_motivation_checkin_sessions;
DROP POLICY IF EXISTS "Service role full access on manage habit sessions" ON sms_manage_habit_sessions;
DROP POLICY IF EXISTS "Service role has full access to pilot_invites" ON pilot_invites;
