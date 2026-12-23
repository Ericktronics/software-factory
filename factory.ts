// Host side of the factory: turns a plain text request into a run of agent containers.
// This file only reads the command line. The work is in host/.
import { parseArgs } from "node:util";
import { resolveTarget, settingsFile } from "./lib/target.ts";
import { check, clean, status, watch } from "./host/commands.ts";
import { collect, openPr } from "./host/deliver.ts";
import { build } from "./host/docker.ts";
import { init } from "./host/init.ts";
import { chain } from "./host/run.ts";

if (process.argv[1] === import.meta.filename) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      fake: { type: "boolean" },
      target: { type: "string" },
      days: { type: "string" },
      try: { type: "boolean" },
    },
  });
  const [name = "", ...rest] = positionals;
  const [argument] = rest;
  const commands: Record<string, () => unknown> = {
    build,
    run: async () => {
      process.exitCode = await chain(rest, values);
    },
    watch: () => watch(values),
    start: async () => (await import("./tui.ts")).start(values.target),
    clean: () => clean(values.days),
    check: () => check(argument, values.target),
    settings: () => console.log(settingsFile(resolveTarget(values.target).dir)),
    init: () => init(values.target, Boolean(values.try)),
    status: () => status(argument),
    collect: () => collect(argument),
    pr: () => openPr(argument),
  };
  try {
    if (!Object.hasOwn(commands, name))
      throw new Error(`commands: ${Object.keys(commands).join(", ")}`);
    await commands[name]?.();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
