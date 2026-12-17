import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { assertNoProjectConfigChange } from "../agent/bus.ts";
import { parseDraft } from "../lib/init.ts";
import {
  defaults,
  loadProjectConfig,
  settingsFile,
  mergeConfig,
  resolveTarget,
} from "../lib/target.ts";

const gates = ["test -f README.md"];
const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

// A repository with one commit that carries the given project settings.
function repo(settings: unknown) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-target-")));
  git(dir, "init", "--quiet", "--initial-branch=main");
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "commit.gpgsign", "false");
  mkdirSync(join(dir, ".factory"));
  writeFileSync(join(dir, ".factory", "config.json"), JSON.stringify(settings));
  writeFileSync(join(dir, "README.md"), "x\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "base");
  return { dir, base: git(dir, "rev-parse", "HEAD") };
}

test("a project's settings lie over the defaults", () => {
  const merged = mergeConfig(defaults(), {
    gates,
    layout: ["backend", "e2e"],
    model: "claude-sonnet-5-5",
    budgetUsd: 30,
    env: { DJANGO_DEBUG: "true" },
  });
  assert.deepEqual(merged.gates, gates);
  assert.deepEqual(merged.layout, ["backend", "e2e"]);
  assert.equal(merged.model, "claude-sonnet-5-5");
  assert.equal(merged.budgetUsd, 30);
  assert.equal(merged.maxAgents, defaults().maxAgents);
});

test("bad project settings are refused by name", () => {
  const bad = (settings: unknown, message: RegExp) =>
    assert.throws(() => mergeConfig(defaults(), settings), message);
  bad({}, /gates/);
  bad({ gates: [] }, /gates/);
  bad({ gates, budgetUSD: 1 }, /unknown setting "budgetUSD"/);
  bad({ gates, budgetUsd: -1 }, /budgetUsd/);
  bad({ gates, maxAgents: 99 }, /maxAgents/);
  bad({ gates, model: "--help" }, /model/);
  bad({ gates, layout: ["../outside"] }, /layout/);
  bad({ gates, layout: ["/etc"] }, /layout/);
  bad({ gates, env: { ANTHROPIC_API_KEY: "x" } }, /env/);
  bad({ gates, env: { FACTORY_DIR: "/" } }, /env/);
  bad({ gates, env: { lower: "x" } }, /env/);
  bad([], /object/);
});

test("settings come from the base commit, not from the working tree or a later commit", () => {
  const { dir, base } = repo({ gates });
  try {
    writeFileSync(
      join(dir, ".factory", "config.json"),
      JSON.stringify({ gates: ["true"] }),
    );
    git(dir, "commit", "--quiet", "-am", "an agent weakens the gates");
    writeFileSync(join(dir, ".factory", "config.json"), "{}");
    assert.deepEqual(loadProjectConfig(dir, base).gates, gates);
    // The same call on the later commit shows that the commit, not the checkout, decides.
    assert.deepEqual(
      loadProjectConfig(dir, git(dir, "rev-parse", "HEAD")).gates,
      ["true"],
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a target without settings is refused", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "factory-target-")));
  try {
    git(dir, "init", "--quiet");
    git(dir, "config", "user.email", "t@example.invalid");
    git(dir, "config", "user.name", "t");
    git(dir, "commit", "--quiet", "--allow-empty", "-m", "empty");
    assert.throws(
      () => loadProjectConfig(dir, git(dir, "rev-parse", "HEAD")),
      /no settings for this target/,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a target is a path or a URL, and one must be given", () => {
  const { dir } = repo({ gates });
  try {
    assert.equal(resolveTarget(dir).dir, dir);
    assert.equal(resolveTarget(join(dir, ".factory")).dir, dir);
    assert.throws(() => resolveTarget(join(dir, "nope")), /does not exist/);
    assert.throws(() => resolveTarget(tmpdir()), /not a git repository/);
    assert.throws(() => resolveTarget(""), /no target/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a change to the factory settings on an agent's branch is refused", () => {
  const { dir } = repo({ gates });
  const before = process.cwd();
  try {
    git(dir, "update-ref", "refs/remotes/origin/integration", "HEAD");
    process.chdir(dir);
    writeFileSync(join(dir, "README.md"), "y\n");
    git(dir, "commit", "--quiet", "-am", "ordinary change");
    assertNoProjectConfigChange();
    writeFileSync(join(dir, ".factory", "config.json"), '{"gates":["true"]}');
    git(dir, "commit", "--quiet", "-am", "weaken");
    assert.throws(
      () => assertNoProjectConfigChange(),
      /\.factory\/config\.json/,
    );
  } finally {
    process.chdir(before);
    rmSync(dir, { recursive: true });
  }
});

test("a drafted config is parsed from a fenced or chatty answer and checked", () => {
  const body = '{"config":{"gates":["npm test"]},"notes":["npm test: ci.yml"]}';
  for (const answer of [
    body,
    `\`\`\`json\n${body}\n\`\`\``,
    `Here:\n${body}\nDone.`,
  ]) {
    const draft = parseDraft(answer);
    assert.deepEqual(draft.config, { gates: ["npm test"] });
    assert.deepEqual(draft.notes, ["npm test: ci.yml"]);
  }
  assert.throws(() => parseDraft("no json"), /no JSON/);
  assert.throws(() => parseDraft('{"notes":[]}'), /config/);
  assert.throws(() => parseDraft('{"config":{"gates":[]}}'), /gates/);
  assert.throws(
    () =>
      parseDraft('{"config":{"gates":["x"],"env":{"ANTHROPIC_API_KEY":"k"}}}'),
    /env/,
  );
});

test("the factory's own settings file wins over the target's committed one", () => {
  const { dir, base } = repo({ gates });
  const settings = mkdtempSync(join(tmpdir(), "factory-settings-"));
  process.env.FACTORY_SETTINGS_DIR = settings;
  try {
    writeFileSync(
      settingsFile(dir),
      JSON.stringify({ gates: ["from-factory"] }),
    );
    assert.deepEqual(loadProjectConfig(dir, base).gates, ["from-factory"]);
  } finally {
    delete process.env.FACTORY_SETTINGS_DIR;
    rmSync(dir, { recursive: true });
    rmSync(settings, { recursive: true });
  }
});

test("two folders with the same name get different settings files", () => {
  assert.notEqual(settingsFile("/a/app"), settingsFile("/b/app"));
  assert.match(basename(settingsFile("/a/app")), /^app-[0-9a-f]{8}\.json$/);
});
