-- Custom SQL migration file, put your code below! --
-- 1.15.0, kept#624: a print of several labels to a location's label webhook, 0189's table.
-- A row is one request, worked off by the `label-print` job (kept_system):
--   - kept_app: members who may print (`labels.use`, as writable_location_ids()) create a job for
--     a location, as themselves (and, with a token, as that token); everyone who sees the
--     location reads its jobs. They change only the columns the worker records an outcome in,
--     and only their own jobs: the worker re-assumes its creator's scope to send, mark printed
--     and audit each target, and writes that target's outcome in the same transaction.
--   - kept_system: the job reads the row and marks it running, failed or done; it never creates
--     or deletes one. The deleting is the location's (cascade).
-- The row holds ids and outcomes only: no address, secret, payload or receiver answer.
-- src/label-webhook/print-many.test.ts tests them; test/leak.test.ts lists the table.
ALTER TABLE public.label_print_jobs ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE public.label_print_jobs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY owner_all ON public.label_print_jobs FOR ALL TO kept_owner USING (true)
  WITH CHECK (true);
--> statement-breakpoint
REVOKE UPDATE ON public.label_print_jobs FROM kept_app, kept_system;
--> statement-breakpoint
REVOKE INSERT, DELETE ON public.label_print_jobs FROM kept_system;
--> statement-breakpoint
REVOKE DELETE, TRUNCATE ON public.label_print_jobs FROM kept_app;
--> statement-breakpoint
CREATE POLICY app_select ON public.label_print_jobs FOR SELECT TO kept_app
  USING (location_id IN (SELECT kept.visible_location_ids()));
--> statement-breakpoint
CREATE POLICY app_insert ON public.label_print_jobs FOR INSERT TO kept_app
  WITH CHECK (location_id IN (SELECT kept.writable_location_ids())
              AND created_by = (SELECT kept.current_user_id())
              AND token_id IS NOT DISTINCT FROM (SELECT kept.current_token_id())
              AND (status = 'queued' OR (status = 'done' AND total = 0)));
--> statement-breakpoint
CREATE POLICY app_update ON public.label_print_jobs FOR UPDATE TO kept_app
  USING (created_by = (SELECT kept.current_user_id())
         AND location_id IN (SELECT kept.writable_location_ids()))
  WITH CHECK (created_by = (SELECT kept.current_user_id())
              AND token_id IS NOT DISTINCT FROM (SELECT kept.current_token_id()));
--> statement-breakpoint
-- Only what the worker records; never the location, the creator, the token or the test flag.
GRANT UPDATE (status, targets, error, started_at, finished_at, updated_at)
  ON public.label_print_jobs TO kept_app;
--> statement-breakpoint
CREATE POLICY system_select ON public.label_print_jobs FOR SELECT TO kept_system USING (true);
--> statement-breakpoint
CREATE POLICY system_update ON public.label_print_jobs FOR UPDATE TO kept_system
  USING (true) WITH CHECK (true);
--> statement-breakpoint
GRANT UPDATE (status, targets, error, started_at, finished_at, updated_at)
  ON public.label_print_jobs TO kept_system;
--> statement-breakpoint
COMMENT ON POLICY system_select ON public.label_print_jobs IS
  'the label-print job (kept#624) reads the job it works off, whatever location it is in';
--> statement-breakpoint
COMMENT ON POLICY system_update ON public.label_print_jobs IS
  'the label-print job (kept#624) marks a job running, done or failed, and a target skipped';
