// What the host reads from its environment and from factory/.env.
import fs from "node:fs";
import path from "node:path";
import { factoryRoot } from "../lib/target.ts";

// Overridable, so that a change to the factory can be rehearsed without touching the live image.
export const IMAGE = process.env.FACTORY_IMAGE || "software-factory";

export const AUTH = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];

// Loads factory/.env when there is one, and says whether there was.
export function loadEnv() {
  const file = path.join(factoryRoot, ".env");
  const found = fs.existsSync(file);
  if (found) process.loadEnvFile(file);
  return found;
}
