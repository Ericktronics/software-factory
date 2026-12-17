-- 0001 is an empty placeholder that was already applied, so these live here. Never edit it.

-- A task may depend only on tasks before it in plan order, which also rules out cycles.
-- shortcut: checked when a dependency row is written, not when a task's position changes; positions are fixed once planned.
CREATE FUNCTION task_dependencies_earlier_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM tasks t
    JOIN tasks a ON a.run_id = t.run_id
    WHERE t.run_id = NEW.run_id AND t.id = NEW.task_id AND a.id = NEW.after_id
      AND a.position < t.position
  ) THEN
    RAISE EXCEPTION 'task % may depend only on earlier tasks, not on %', NEW.task_id, NEW.after_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER task_dependencies_earlier_only
  BEFORE INSERT OR UPDATE ON task_dependencies
  FOR EACH ROW EXECUTE FUNCTION task_dependencies_earlier_only();
--> statement-breakpoint
-- Deletes finished runs older than the interval, and requests older than the interval that never
-- got a run. Every table cascades from runs. Unfinished runs are never touched.
CREATE FUNCTION purge_runs(older_than interval) RETURNS TABLE (runs_deleted integer, requests_deleted integer)
LANGUAGE plpgsql AS $$
DECLARE r integer; q integer;
BEGIN
  DELETE FROM runs WHERE finished_at IS NOT NULL AND finished_at < now() - older_than;
  GET DIAGNOSTICS r = ROW_COUNT;
  DELETE FROM requests rq
    WHERE rq.created_at < now() - older_than
      AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.request_id = rq.id);
  GET DIAGNOSTICS q = ROW_COUNT;
  RETURN QUERY SELECT r, q;
END $$;
