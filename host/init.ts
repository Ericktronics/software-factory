// Drafts a target's settings with a read-only Claude session, and optionally tries the gates.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { INIT_PROMPT, parseDraft } from "../lib/init.ts";
import {
  defaults,
  mergeConfig,
  resolveTarget,
  settingsFile,
} from "../lib/target.ts";
import type { Config } from "../lib/types.ts";
import { cacheArgs, envArgs, LIMITS, SANDBOX } from "./docker.ts";
import { IMAGE } from "./env.ts";

// Runs the drafted gates once in the factory image, on the committed HEAD, with network.
function tryGates(dir: string, settings: Config) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "factory-try-"));
  try {
    execFileSync("git", [
      "-C",
      dir,
      "bundle",
      "create",
      "--quiet",
      path.join(tmp, "t.bundle"),
      "HEAD",
    ]);
    const script =
      'const {runGates}=await import("/opt/factory/agent/bus.ts");' +
      "for(const g of JSON.parse(process.env.FACTORY_TRY_GATES)){const t=Date.now();" +
      "const f=runGates([g]);" +
      'console.log((f?"FAIL ":"ok   ")+Math.round((Date.now()-t)/1000)+"s "+g);' +
      "if(f)console.log(f.output.slice(-800))}";
    console.log("\nrunning the gates in the image (committed HEAD only)...");
    spawnSync(
      "docker",
      [
        "run",
        "--rm",
        ...SANDBOX,
        ...LIMITS,
        "-v",
        `${tmp}:/in:ro`,
        ...cacheArgs(),
        ...envArgs(settings),
        "-e",
        `FACTORY_TRY_GATES=${JSON.stringify(settings.gates)}`,
        IMAGE,
        "sh",
        "-c",
        `git clone -q /in/t.bundle work && cd work && node --input-type=module -e '${script}'`,
      ],
      { stdio: "inherit" },
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Has Claude read the target and draft its settings. The draft is checked like a committed file,
// written to the factory's settings folder (git ignores it), and a person must review it: the gates decide what counts as passing.
export function init(spec: string | undefined, withTry: boolean) {
  const { dir } = resolveTarget(spec);
  const file = settingsFile(dir);
  if (fs.existsSync(file))
    throw new Error(
      `${file} already exists. Edit it by hand, or delete it to draft a new one`,
    );
  if (spawnSync("claude", ["--version"], { stdio: "ignore" }).status !== 0)
    throw new Error("init needs the claude CLI on the host (claude --version)");
  console.log(`asking Claude to read ${dir} (read-only tools, at most $1)...`);
  const reply = spawnSync(
    "claude",
    [
      "-p",
      INIT_PROMPT,
      "--model",
      "claude-sonnet-5-5",
      "--tools",
      "Read,Grep,Glob",
      "--allowedTools",
      "Read,Grep,Glob",
      "--strict-mcp-config",
      // The target may be an untrusted clone: do not load its .claude/ settings or hooks.
      "--setting-sources",
      "user",
      "--no-session-persistence",
      "--max-budget-usd",
      "1",
      "--output-format",
      "json",
    ],
    { cwd: dir, encoding: "utf8", maxBuffer: 50 * 1024 * 1024 },
  );
  if (reply.status !== 0)
    throw new Error(
      `claude failed: ${(reply.stderr || reply.stdout).slice(-500)}`,
    );
  const draft = parseDraft(String(JSON.parse(reply.stdout).result ?? ""));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(draft.config, null, 2)}\n`);
  console.log(`\nwrote ${file}\n\n${fs.readFileSync(file, "utf8")}`);
  if (draft.notes.length)
    console.log(`where each came from:\n- ${draft.notes.join("\n- ")}\n`);
  if (withTry) tryGates(dir, mergeConfig(defaults(), draft.config));
  console.log(
    "Read it. These commands decide what counts as passing, and they run in the containers.",
  );
}
