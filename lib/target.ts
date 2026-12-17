// Which repository a run works on, and the settings that repository carries with it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Config } from "./types.ts";

export const factoryRoot = path.dirname(import.meta.dirname);
export const PROJECT_CONFIG = ".factory/config.json";
// The factory's own, gitignored copy of a target's settings, named after the target's folder.
// FACTORY_SETTINGS_DIR moves it (the tests do).
export const settingsFile = (dir: string) =>
  path.join(
    process.env.FACTORY_SETTINGS_DIR ?? path.join(factoryRoot, "settings"),
    // The hash keeps two folders with the same name apart.
    `${path.basename(dir)}-${createHash("sha1").update(dir).digest("hex").slice(0, 8)}.json`,
  );
export const runDir = (id: string) => path.join(factoryRoot, "runs", id);

// What the factory itself ships: model, limits and agent names. A project cannot define gates here.
export const defaults = (): Config =>
  JSON.parse(fs.readFileSync(path.join(factoryRoot, "config.json"), "utf8"));

export interface RunTarget {
  // What the user gave: a URL or a path.
  source: string;
  // The local git checkout the run starts from and delivers into.
  dir: string;
  baseBranch: string;
  // The commit the run starts from. Project settings are read from this commit only.
  base: string;
}

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    maxBuffer: 200 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export const isUrl = (spec: string) =>
  /^(https?|ssh|git|file):\/\//.test(spec) || /^[\w.-]+@[\w.-]+:/.test(spec);

// A URL is cloned once into targets/ and brought up to date on every run.
// A path is used where it is, so a run starts from its committed HEAD.
export function resolveTarget(spec = process.env.FACTORY_TARGET): {
  source: string;
  dir: string;
} {
  if (!spec) {
    throw new Error(
      "no target repository: pass --target <url|path> or set FACTORY_TARGET",
    );
  }
  if (!isUrl(spec)) {
    const given = path.resolve(spec);
    if (!fs.existsSync(given)) throw new Error(`target ${spec} does not exist`);
    try {
      return { source: spec, dir: git(given, "rev-parse", "--show-toplevel") };
    } catch {
      throw new Error(`target ${spec} is not a git repository`);
    }
  }
  const name = (
    spec
      .replace(/\.git$/, "")
      .split(/[/:]/)
      .pop() ?? "repo"
  )
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-");
  const hash = createHash("sha1").update(spec).digest("hex").slice(0, 8);
  const dir = path.join(factoryRoot, "targets", `${name}-${hash}`);
  if (fs.existsSync(dir)) {
    git(dir, "fetch", "--quiet", "origin");
  } else {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    execFileSync("git", ["clone", "--quiet", "--", spec, dir], {
      stdio: ["ignore", "inherit", "inherit"],
    });
  }
  // Detached, so a later run follows the remote even when a branch was checked out in between.
  git(dir, "checkout", "--quiet", "--detach", "origin/HEAD");
  return { source: spec, dir };
}

// The branch a pull request goes to: what the remote calls its default, else "main".
export function baseBranchOf(dir: string) {
  try {
    return git(
      dir,
      "symbolic-ref",
      "--short",
      "refs/remotes/origin/HEAD",
    ).replace(/^origin\//, "");
  } catch {
    return "main";
  }
}

export const describeTarget = (spec?: string): RunTarget => {
  const { source, dir } = resolveTarget(spec);
  return {
    source,
    dir,
    baseBranch: baseBranchOf(dir),
    base: git(dir, "rev-parse", "HEAD"),
  };
};

const NUMBER_KEYS = [
  "agents",
  "maxAgents",
  "maxAutoAgents",
  "budgetUsd",
  "sessionBudgetUsd",
  "sessionTimeoutMinutes",
  "maxAttempts",
] as const;
const PROJECT_KEYS = new Set<string>([
  ...NUMBER_KEYS,
  "model",
  "gates",
  "layout",
  "env",
]);
const LAYOUT_DIR = /^(?!.*(^|\/)\.\.(\/|$))[\w.-]+(\/[\w.-]+)*$/;
// The factory sets these itself. A project must not be able to replace or leak them.
const RESERVED_ENV = /^(FACTORY_|ANTHROPIC_|CLAUDE_)/;

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string" && v.trim());

// Checks a project's settings and lays them over the factory defaults. Unknown keys are errors,
// so a misspelt limit never silently falls back to the default.
export function mergeConfig(base: Config, project: unknown): Config {
  if (!project || typeof project !== "object" || Array.isArray(project))
    throw new Error(`${PROJECT_CONFIG} must be a JSON object`);
  const given = project as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (!PROJECT_KEYS.has(key))
      throw new Error(`${PROJECT_CONFIG}: unknown setting "${key}"`);
  }
  const merged: Config = { ...base };
  for (const key of NUMBER_KEYS) {
    const value = given[key];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
      throw new Error(`${PROJECT_CONFIG}: ${key} must be a positive number`);
    merged[key] = value;
  }
  if (given.model !== undefined) {
    if (
      typeof given.model !== "string" ||
      !/^claude-[a-z0-9-]+$/.test(given.model)
    )
      throw new Error(`${PROJECT_CONFIG}: model must be a Claude model id`);
    merged.model = given.model;
  }
  if (!isStringList(given.gates) || !given.gates.length)
    throw new Error(
      `${PROJECT_CONFIG}: "gates" must list at least one command. Without gates nothing is checked`,
    );
  merged.gates = given.gates;
  if (given.layout !== undefined) {
    if (
      !isStringList(given.layout) ||
      !given.layout.every((d) => LAYOUT_DIR.test(d))
    )
      throw new Error(
        `${PROJECT_CONFIG}: layout must list relative directories inside the repository`,
      );
    merged.layout = given.layout;
  }
  if (given.env !== undefined) {
    const env = given.env;
    if (
      !env ||
      typeof env !== "object" ||
      Array.isArray(env) ||
      Object.entries(env).some(
        ([name, value]) =>
          !/^[A-Z_][A-Z0-9_]*$/.test(name) ||
          RESERVED_ENV.test(name) ||
          typeof value !== "string",
      )
    )
      throw new Error(
        `${PROJECT_CONFIG}: env must map plain names to strings, and may not use FACTORY_, ANTHROPIC_ or CLAUDE_ names`,
      );
    merged.env = env as Record<string, string>;
  }
  if (merged.maxAgents > merged.agentNames.length)
    throw new Error(
      `${PROJECT_CONFIG}: maxAgents is at most ${merged.agentNames.length}`,
    );
  if (
    merged.maxAutoAgents > merged.maxAgents ||
    merged.agents > merged.maxAgents
  )
    throw new Error(
      `${PROJECT_CONFIG}: agents and maxAutoAgents may not exceed maxAgents`,
    );
  return merged;
}

// Reads the project's settings from the factory's settings folder, which no agent can reach, else
// from the commit the run starts from. Never from the working tree and never from an agent's
// branch: an agent must not be able to weaken its own gates.
export function loadProjectConfig(dir: string, base: string): Config {
  const own = settingsFile(dir);
  let text: string;
  if (fs.existsSync(own)) text = fs.readFileSync(own, "utf8");
  else {
    try {
      text = git(dir, "show", `${base}:${PROJECT_CONFIG}`);
    } catch {
      throw new Error(
        `no settings for this target: create ${own}, or commit ${PROJECT_CONFIG} (commit ${base.slice(0, 7)} has none)`,
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${PROJECT_CONFIG} is not valid JSON: ${error instanceof Error ? error.message : error}`,
    );
  }
  return mergeConfig(defaults(), parsed);
}

// Every command that works on an existing run finds its repository here, not in the shell's cwd.
export function saveRunTarget(id: string, target: RunTarget) {
  fs.mkdirSync(runDir(id), { recursive: true });
  fs.writeFileSync(
    path.join(runDir(id), "target.json"),
    JSON.stringify(target, null, 2),
  );
}

export function loadRunTarget(id: string): RunTarget {
  const file = path.join(runDir(id), "target.json");
  if (!fs.existsSync(file))
    throw new Error(
      `run ${id} has no target.json, so its repository is unknown`,
    );
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
