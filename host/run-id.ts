// Run ids are UTC timestamps, such as 20260101120000.
import fs from "node:fs";
import path from "node:path";
import { runDir } from "../lib/target.ts";

export function assertRunId(id: string | undefined): asserts id is string {
  if (!/^\d{14}$/.test(id ?? ""))
    throw new Error("expected a run id, such as 20260101120000");
}

// Run ids are UTC timestamps. mkdir is atomic, so runs started in the same second, even from
// separate processes, each get their own id and never share a volume or a folder.
export function claimRunId(now = Date.now()) {
  fs.mkdirSync(path.dirname(runDir("x")), { recursive: true });
  for (let at = now; ; at += 1000) {
    const id = new Date(at).toISOString().replace(/\D/g, "").slice(0, 14);
    try {
      fs.mkdirSync(runDir(id));
      return id;
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
    }
  }
}

export const runStartedAt = (id: string) =>
  Date.UTC(
    Number(id.slice(0, 4)),
    Number(id.slice(4, 6)) - 1,
    Number(id.slice(6, 8)),
    Number(id.slice(8, 10)),
    Number(id.slice(10, 12)),
    Number(id.slice(12, 14)),
  );
