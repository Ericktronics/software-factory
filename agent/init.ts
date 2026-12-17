// Seeds the run volume: a bare hub repository from a git bundle on stdin, plus an empty board.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { initialState, openBoard, setPlan } from "../lib/board.ts";
import { required } from "../lib/env.ts";
import type { PlannedTask, RunSeed } from "../lib/types.ts";

const dir = required("FACTORY_DIR");
const hub = path.join(dir, "hub.git");
const bundle = path.join(dir, "base.bundle");
fs.writeFileSync(bundle, fs.readFileSync(0));
execFileSync("git", [
  "init",
  "--quiet",
  "--bare",
  "--initial-branch=integration",
  hub,
]);
execFileSync("git", [
  "-C",
  hub,
  "fetch",
  "--quiet",
  bundle,
  "HEAD:refs/heads/integration",
]);
const run: RunSeed & { tasks?: PlannedTask[] } = JSON.parse(
  required("FACTORY_RUN"),
);
const state = initialState(run);
if (run.tasks) setPlan(state, run.tasks);
openBoard(dir).write(state);
