import { execFileSync } from "node:child_process";

export const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    maxBuffer: 200 * 1024 * 1024,
  });
