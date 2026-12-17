// Source of truth for the factory database. `npm run db:generate` turns changes here into SQL
// migrations under db/migrations/. Triggers and functions cannot be declared here: they live in
// hand-written custom migrations (see db/migrations/*_triggers_and_purge.sql).
// Shapes follow lib/types.ts. A message's "from" and "to" are sender and recipient, and a task's
// "after" list is the task_dependencies table.
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const at = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const sha = (name: string) => text(name);

// What was asked for: one row per request file.
export const requests = pgTable(
  "requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    targetSource: text("target_source").notNull(),
    body: text("body").notNull(),
    // null means "auto"
    agents: integer("agents"),
    budgetUsd: numeric("budget_usd", { precision: 10, scale: 2 }).notNull(),
    deliver: text("deliver").notNull().default("none"),
    model: text("model"),
    plan: jsonb("plan"),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("requests_target_source_check", sql`${t.targetSource} <> ''`),
    check("requests_body_check", sql`btrim(${t.body}) <> ''`),
    check("requests_agents_check", sql`${t.agents} between 1 and 14`),
    check("requests_budget_usd_check", sql`${t.budgetUsd} > 0`),
    check(
      "requests_deliver_check",
      sql`${t.deliver} in ('none', 'branch', 'pr', 'merge')`,
    ),
    check(
      "requests_plan_check",
      sql`${t.plan} is null or jsonb_typeof(${t.plan}) = 'array'`,
    ),
  ],
);

// One attempt at a request. The id is the timestamp the host gives it, as on disk.
export const runs = pgTable(
  "runs",
  {
    id: text("id").primaryKey(),
    requestId: uuid("request_id")
      .notNull()
      .references(() => requests.id),
    baseSha: sha("base_sha").notNull(),
    baseBranch: text("base_branch").notNull(),
    status: text("status").notNull().default("starting"),
    expectedAgents: integer("expected_agents").notNull(),
    budgetUsd: numeric("budget_usd", { precision: 10, scale: 2 }).notNull(),
    spentUsd: numeric("spent_usd", { precision: 10, scale: 4 }).notNull().default("0"),
    maxAttempts: integer("max_attempts").notNull(),
    planned: boolean("planned").notNull().default(false),
    planAttempts: integer("plan_attempts").notNull().default(0),
    // Last message number handed out, so numbers stay gapless and ordered within a run.
    messageSeq: bigint("message_seq", { mode: "number" }).notNull().default(0),
    // The merged settings the run used: the factory defaults laid over .factory/config.json.
    settings: jsonb("settings").notNull(),
    startedAt: at("started_at").notNull().defaultNow(),
    finishedAt: at("finished_at"),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("runs_id_check", sql`${t.id} ~ '^[0-9]{14}$'`),
    check("runs_base_sha_check", sql`${t.baseSha} ~ '^[0-9a-f]{40}$'`),
    check(
      "runs_status_check",
      sql`${t.status} in ('starting', 'planning', 'running', 'success', 'incomplete', 'planning-failed', 'stopped-early', 'failed')`,
    ),
    check("runs_expected_agents_check", sql`${t.expectedAgents} between 1 and 14`),
    check("runs_budget_usd_check", sql`${t.budgetUsd} > 0`),
    check("runs_spent_usd_check", sql`${t.spentUsd} >= 0`),
    check("runs_max_attempts_check", sql`${t.maxAttempts} > 0`),
    check("runs_settings_check", sql`jsonb_typeof(${t.settings}) = 'object'`),
    check(
      "runs_finished_check",
      sql`(${t.status} in ('starting', 'planning', 'running')) = (${t.finishedAt} is null)`,
    ),
    index("runs_request").on(t.requestId),
    index("runs_finished").on(t.finishedAt).where(sql`${t.finishedAt} is not null`),
  ],
);

// An engineer in a run. last_heartbeat_at replaces the board's "agents" timestamps: a claim whose
// agent has been silent for too long is released. Only a hash of the agent's token is stored.
export const agents = pgTable(
  "agents",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").unique(),
    lastHeartbeatAt: at("last_heartbeat_at"),
    // Highest message number this agent has read (the board's "cursors").
    messageCursor: bigint("message_cursor", { mode: "number" }).notNull().default(0),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.name] }),
    check("agents_name_check", sql`${t.name} ~ '^[a-z][a-z0-9-]*$'`),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    id: text("id").notNull(),
    // Plan order. A task may depend only on tasks before it, which rules out cycles.
    position: integer("position").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull(),
    // conflict: a rebase or merge conflict was found. The task goes back to its author, who
    // resolves it and submits again. The other states are the ones of lib/types.ts.
    state: text("state").notNull().default("open"),
    author: text("author"),
    attempts: integer("attempts").notNull().default(0),
    feedback: text("feedback").array().notNull().default(sql`'{}'`),
    summary: text("summary"),
    createdAt: at("created_at").notNull().defaultNow(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.id] }),
    unique("tasks_run_id_position_key").on(t.runId, t.position),
    foreignKey({
      columns: [t.runId, t.author],
      foreignColumns: [agents.runId, agents.name],
      name: "tasks_run_id_author_fkey",
    }),
    check("tasks_id_check", sql`${t.id} ~ '^[a-z0-9-]{1,40}$'`),
    check("tasks_position_check", sql`${t.position} >= 0`),
    check("tasks_title_check", sql`${t.title} <> ''`),
    check("tasks_description_check", sql`${t.description} <> ''`),
    check(
      "tasks_state_check",
      sql`${t.state} in ('open', 'claimed', 'review', 'reviewing', 'done', 'failed', 'conflict')`,
    ),
    check("tasks_attempts_check", sql`${t.attempts} >= 0`),
    index("tasks_by_state").on(t.runId, t.state),
  ],
);

export const taskDependencies = pgTable(
  "task_dependencies",
  {
    runId: text("run_id").notNull(),
    taskId: text("task_id").notNull(),
    afterId: text("after_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.taskId, t.afterId] }),
    foreignKey({
      columns: [t.runId, t.taskId],
      foreignColumns: [tasks.runId, tasks.id],
      name: "task_dependencies_run_id_task_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.runId, t.afterId],
      foreignColumns: [tasks.runId, tasks.id],
      name: "task_dependencies_run_id_after_id_fkey",
    }).onDelete("cascade"),
    check("task_dependencies_check", sql`${t.taskId} <> ${t.afterId}`),
  ],
);

// A session of work handed to an agent: planning, building a task or reviewing one.
// A finished claim stays as history. cost_usd stays null when the cost is unknown, and the
// budget is then charged the allotment.
export const claims = pgTable(
  "claims",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    agent: text("agent").notNull(),
    role: text("role").notNull(),
    taskId: text("task_id"),
    allotUsd: numeric("allot_usd", { precision: 10, scale: 4 }).notNull(),
    costUsd: numeric("cost_usd", { precision: 10, scale: 4 }),
    claimedAt: at("claimed_at").notNull().defaultNow(),
    endedAt: at("ended_at"),
  },
  (t) => [
    foreignKey({
      columns: [t.runId, t.agent],
      foreignColumns: [agents.runId, agents.name],
      name: "claims_run_id_agent_fkey",
    }),
    foreignKey({
      columns: [t.runId, t.taskId],
      foreignColumns: [tasks.runId, tasks.id],
      name: "claims_run_id_task_id_fkey",
    }),
    check("claims_role_check", sql`${t.role} in ('plan', 'work', 'review')`),
    check("claims_allot_usd_check", sql`${t.allotUsd} >= 0`),
    check("claims_cost_usd_check", sql`${t.costUsd} >= 0`),
    check("claims_task_role_check", sql`(${t.role} = 'plan') = (${t.taskId} is null)`),
    check(
      "claims_cost_when_ended_check",
      sql`${t.endedAt} is not null or ${t.costUsd} is null`,
    ),
    uniqueIndex("claims_one_open_per_agent")
      .on(t.runId, t.agent)
      .where(sql`${t.endedAt} is null`),
    uniqueIndex("claims_one_open_plan")
      .on(t.runId)
      .where(sql`${t.role} = 'plan' and ${t.endedAt} is null`),
    uniqueIndex("claims_one_open_per_task")
      .on(t.runId, t.taskId)
      .where(sql`${t.endedAt} is null and ${t.taskId} is not null`),
  ],
);

// A file an agent is editing. Two agents cannot hold the same path.
export const fileLocks = pgTable(
  "file_locks",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    agent: text("agent").notNull(),
    lockedAt: at("locked_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.path] }),
    foreignKey({
      columns: [t.runId, t.agent],
      foreignColumns: [agents.runId, agents.name],
      name: "file_locks_run_id_agent_fkey",
    }),
    check("file_locks_path_check", sql`${t.path} <> ''`),
    index("file_locks_by_agent").on(t.runId, t.agent),
  ],
);

export const messages = pgTable(
  "messages",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    n: bigint("n", { mode: "number" }).notNull(),
    at: at("at").notNull().defaultNow(),
    sender: text("sender").notNull(),
    recipient: text("recipient").notNull().default("all"),
    type: text("type").notNull().default("update"),
    body: text("body").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.n] }),
    check("messages_n_check", sql`${t.n} > 0`),
    check("messages_sender_check", sql`${t.sender} <> ''`),
    check("messages_recipient_check", sql`${t.recipient} <> ''`),
    check("messages_type_check", sql`${t.type} <> ''`),
  ],
);

// Approved tasks waiting to be merged into the integration branch, one at a time per run.
export const mergeQueue = pgTable(
  "merge_queue",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    taskId: text("task_id").notNull(),
    approvedBy: text("approved_by").notNull(),
    headSha: sha("head_sha").notNull(),
    status: text("status").notNull().default("queued"),
    resultSha: sha("result_sha"),
    error: text("error"),
    enqueuedAt: at("enqueued_at").notNull().defaultNow(),
    startedAt: at("started_at"),
    finishedAt: at("finished_at"),
  },
  (t) => [
    foreignKey({
      columns: [t.runId, t.taskId],
      foreignColumns: [tasks.runId, tasks.id],
      name: "merge_queue_run_id_task_id_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.runId, t.approvedBy],
      foreignColumns: [agents.runId, agents.name],
      name: "merge_queue_run_id_approved_by_fkey",
    }),
    check("merge_queue_head_sha_check", sql`${t.headSha} ~ '^[0-9a-f]{40}$'`),
    check(
      "merge_queue_status_check",
      sql`${t.status} in ('queued', 'merging', 'merged', 'conflict', 'failed')`,
    ),
    check("merge_queue_result_sha_check", sql`${t.resultSha} ~ '^[0-9a-f]{40}$'`),
    check(
      "merge_queue_merged_check",
      sql`(${t.status} = 'merged') = (${t.resultSha} is not null)`,
    ),
    uniqueIndex("merge_queue_one_open_per_task")
      .on(t.runId, t.taskId)
      .where(sql`${t.status} in ('queued', 'merging')`),
    uniqueIndex("merge_queue_one_merging")
      .on(t.runId)
      .where(sql`${t.status} = 'merging'`),
    index("merge_queue_waiting")
      .on(t.runId, t.id)
      .where(sql`${t.status} = 'queued'`),
  ],
);

// Everything Claude printed during a session, one row per stream-json event. The event is kept
// as it came, so nothing about its shape is decided here.
export const transcriptEvents = pgTable(
  "transcript_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    agent: text("agent").notNull(),
    claimId: bigint("claim_id", { mode: "number" }).references(() => claims.id, {
      onDelete: "cascade",
    }),
    at: at("at").notNull().defaultNow(),
    kind: text("kind").notNull(),
    event: jsonb("event").notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.runId, t.agent],
      foreignColumns: [agents.runId, agents.name],
      name: "transcript_events_run_id_agent_fkey",
    }),
    check("transcript_events_kind_check", sql`${t.kind} <> ''`),
    check("transcript_events_event_check", sql`jsonb_typeof(${t.event}) = 'object'`),
    index("transcript_events_by_run").on(t.runId, t.id),
    index("transcript_events_by_claim")
      .on(t.claimId, t.id)
      .where(sql`${t.claimId} is not null`),
  ],
);
