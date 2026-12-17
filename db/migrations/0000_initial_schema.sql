CREATE TABLE "agents" (
	"run_id" text NOT NULL,
	"name" text NOT NULL,
	"token_hash" text,
	"last_heartbeat_at" timestamp with time zone,
	"message_cursor" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agents_run_id_name_pk" PRIMARY KEY("run_id","name"),
	CONSTRAINT "agents_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "agents_name_check" CHECK ("agents"."name" ~ '^[a-z][a-z0-9-]*$')
);
--> statement-breakpoint
CREATE TABLE "claims" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "claims_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" text NOT NULL,
	"agent" text NOT NULL,
	"role" text NOT NULL,
	"task_id" text,
	"allot_usd" numeric(10, 4) NOT NULL,
	"cost_usd" numeric(10, 4),
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "claims_role_check" CHECK ("claims"."role" in ('plan', 'work', 'review')),
	CONSTRAINT "claims_allot_usd_check" CHECK ("claims"."allot_usd" >= 0),
	CONSTRAINT "claims_cost_usd_check" CHECK ("claims"."cost_usd" >= 0),
	CONSTRAINT "claims_task_role_check" CHECK (("claims"."role" = 'plan') = ("claims"."task_id" is null)),
	CONSTRAINT "claims_cost_when_ended_check" CHECK ("claims"."ended_at" is not null or "claims"."cost_usd" is null)
);
--> statement-breakpoint
CREATE TABLE "file_locks" (
	"run_id" text NOT NULL,
	"path" text NOT NULL,
	"agent" text NOT NULL,
	"locked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "file_locks_run_id_path_pk" PRIMARY KEY("run_id","path"),
	CONSTRAINT "file_locks_path_check" CHECK ("file_locks"."path" <> '')
);
--> statement-breakpoint
CREATE TABLE "merge_queue" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "merge_queue_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" text NOT NULL,
	"task_id" text NOT NULL,
	"approved_by" text NOT NULL,
	"head_sha" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"result_sha" text,
	"error" text,
	"enqueued_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	CONSTRAINT "merge_queue_head_sha_check" CHECK ("merge_queue"."head_sha" ~ '^[0-9a-f]{40}$'),
	CONSTRAINT "merge_queue_status_check" CHECK ("merge_queue"."status" in ('queued', 'merging', 'merged', 'conflict', 'failed')),
	CONSTRAINT "merge_queue_result_sha_check" CHECK ("merge_queue"."result_sha" ~ '^[0-9a-f]{40}$'),
	CONSTRAINT "merge_queue_merged_check" CHECK (("merge_queue"."status" = 'merged') = ("merge_queue"."result_sha" is not null))
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"run_id" text NOT NULL,
	"n" bigint NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"sender" text NOT NULL,
	"recipient" text DEFAULT 'all' NOT NULL,
	"type" text DEFAULT 'update' NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "messages_run_id_n_pk" PRIMARY KEY("run_id","n"),
	CONSTRAINT "messages_n_check" CHECK ("messages"."n" > 0),
	CONSTRAINT "messages_sender_check" CHECK ("messages"."sender" <> ''),
	CONSTRAINT "messages_recipient_check" CHECK ("messages"."recipient" <> ''),
	CONSTRAINT "messages_type_check" CHECK ("messages"."type" <> '')
);
--> statement-breakpoint
CREATE TABLE "requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"target_source" text NOT NULL,
	"body" text NOT NULL,
	"agents" integer,
	"budget_usd" numeric(10, 2) NOT NULL,
	"deliver" text DEFAULT 'none' NOT NULL,
	"model" text,
	"plan" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "requests_target_source_check" CHECK ("requests"."target_source" <> ''),
	CONSTRAINT "requests_body_check" CHECK (btrim("requests"."body") <> ''),
	CONSTRAINT "requests_agents_check" CHECK ("requests"."agents" between 1 and 14),
	CONSTRAINT "requests_budget_usd_check" CHECK ("requests"."budget_usd" > 0),
	CONSTRAINT "requests_deliver_check" CHECK ("requests"."deliver" in ('none', 'branch', 'pr', 'merge')),
	CONSTRAINT "requests_plan_check" CHECK ("requests"."plan" is null or jsonb_typeof("requests"."plan") = 'array')
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" text PRIMARY KEY NOT NULL,
	"request_id" uuid NOT NULL,
	"base_sha" text NOT NULL,
	"base_branch" text NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"expected_agents" integer NOT NULL,
	"budget_usd" numeric(10, 2) NOT NULL,
	"spent_usd" numeric(10, 4) DEFAULT '0' NOT NULL,
	"max_attempts" integer NOT NULL,
	"planned" boolean DEFAULT false NOT NULL,
	"plan_attempts" integer DEFAULT 0 NOT NULL,
	"message_seq" bigint DEFAULT 0 NOT NULL,
	"settings" jsonb NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runs_id_check" CHECK ("runs"."id" ~ '^[0-9]{14}$'),
	CONSTRAINT "runs_base_sha_check" CHECK ("runs"."base_sha" ~ '^[0-9a-f]{40}$'),
	CONSTRAINT "runs_status_check" CHECK ("runs"."status" in ('starting', 'planning', 'running', 'success', 'incomplete', 'planning-failed', 'stopped-early', 'failed')),
	CONSTRAINT "runs_expected_agents_check" CHECK ("runs"."expected_agents" between 1 and 14),
	CONSTRAINT "runs_budget_usd_check" CHECK ("runs"."budget_usd" > 0),
	CONSTRAINT "runs_spent_usd_check" CHECK ("runs"."spent_usd" >= 0),
	CONSTRAINT "runs_max_attempts_check" CHECK ("runs"."max_attempts" > 0),
	CONSTRAINT "runs_settings_check" CHECK (jsonb_typeof("runs"."settings") = 'object'),
	CONSTRAINT "runs_finished_check" CHECK (("runs"."status" in ('starting', 'planning', 'running')) = ("runs"."finished_at" is null))
);
--> statement-breakpoint
CREATE TABLE "task_dependencies" (
	"run_id" text NOT NULL,
	"task_id" text NOT NULL,
	"after_id" text NOT NULL,
	CONSTRAINT "task_dependencies_run_id_task_id_after_id_pk" PRIMARY KEY("run_id","task_id","after_id"),
	CONSTRAINT "task_dependencies_check" CHECK ("task_dependencies"."task_id" <> "task_dependencies"."after_id")
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"run_id" text NOT NULL,
	"id" text NOT NULL,
	"position" integer NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"author" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"feedback" text[] DEFAULT '{}' NOT NULL,
	"summary" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tasks_run_id_id_pk" PRIMARY KEY("run_id","id"),
	CONSTRAINT "tasks_run_id_position_key" UNIQUE("run_id","position"),
	CONSTRAINT "tasks_id_check" CHECK ("tasks"."id" ~ '^[a-z0-9-]{1,40}$'),
	CONSTRAINT "tasks_position_check" CHECK ("tasks"."position" >= 0),
	CONSTRAINT "tasks_title_check" CHECK ("tasks"."title" <> ''),
	CONSTRAINT "tasks_description_check" CHECK ("tasks"."description" <> ''),
	CONSTRAINT "tasks_state_check" CHECK ("tasks"."state" in ('open', 'claimed', 'review', 'reviewing', 'done', 'failed', 'conflict')),
	CONSTRAINT "tasks_attempts_check" CHECK ("tasks"."attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "transcript_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "transcript_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" text NOT NULL,
	"agent" text NOT NULL,
	"claim_id" bigint,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"event" jsonb NOT NULL,
	CONSTRAINT "transcript_events_kind_check" CHECK ("transcript_events"."kind" <> ''),
	CONSTRAINT "transcript_events_event_check" CHECK (jsonb_typeof("transcript_events"."event") = 'object')
);
--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_run_id_agent_fkey" FOREIGN KEY ("run_id","agent") REFERENCES "public"."agents"("run_id","name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_run_id_task_id_fkey" FOREIGN KEY ("run_id","task_id") REFERENCES "public"."tasks"("run_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_locks" ADD CONSTRAINT "file_locks_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_locks" ADD CONSTRAINT "file_locks_run_id_agent_fkey" FOREIGN KEY ("run_id","agent") REFERENCES "public"."agents"("run_id","name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merge_queue" ADD CONSTRAINT "merge_queue_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merge_queue" ADD CONSTRAINT "merge_queue_run_id_task_id_fkey" FOREIGN KEY ("run_id","task_id") REFERENCES "public"."tasks"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "merge_queue" ADD CONSTRAINT "merge_queue_run_id_approved_by_fkey" FOREIGN KEY ("run_id","approved_by") REFERENCES "public"."agents"("run_id","name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_request_id_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."requests"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_run_id_task_id_fkey" FOREIGN KEY ("run_id","task_id") REFERENCES "public"."tasks"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_dependencies" ADD CONSTRAINT "task_dependencies_run_id_after_id_fkey" FOREIGN KEY ("run_id","after_id") REFERENCES "public"."tasks"("run_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_run_id_author_fkey" FOREIGN KEY ("run_id","author") REFERENCES "public"."agents"("run_id","name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcript_events" ADD CONSTRAINT "transcript_events_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcript_events" ADD CONSTRAINT "transcript_events_claim_id_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transcript_events" ADD CONSTRAINT "transcript_events_run_id_agent_fkey" FOREIGN KEY ("run_id","agent") REFERENCES "public"."agents"("run_id","name") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "claims_one_open_per_agent" ON "claims" USING btree ("run_id","agent") WHERE "claims"."ended_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "claims_one_open_plan" ON "claims" USING btree ("run_id") WHERE "claims"."role" = 'plan' and "claims"."ended_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "claims_one_open_per_task" ON "claims" USING btree ("run_id","task_id") WHERE "claims"."ended_at" is null and "claims"."task_id" is not null;--> statement-breakpoint
CREATE INDEX "file_locks_by_agent" ON "file_locks" USING btree ("run_id","agent");--> statement-breakpoint
CREATE UNIQUE INDEX "merge_queue_one_open_per_task" ON "merge_queue" USING btree ("run_id","task_id") WHERE "merge_queue"."status" in ('queued', 'merging');--> statement-breakpoint
CREATE UNIQUE INDEX "merge_queue_one_merging" ON "merge_queue" USING btree ("run_id") WHERE "merge_queue"."status" = 'merging';--> statement-breakpoint
CREATE INDEX "merge_queue_waiting" ON "merge_queue" USING btree ("run_id","id") WHERE "merge_queue"."status" = 'queued';--> statement-breakpoint
CREATE INDEX "runs_request" ON "runs" USING btree ("request_id");--> statement-breakpoint
CREATE INDEX "runs_finished" ON "runs" USING btree ("finished_at") WHERE "runs"."finished_at" is not null;--> statement-breakpoint
CREATE INDEX "tasks_by_state" ON "tasks" USING btree ("run_id","state");--> statement-breakpoint
CREATE INDEX "transcript_events_by_run" ON "transcript_events" USING btree ("run_id","id");--> statement-breakpoint
CREATE INDEX "transcript_events_by_claim" ON "transcript_events" USING btree ("claim_id","id") WHERE "transcript_events"."claim_id" is not null;