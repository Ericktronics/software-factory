// Claude Code hooks: deliver peer messages mid-session and stop two agents editing one file.
import fs from "node:fs";
import path from "node:path";
import { lockFiles } from "../lib/board.ts";
import { required } from "../lib/env.ts";
import { board, format, unread } from "./bus.ts";

const agent = required("FACTORY_AGENT");
const repo = required("FACTORY_REPO");

interface HookInput {
  hook_event_name: string;
  tool_input?: { file_path?: string; notebook_path?: string };
}
const input: HookInput = JSON.parse(fs.readFileSync(0, "utf8"));
const reply = (output: Record<string, string>) =>
  console.log(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: input.hook_event_name, ...output },
    }),
  );

if (input.hook_event_name === "PreToolUse") {
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  // The board and the hub repository are the factory's, not the task's. A guard against mistakes,
  // not a boundary: an agent with a shell can still reach them (see docs/design.md, hub service).
  if (target && path.resolve(repo, target).startsWith("/run/factory/")) {
    reply({
      permissionDecision: "deny",
      permissionDecisionReason:
        "/run/factory is the factory's board and hub. Use the bus command, and edit files in your repository only.",
    });
    process.exit(0);
  }
  const file = target && path.relative(repo, path.resolve(repo, target));
  if (file && !file.startsWith("..")) {
    const taken = board().transaction((state, say) => {
      const held = lockFiles(state, agent, [file]);
      const [holder] = held;
      if (holder)
        say(
          agent,
          `blocked on ${file}, held by ${holder.owner}`,
          "all",
          "conflict",
        );
      return held;
    });
    const [holder] = taken;
    if (holder) {
      reply({
        permissionDecision: "deny",
        permissionDecisionReason:
          `${file} is being edited by ${holder.owner}. Message them with ` +
          `"bus post --to ${holder.owner}", then work on something else or run "bus wait". ` +
          "If you cannot continue, end your session and the task will be retried.",
      });
    }
  }
} else {
  const news = unread(agent);
  if (news.length) {
    reply({
      additionalContext: `New messages from your team:\n${news.map(format).join("\n")}`,
    });
  }
}
