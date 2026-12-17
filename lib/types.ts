// Shapes shared by the host, the agents and the board they all write to.
export type TaskState =
  "open" | "claimed" | "review" | "reviewing" | "done" | "failed";
export type Role = "plan" | "work" | "review";

// A task as written in a plan, before the board has accepted it.
export interface PlannedTask {
  id: string;
  title: string;
  description: string;
  after?: string[];
}

export interface Task extends PlannedTask {
  after: string[];
  state: TaskState;
  author: string | null;
  attempts: number;
  feedback: string[];
  summary: string | null;
}

export type Claim = { allotUsd: number } & (
  { role: "plan"; task: null } | { role: "work" | "review"; task: string }
);

export interface Message {
  n: number;
  at: string;
  from: string;
  to: string;
  type: string;
  text: string;
}

export interface RunSeed {
  request: string;
  agents: number;
  budgetUsd: number;
  maxAttempts: number;
}

export interface State {
  request: string;
  budgetUsd: number;
  maxAttempts: number;
  expectedAgents: number;
  spentUsd: number;
  seq: number;
  planned: boolean;
  planAttempts: number;
  tasks: Task[];
  claims: Record<string, Claim>;
  locks: Record<string, string>;
  agents: Record<string, number>;
  cursors: Record<string, number>;
}

export type Say = (
  from: string,
  text: string,
  to?: string,
  type?: string,
) => void;

export interface Config {
  model: string;
  agents: number;
  maxAgents: number;
  maxAutoAgents: number;
  agentNames: string[];
  budgetUsd: number;
  sessionBudgetUsd: number;
  sessionTimeoutMinutes: number;
  maxAttempts: number;
  // `clean` removes the volume of a collected run once it is this many days old.
  retentionDays: number;
  // Commands that must pass, run from the repository root. Every project defines its own.
  gates: string[];
  // Directories the finished result must contain.
  layout: string[];
  // Extra environment for agent containers. Throwaway values only, never secrets.
  env: Record<string, string>;
}

export type Delivery = "none" | "branch" | "pr" | "merge";

export interface Job {
  agents: number;
  budgetUsd: number;
  deliver: Delivery;
  model?: string;
  request: string;
  tasks?: PlannedTask[];
}
