// Mirrors a run's board into Postgres, from the host. Agents never touch the database: they have
// no route to it and no credentials. A failure here only prints a warning, it never stops a run.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { outcome } from "./board.ts";
import type { Config, Delivery, Message, State } from "./types.ts";

export interface RunInfo {
  id: string;
  source: string;
  base: string;
  baseBranch: string;
  settings: Config;
  agents: number;
  deliver: Delivery;
  model?: string | undefined;
  plan?: unknown;
  names: string[];
  requestId: string;
}

// Messages are appended line by line, so the last line may be cut off: it is dropped.
export function parseMessages(jsonl: string): Message[] {
  return jsonl.split("\n").flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as Message] : [];
    } catch {
      return [];
    }
  });
}

// What one sync sends. `final` closes the run: status and finished_at are set together, as the
// runs_finished_check constraint requires, and every open claim is ended.
export function toPayload(
  info: RunInfo,
  state: State,
  messages: Message[],
  final: boolean,
) {
  const claims = final
    ? []
    : Object.entries(state.claims).map(([agent, c]) => ({
        agent,
        role: c.role,
        task_id: c.task,
        allot_usd: c.allotUsd,
      }));
  const names = new Set([
    ...info.names,
    ...Object.keys(state.agents),
    ...Object.keys(state.cursors),
    ...Object.keys(state.locks).map((p) => state.locks[p]!),
    ...state.tasks.flatMap((t) => (t.author ? [t.author] : [])),
    ...Object.keys(state.claims),
  ]);
  return {
    request: {
      id: info.requestId,
      source: info.source,
      body: state.request,
      agents: info.agents,
      budget: state.budgetUsd,
      deliver: info.deliver,
      model: info.model ?? null,
      plan: info.plan ?? null,
    },
    run: {
      id: info.id,
      base: info.base,
      branch: info.baseBranch,
      status: final
        ? (outcome(state) ?? "stopped-early")
        : state.planned
          ? "running"
          : "planning",
      finished: final,
      expected: state.expectedAgents,
      budget: state.budgetUsd,
      spent: state.spentUsd,
      max_attempts: state.maxAttempts,
      planned: state.planned,
      plan_attempts: state.planAttempts,
      seq: state.seq,
      settings: info.settings,
    },
    agents: [...names].map((name) => ({
      name,
      beat: state.agents[name]
        ? new Date(state.agents[name]).toISOString()
        : null,
      cursor: state.cursors[name] ?? 0,
    })),
    tasks: state.tasks.map((t, position) => ({
      id: t.id,
      position,
      title: t.title,
      description: t.description,
      state: t.state,
      author: t.author,
      attempts: t.attempts,
      feedback: t.feedback,
      summary: t.summary,
      after: t.after,
    })),
    claims,
    locks: Object.entries(state.locks).map(([path, agent]) => ({
      path,
      agent,
    })),
    messages: messages.map((m) => ({
      n: m.n,
      at: m.at,
      sender: m.from,
      recipient: m.to,
      type: m.type,
      body: m.text,
    })),
  };
}

// The payload goes in as one dollar-quoted literal with a random tag, so no agent-written text
// is ever spliced into SQL. NUL is removed because jsonb cannot hold it.
export function toSql(payload: unknown) {
  const json = JSON.stringify(payload, (_k, v) =>
    typeof v === "string" ? v.replaceAll("\0", "") : v,
  );
  const tag = `p${randomBytes(8).toString("hex")}`;
  return `begin;
create temp table p on commit drop as select $${tag}$${json}$${tag}$::jsonb as j;
insert into requests (id, target_source, body, agents, budget_usd, deliver, model, plan)
  select (j->'request'->>'id')::uuid, j->'request'->>'source', j->'request'->>'body',
         (j->'request'->>'agents')::int, (j->'request'->>'budget')::numeric,
         j->'request'->>'deliver', j->'request'->>'model', nullif(j->'request'->'plan', 'null'::jsonb)
  from p on conflict (id) do nothing;
insert into runs (id, request_id, base_sha, base_branch, status, expected_agents, budget_usd,
                  spent_usd, max_attempts, planned, plan_attempts, message_seq, settings, finished_at)
  select j->'run'->>'id', (j->'request'->>'id')::uuid, j->'run'->>'base', j->'run'->>'branch',
         j->'run'->>'status', (j->'run'->>'expected')::int, (j->'run'->>'budget')::numeric,
         (j->'run'->>'spent')::numeric, (j->'run'->>'max_attempts')::int,
         (j->'run'->>'planned')::boolean, (j->'run'->>'plan_attempts')::int,
         (j->'run'->>'seq')::bigint, j->'run'->'settings',
         case when (j->'run'->>'finished')::boolean then now() end
  from p
  on conflict (id) do update set status = excluded.status, spent_usd = excluded.spent_usd,
    planned = excluded.planned, plan_attempts = excluded.plan_attempts,
    message_seq = excluded.message_seq, finished_at = excluded.finished_at, updated_at = now();
insert into agents (run_id, name, last_heartbeat_at, message_cursor)
  select j->'run'->>'id', a.name, a.beat, a.cursor
  from p, jsonb_to_recordset(j->'agents') as a(name text, beat timestamptz, cursor bigint)
  on conflict (run_id, name) do update
    set last_heartbeat_at = excluded.last_heartbeat_at, message_cursor = excluded.message_cursor;
insert into tasks (run_id, id, position, title, description, state, author, attempts, feedback, summary)
  select j->'run'->>'id', t.id, t.position, t.title, t.description, t.state, t.author, t.attempts,
         array(select jsonb_array_elements_text(t.feedback)), t.summary
  from p, jsonb_to_recordset(j->'tasks')
    as t(id text, position int, title text, description text, state text, author text,
         attempts int, feedback jsonb, summary text)
  on conflict (run_id, id) do update set state = excluded.state, author = excluded.author,
    attempts = excluded.attempts, feedback = excluded.feedback, summary = excluded.summary,
    title = excluded.title, description = excluded.description, updated_at = now();
insert into task_dependencies (run_id, task_id, after_id)
  select j->'run'->>'id', t.id, d
  from p, jsonb_to_recordset(j->'tasks') as t(id text, after jsonb),
       jsonb_array_elements_text(t.after) as d
  on conflict do nothing;
update claims set ended_at = now()
  where run_id = (select j->'run'->>'id' from p) and ended_at is null
    and not exists (select 1 from p, jsonb_to_recordset(j->'claims') as c(agent text, task_id text)
                    where c.agent = claims.agent and c.task_id is not distinct from claims.task_id);
insert into claims (run_id, agent, role, task_id, allot_usd)
  select j->'run'->>'id', c.agent, c.role, c.task_id, c.allot_usd
  from p, jsonb_to_recordset(j->'claims') as c(agent text, role text, task_id text, allot_usd numeric)
  where not exists (select 1 from claims o where o.run_id = j->'run'->>'id' and o.agent = c.agent
                    and o.ended_at is null and o.task_id is not distinct from c.task_id);
delete from file_locks
  where run_id = (select j->'run'->>'id' from p)
    and path not in (select l.path from p, jsonb_to_recordset(j->'locks') as l(path text));
insert into file_locks (run_id, path, agent)
  select j->'run'->>'id', l.path, l.agent
  from p, jsonb_to_recordset(j->'locks') as l(path text, agent text)
  on conflict (run_id, path) do update set agent = excluded.agent;
insert into messages (run_id, n, at, sender, recipient, type, body)
  select j->'run'->>'id', m.n, m.at, m.sender, m.recipient, m.type, m.body
  from p, jsonb_to_recordset(j->'messages')
    as m(n bigint, at timestamptz, sender text, recipient text, type text, body text)
  on conflict (run_id, n) do nothing;
commit;
`;
}

// The log file only exists once the first message is posted.
function readLog(read: (file: "messages.jsonl") => string) {
  try {
    return read("messages.jsonl");
  } catch {
    return "";
  }
}

export function newRequestId() {
  return randomUUID();
}

// psql in the database container, as the factory user. Callers add their own flags.
export const psqlArgs = (composeFile: string) => [
  "compose",
  "-f",
  composeFile,
  "exec",
  "-T",
  "db",
  "psql",
  "-U",
  "factory",
  "-d",
  "factory",
];

// `read` returns a file of the run volume. The caller picks how: an exec into a running agent
// while the run is live, a throwaway container once it has ended. The write goes to Postgres
// through `docker compose exec`. Returns whether the sync worked.
export function syncRun(
  info: RunInfo,
  read: (file: "state.json" | "messages.jsonl") => string,
  composeFile: string,
  final: boolean,
  warn: (message: string) => void,
) {
  try {
    const state: State = JSON.parse(read("state.json"));
    const sql = toSql(
      toPayload(info, state, parseMessages(readLog(read)), final),
    );
    execFileSync(
      "docker",
      [...psqlArgs(composeFile), "-q", "-v", "ON_ERROR_STOP=1"],
      { input: sql, stdio: ["pipe", "ignore", "pipe"], timeout: 30_000 },
    );
    return true;
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    warn(
      text.split("\n").find((l) => /ERROR|not running|No such/.test(l)) ??
        text.split("\n")[0]!,
    );
    return false;
  }
}
