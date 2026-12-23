// Brings a run's result back to the target repository: local branch, pull request, merge.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ATTRIBUTION } from "../lib/attribution.ts";
import { renderPr, SECRET } from "../lib/pr.ts";
import {
  factoryRoot,
  loadRunTarget,
  runDir,
  type RunTarget,
} from "../lib/target.ts";
import type { State } from "../lib/types.ts";
import { dockerBytes, offline, once } from "./docker.ts";
import { git } from "./git.ts";
import { assertRunId } from "./run-id.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A run starts from HEAD, so a merging run must start from exactly what is already on main.
// Anything else in HEAD would reach main without anyone having asked for it.
export function assertOnBase({ dir, baseBranch }: RunTarget) {
  git(dir, "fetch", "--quiet", "origin", baseBranch);
  if (
    git(dir, "status", "--porcelain", "--untracked-files=no").trim() ||
    git(dir, "rev-parse", "HEAD") !==
      git(dir, "rev-parse", `origin/${baseBranch}`)
  ) {
    throw new Error(
      `deliver: merge needs a clean checkout of "${baseBranch}" that matches origin/${baseBranch}`,
    );
  }
}

// The repository's own CI sees a different machine than the factory does, so wait for it too.
// Waiting on "any check" is not enough: a third-party check can pass before CI has even started.
// So wait for the workflow runs of exactly this commit, then for whatever else is attached.
export async function waitForChecks(
  dir: string,
  url: string,
  sha: string,
  { attempts = 60, delayMs = 5000 } = {},
) {
  if (!fs.existsSync(path.join(dir, ".github", "workflows"))) return;
  const passes = (args: string[]) =>
    spawnSync("gh", args, { cwd: dir, stdio: "inherit" }).status === 0;
  const listRuns = (): { databaseId: number }[] =>
    JSON.parse(
      spawnSync(
        "gh",
        [
          "run",
          "list",
          "--commit",
          sha,
          "--event",
          "pull_request",
          "--json",
          "databaseId",
        ],
        { cwd: dir, encoding: "utf8" },
      ).stdout || "[]",
    );
  let runs = listRuns();
  for (let attempt = 1; !runs.length; attempt += 1) {
    if (attempt >= attempts)
      throw new Error(`not merged: CI never started for ${url}`);
    await sleep(delayMs);
    runs = listRuns();
  }
  const green =
    runs.every((run) =>
      passes(["run", "watch", String(run.databaseId), "--exit-status"]),
    ) && passes(["pr", "checks", url, "--watch", "--fail-fast"]);
  if (!green) throw new Error(`not merged: CI did not pass for ${url}`);
}

// Merges exactly the commit that passed the gates, then brings the checkout up to date.
export async function merge(target: RunTarget, id: string, url: string) {
  const { dir, baseBranch } = target;
  const head = git(dir, "rev-parse", `factory/${id}`).trim();
  await waitForChecks(dir, url, head);
  execFileSync(
    "gh",
    ["pr", "merge", url, "--merge", "--match-head-commit", head],
    { cwd: dir, stdio: "inherit" },
  );
  // A URL target sits on a detached HEAD and is brought up to date by the next run.
  if (git(dir, "branch", "--show-current").trim() === baseBranch)
    git(dir, "pull", "--quiet", "--ff-only", "origin", baseBranch);
  console.log(`merged into ${baseBranch}: ${url}`);
}

// Copies the integration branch into a new local branch. Nothing is pushed or merged.
export function collect(id: string | undefined) {
  assertRunId(id);
  const { dir } = loadRunTarget(id);
  const bundle = path.join(runDir(id), "result.bundle");
  const data = dockerBytes(
    offline(id, [
      "git",
      "-C",
      "/run/factory/hub.git",
      "bundle",
      "create",
      "-",
      "integration",
    ]),
  );
  fs.mkdirSync(runDir(id), { recursive: true });
  fs.writeFileSync(bundle, data);
  git(dir, "fetch", "--quiet", bundle, "integration");
  if (ATTRIBUTION.test(git(dir, "log", "--format=%B", "HEAD..FETCH_HEAD"))) {
    throw new Error(
      "refusing to create the branch: a commit has a Co-Authored-By or attribution line",
    );
  }
  git(dir, "branch", `factory/${id}`, "FETCH_HEAD");
  console.log(`created local branch factory/${id}`);
}

// Publishes a successful run as a pull request. Only the run's own branch is ever pushed.
export function openPr(id: string | undefined) {
  assertRunId(id);
  const found = loadRunTarget(id);
  const { dir, baseBranch } = found;
  const reportFile = path.join(runDir(id), "report.md");
  const passed =
    fs.existsSync(reportFile) &&
    fs
      .readFileSync(reportFile, "utf8")
      .startsWith("# Factory run: success, gates passed");
  if (!passed)
    throw new Error(
      `run ${id} has not finished successfully, so no pull request`,
    );

  const branch = `factory/${id}`;
  if (!git(dir, "branch", "--list", branch).trim()) collect(id);
  git(dir, "fetch", "--quiet", "origin", baseBranch);
  const changes = git(
    dir,
    "log",
    "-p",
    "--format=%B",
    `origin/${baseBranch}..${branch}`,
  );

  const state: State = JSON.parse(once(id, ["cat", "/run/factory/state.json"]));
  // The project's own template, from the commit the run started on, else the factory's.
  let template: string;
  try {
    template = git(
      dir,
      "show",
      `${found.base}:.github/pull_request_template.md`,
    );
  } catch {
    template = fs.readFileSync(
      path.join(factoryRoot, "templates", "pull_request_template.md"),
      "utf8",
    );
  }
  const { title, body } = renderPr(template, state, id);
  if (SECRET.test(changes) || SECRET.test(body)) {
    throw new Error(
      "refusing to publish: the changes contain what looks like an Anthropic credential",
    );
  }
  const bodyFile = path.join(runDir(id), "pr.md");
  fs.writeFileSync(bodyFile, body);

  git(
    dir,
    "push",
    "--quiet",
    "origin",
    `refs/heads/${branch}:refs/heads/${branch}`,
  );
  const url = execFileSync(
    "gh",
    [
      "pr",
      "create",
      "--base",
      baseBranch,
      "--head",
      branch,
      "--title",
      title,
      "--body-file",
      bodyFile,
    ],
    { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
  ).trim();
  console.log(url);
  return url;
}
