// The smaller commands: check, status, clean and watch.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { psqlArgs } from "../lib/dblog.ts";
import {
  defaults,
  describeTarget,
  factoryRoot,
  loadProjectConfig,
  loadRunTarget,
  runDir,
} from "../lib/target.ts";
import { docker, once } from "./docker.ts";
import { inboxDir, nextRequest, processedDir, takeRequest } from "./inbox.ts";
import { parseRequest } from "./request.ts";
import { run, type Flags } from "./run.ts";
import { assertRunId, runStartedAt } from "./run-id.ts";

// Validates a request file against the target's own settings, without starting anything.
export function check(file: string | undefined, spec: string | undefined) {
  if (!file) throw new Error("usage: check <request.txt> --target <url|path>");
  const found = describeTarget(spec);
  const settings = loadProjectConfig(found.dir, found.base);
  const job = parseRequest(fs.readFileSync(file, "utf8"), settings);
  console.log(
    JSON.stringify(
      { ...job, tasks: job.tasks?.map((t) => t.id), base: found.base },
      null,
      2,
    ),
  );
}

export function status(id: string | undefined) {
  assertRunId(id);
  loadRunTarget(id);
  console.log(
    once(id, ["sh", "-c", "bus status; echo; bus log"], {}, [
      "-e",
      "FACTORY_AGENT=host",
    ]),
  );
}

// Run volumes pile up. Remove the ones of runs that are old enough and whose result is safe in
// runs/<id>/result.bundle, then purge the same runs from the database when it is running.
// A run that was never collected keeps its volume, because that volume is the only copy of its work.
export function clean(daysArg: string | undefined) {
  const days =
    daysArg === undefined ? defaults().retentionDays : Number(daysArg);
  if (!Number.isFinite(days) || days < 0)
    throw new Error("--days must be a number of days, 0 or more");
  const cutoff = Date.now() - days * 86_400_000;
  const names = docker(["volume", "ls", "--quiet"]).split("\n");
  for (const name of names) {
    const match = /^factory-(\d{14})(-config)?$/.exec(name);
    if (!match?.[1]) continue;
    const [, id] = match;
    if (runStartedAt(id) > cutoff) continue;
    if (!fs.existsSync(path.join(runDir(id), "result.bundle"))) {
      console.log(
        `kept ${name}: run ${id} was not collected (node factory.ts collect ${id})`,
      );
      continue;
    }
    try {
      docker(["volume", "rm", name], { stdio: "ignore" });
      console.log(`removed ${name}`);
    } catch {
      console.log(`kept ${name}: still in use`);
    }
  }
  const composeFile = path.join(factoryRoot, "compose.yaml");
  const up = spawnSync("docker", [
    "compose",
    "-f",
    composeFile,
    "exec",
    "-T",
    "db",
    "true",
  ]);
  if (up.status !== 0)
    return console.log("database is not running: nothing purged there");
  console.log(
    "database: " +
      docker([
        ...psqlArgs(composeFile),
        "--quiet",
        "--tuples-only",
        "-c",
        `select runs_deleted || ' runs and ' || requests_deleted || ' requests purged' from purge_runs(make_interval(days => ${Math.floor(days)}))`,
      ]).trim(),
  );
}

// Polls instead of using fs.watch, so a file is only picked up once it has stopped changing.
export async function watch(flags: Flags) {
  fs.mkdirSync(processedDir, { recursive: true });
  console.log(`watching ${inboxDir}/*.txt`);
  for (;;) {
    const ready = nextRequest();
    if (ready) {
      const taken = takeRequest(ready);
      try {
        await run(taken, flags);
      } catch (error) {
        console.error(
          `${ready}: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}
