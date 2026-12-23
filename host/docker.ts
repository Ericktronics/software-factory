// The Docker commands the host runs: volumes, mounts and short-lived containers.
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import path from "node:path";
import { factoryRoot } from "../lib/target.ts";
import type { Config } from "../lib/types.ts";
import { IMAGE } from "./env.ts";

// Every container that runs project code or writes a volume starts with these.
export const SANDBOX = [
  "--cap-drop",
  "ALL",
  "--security-opt",
  "no-new-privileges",
];
export const LIMITS = ["--memory", "4g", "--pids-limit", "512"];

// Text in, text out. A binary result (a git bundle) goes through dockerBytes instead.
export const docker = (args: string[], options: ExecFileSyncOptions = {}) =>
  String(
    execFileSync("docker", args, {
      maxBuffer: 200 * 1024 * 1024,
      ...options,
    }) ?? "",
  );

export const dockerBytes = (args: string[]) =>
  execFileSync("docker", args, { maxBuffer: 200 * 1024 * 1024 });

export const mount = (id: string) => ["-v", `factory-${id}:/run/factory`];

// The project's settings, as read from the base commit. Agents get this volume read-only and
// owned by root, so they cannot change their own gates, limits or environment.
const configVolume = (id: string) => `factory-${id}-config`;

export const configMount = (id: string) => [
  "-v",
  `${configVolume(id)}:/etc/factory:ro`,
  "-e",
  "FACTORY_CONFIG=/etc/factory/config.json",
];

export function writeConfigVolume(id: string, settings: Config) {
  docker(["volume", "create", configVolume(id)]);
  docker(
    [
      "run",
      "--rm",
      "-i",
      "--network",
      "none",
      ...SANDBOX,
      "--user",
      "root",
      "-v",
      `${configVolume(id)}:/etc/factory`,
      IMAGE,
      "sh",
      "-c",
      "cat > /etc/factory/config.json && chmod 444 /etc/factory/config.json",
    ],
    { input: JSON.stringify(settings, null, 2) },
  );
}

export const envArgs = (settings: Config) =>
  Object.entries(settings.env).flatMap(([name, value]) => [
    "-e",
    `${name}=${value}`,
  ]);

// npm and uv download into this volume, shared by every container of every run, so a gate's
// `npm ci` mostly reads from disk. npm and uv check cached files against the lockfile hashes.
const CACHE_VOLUME = "factory-cache";

export function cacheArgs() {
  docker(["volume", "create", CACHE_VOLUME]);
  // A new volume belongs to root, and the agents are not root.
  docker([
    "run",
    "--rm",
    "--network",
    "none",
    "--user",
    "root",
    "-v",
    `${CACHE_VOLUME}:/cache`,
    IMAGE,
    "chown",
    "engineer:engineer",
    "/cache",
  ]);
  return [
    "-v",
    `${CACHE_VOLUME}:/cache`,
    "-e",
    "npm_config_cache=/cache/npm",
    "-e",
    "UV_CACHE_DIR=/cache/uv",
    // uv downloads the Python a project asks for. Keep it in the cache, not in each container.
    "-e",
    "UV_PYTHON_INSTALL_DIR=/cache/python",
  ];
}

// The image holds the factory and generic tools only. A project's dependencies are installed by
// its own gates, through the shared cache volume.
export function build() {
  docker(
    [
      "build",
      "-f",
      path.join(factoryRoot, "Dockerfile"),
      "-t",
      IMAGE,
      factoryRoot,
    ],
    {
      stdio: "inherit",
    },
  );
}

// A short-lived offline container with the run volume mounted.
export const offline = (
  id: string,
  command: string[],
  extra: string[] = [],
) => [
  "run",
  "--rm",
  "-i",
  "--network",
  "none",
  ...mount(id),
  ...extra,
  IMAGE,
  ...command,
];

export const once = (
  id: string,
  command: string[],
  options: ExecFileSyncOptions = {},
  extra: string[] = [],
) => docker(offline(id, command, extra), options);
