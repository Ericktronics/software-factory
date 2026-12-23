// Turns the text of a request file into a job. Starts nothing.
import { initialState, setPlan } from "../lib/board.ts";
import { defaults } from "../lib/target.ts";
import type { Config, Delivery, Job, PlannedTask } from "../lib/types.ts";

// A plan written in advance spares the factory its own planning session. It is validated here,
// so a bad one fails before any container or volume exists.
function parsePlan(json: string) {
  const tasks: PlannedTask[] = JSON.parse(json);
  setPlan(
    initialState({ request: "", agents: 1, budgetUsd: 0, maxAttempts: 1 }),
    tasks,
  );
  return tasks;
}

// The most tasks that sit at the same dependency depth, which is how many can be built at once.
export function planWidth(tasks: PlannedTask[]) {
  const depth = new Map<string, number>();
  for (const task of tasks) {
    depth.set(
      task.id,
      1 + Math.max(0, ...(task.after ?? []).map((id) => depth.get(id) ?? 0)),
    );
  }
  const levels = [...depth.values()];
  return Math.max(
    ...levels.map((level) => levels.filter((other) => other === level).length),
  );
}

// Two is the floor because nobody reviews their own work.
function sizeFor(settings: Config, tasks?: PlannedTask[]) {
  if (!tasks) return settings.agents;
  return Math.min(settings.maxAutoAgents, Math.max(2, planWidth(tasks)));
}

export const DELIVERIES: readonly string[] = ["none", "branch", "pr", "merge"];

const isDelivery = (value: string): value is Delivery =>
  DELIVERIES.includes(value);

// Optional "key: value" header lines, the request in plain words, then an optional plan.
// The project's own limits apply when they are given.
export function parseRequest(text: string, settings: Config = defaults()): Job {
  let agents: number | "auto" = settings.agents;
  let budgetUsd = settings.budgetUsd;
  let deliver = "none";
  let model: string | undefined;
  const lines = text.replace(/\r/g, "").split("\n");
  while (lines.length) {
    const header = /^(agents|budget|deliver|model):\s*(\S+)\s*$/.exec(
      lines[0] ?? "",
    );
    if (!header) break;
    const [, key, value = ""] = header;
    if (key === "agents") agents = value === "auto" ? value : Number(value);
    if (key === "budget") budgetUsd = Number(value);
    if (key === "deliver") deliver = value;
    if (key === "model") model = value;
    lines.shift();
  }
  const [body, plan, ...extra] = lines.join("\n").split(/^--- plan ---$/m);
  if (extra.length)
    throw new Error("the request file may contain only one plan");
  const request = (body ?? "").trim();
  if (!request) throw new Error("the request file has no request text");
  const tasks = plan === undefined ? undefined : parsePlan(plan);
  const count = agents === "auto" ? sizeFor(settings, tasks) : agents;
  if (!Number.isInteger(count) || count < 1 || count > settings.maxAgents) {
    throw new Error(`agents must be "auto" or 1-${settings.maxAgents}`);
  }
  if (model && !/^claude-[a-z0-9-]+$/.test(model)) {
    throw new Error("model must be a Claude model id");
  }
  if (!(budgetUsd > 0))
    throw new Error("budget must be a positive number of US dollars");
  if (!isDelivery(deliver)) {
    throw new Error('deliver must be "none", "branch", "pr" or "merge"');
  }
  return {
    agents: count,
    budgetUsd,
    deliver,
    request,
    ...(model && { model }),
    ...(tasks && { tasks }),
  };
}

export const publishes = (deliver: string) => ["pr", "merge"].includes(deliver);
