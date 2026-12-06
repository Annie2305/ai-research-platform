-- Ticket 28: interruption and cancellation across Python execution (AC-16, AR-6.5b).
-- worker_lost_at: a job-worker found that the job-worker which sent this execution stopped (its lease on the job
--   expired). Recorded before anything else, so a retry after a failed commit still ends it `worker_lost`.
-- cleanup_pending_at: the execution was sent to the Sandbox Manager and its DELETE isn't confirmed yet. Set with the
--   terminal status, cleared once the manager confirms the DELETE (204, or 404: nothing left); later passes retry it.
ALTER TABLE sandbox_executions ADD COLUMN worker_lost_at timestamptz;
ALTER TABLE sandbox_executions ADD COLUMN cleanup_pending_at timestamptz;
CREATE INDEX sandbox_executions_cleanup_pending ON sandbox_executions(cleanup_pending_at) WHERE cleanup_pending_at IS NOT NULL;
