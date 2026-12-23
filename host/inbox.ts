// The folder that `watch` and the UI read dropped request files from.
import fs from "node:fs";
import path from "node:path";
import { factoryRoot } from "../lib/target.ts";

export const inboxDir = path.join(factoryRoot, "inbox");
export const processedDir = path.join(inboxDir, "processed");

// The oldest-named .txt that has stopped changing, so a half-written file is never read.
export function nextRequest() {
  return fs
    .readdirSync(inboxDir)
    .sort()
    .find(
      (name) =>
        name.endsWith(".txt") &&
        Date.now() - fs.statSync(path.join(inboxDir, name)).mtimeMs > 3000,
    );
}

// Moved before it is used, so a request that fails is not retried forever and billed again.
export function takeRequest(name: string) {
  fs.mkdirSync(processedDir, { recursive: true });
  const taken = path.join(processedDir, `${Date.now()}-${name}`);
  fs.renameSync(path.join(inboxDir, name), taken);
  return taken;
}
