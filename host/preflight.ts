// What a job needs from the machine, checked before it starts.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { baseBranchOf, loadProjectConfig } from "../lib/target.ts";
import { AUTH, IMAGE, loadEnv } from "./env.ts";
import { inboxDir } from "./inbox.ts";
import { publishes } from "./request.ts";

// The project's settings at the commit a new run would start from.
export const projectSettings = (root: string) =>
  loadProjectConfig(root, gitIn(root, "rev-parse", "HEAD"));

// What one job needs from the machine. `needs` says whether a check matters for that job.
export interface Plan {
  fake: boolean;
  deliver: string;
}

export interface Check {
  label: string;
  ok: boolean;
  fix: string;
  // A key in the UI that fixes it, shown beside the row.
  key?: { key: string; action: string };
  needs: (plan: Plan) => boolean;
}

const always = () => true;

export const succeeds = (cmd: string, args: string[]) =>
  spawnSync(cmd, args, { stdio: "ignore", timeout: 8000 }).status === 0;

export const gitIn = (dir: string, ...args: string[]) =>
  spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout.trim();

// The folder the UI watches for dropped requests. Made if it is missing, as `watch` does.
function inboxReady() {
  try {
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.accessSync(inboxDir, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function preflight(root: string): Check[] {
  const git = (...args: string[]) => gitIn(root, ...args);
  const hasEnv = loadEnv();
  const check = (
    label: string,
    ok: boolean,
    fix: string,
    needs: Check["needs"] = always,
    key?: Check["key"],
  ): Check => ({ label, ok, fix, needs, ...(key && { key }) });
  const needsGithub = (p: Plan) => !p.fake && publishes(p.deliver);
  return [
    check(
      "Node 24+",
      Number(process.versions.node.split(".")[0]) >= 24,
      "Install Node 24 or newer (nvm install 24).",
    ),
    check(
      "git repository",
      succeeds("git", ["-C", root, "rev-parse", "HEAD"]),
      "Run from a git checkout with at least one commit.",
    ),
    check(
      "inbox folder",
      inboxReady(),
      "inbox/ is watched for .txt requests: create it and make it writable (mkdir -p inbox).",
    ),
    check(
      "target settings",
      (() => {
        try {
          projectSettings(root);
          return true;
        } catch {
          return false;
        }
      })(),
      "Create settings/<folder>-<hash>.json in the factory, with at least the gates (or run init).",
    ),
    check(
      "docker running",
      succeeds("docker", ["info"]),
      "Install Docker and start it (Docker Desktop).",
    ),
    check(
      "image built",
      succeeds("docker", ["image", "inspect", IMAGE]),
      "Press b to build the image.",
      always,
      { key: "b", action: "build image" },
    ),
    check(".env", hasEnv, "Run: cp .env.example .env", (p) => !p.fake),
    check(
      "API key or token",
      AUTH.some((name) => Boolean(process.env[name])),
      "Set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN in .env (a token: claude setup-token).",
      (p) => !p.fake,
    ),
    check(
      "gh installed",
      succeeds("gh", ["--version"]),
      "Install the GitHub CLI (brew install gh).",
      needsGithub,
    ),
    check(
      "gh logged in",
      succeeds("gh", ["auth", "status"]),
      "Press g to run gh auth login.",
      needsGithub,
      { key: "g", action: "gh login" },
    ),
    check(
      "base branch clean and synced",
      git("status", "--porcelain") === "" &&
        git("rev-parse", "HEAD") ===
          git("rev-parse", `origin/${baseBranchOf(root)}`),
      "For deliver: merge, check out the base branch, commit or stash changes, then git pull.",
      (p) => !p.fake && p.deliver === "merge",
    ),
  ];
}

export const missing = (checks: Check[], plan: Plan) =>
  checks.filter((c) => !c.ok && c.needs(plan));
