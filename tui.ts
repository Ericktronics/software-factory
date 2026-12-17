// Full-screen terminal UI for the factory: preflight checks, a job queue, live logs.
// Plain ANSI and raw stdin, no dependencies. Each job is a child `factory.ts run`.
// Layout follows lazygit and k9s: titled panels that stay in place, one focused panel,
// a contextual key footer and `?` for the rest. NO_COLOR is honoured.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CONTINUE_MIDDLE, CONTINUE_PREFIX } from "./lib/pr.ts";
import {
  baseBranchOf,
  describeTarget,
  loadProjectConfig,
  loadRunTarget,
} from "./lib/target.ts";

const here = import.meta.dirname;
const IMAGE = process.env.FACTORY_IMAGE || "software-factory";
// The repository the jobs work on. Set by start(), before anything is drawn.
let root = "";
let targetSpec = "";
const DELIVERIES = ["none", "branch", "pr", "merge"];
const KEEP = 500;
const MIN_COLS = 60;
const MIN_ROWS = 14;
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export interface Form {
  request: string;
  agents: string;
  budget: string;
  // "" keeps the model from config.json.
  model: string;
  deliver: string;
}
export const newForm = (): Form => ({
  request: "",
  agents: "auto",
  budget: "5",
  model: "",
  deliver: "pr",
});
// What the model picker offers. A bigger model costs more per task and may need fewer retries.
export const MODELS = [
  { label: "default", id: "" },
  { label: "haiku", id: "claude-haiku-5-5" },
  { label: "sonnet", id: "claude-sonnet-5-5" },
  { label: "opus", id: "claude-opus-5-5" },
];
// Single line only: a pasted newline would arrive as Enter and submit the form.
export const composeRequest = (f: Form) =>
  `agents: ${f.agents.trim() || "auto"}\nbudget: ${f.budget.trim() || "5"}\n` +
  `${f.model ? `model: ${f.model}\n` : ""}deliver: ${f.deliver}\n\n${f.request.trim()}\n`;

// What one job needs from the machine. `needs` says whether a check matters for that job.
export interface Plan {
  fake: boolean;
  deliver: string;
}
export interface Check {
  label: string;
  ok: boolean;
  fix: string;
  // A key in the UI that fixes it, shown beside the row.
  key?: { key: string; action: string };
  needs: (plan: Plan) => boolean;
}
const always = () => true;
const run = (cmd: string, args: string[]) =>
  spawnSync(cmd, args, { stdio: "ignore", timeout: 8000 }).status === 0;
const gitIn = (dir: string, ...args: string[]) =>
  spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout.trim();
const git = (...args: string[]) => gitIn(root, ...args);
// The project's settings at the commit a new run would start from.
const projectSettings = () => loadProjectConfig(root, git("rev-parse", "HEAD"));

// The folder the UI watches for dropped requests. Made if it is missing, as `watch` does.
function inboxReady() {
  const inbox = path.join(here, "inbox");
  try {
    fs.mkdirSync(inbox, { recursive: true });
    fs.accessSync(inbox, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function preflight(): Check[] {
  const envFile = path.join(here, ".env");
  const hasEnv = fs.existsSync(envFile);
  if (hasEnv) process.loadEnvFile(envFile);
  const check = (
    label: string,
    ok: boolean,
    fix: string,
    needs: Check["needs"] = always,
    key?: Check["key"],
  ): Check => ({ label, ok, fix, needs, ...(key && { key }) });
  const publishes = (p: Plan) =>
    !p.fake && (p.deliver === "pr" || p.deliver === "merge");
  return [
    check(
      "Node 24+",
      Number(process.versions.node.split(".")[0]) >= 24,
      "Install Node 24 or newer (nvm install 24).",
    ),
    check(
      "git repository",
      run("git", ["-C", root, "rev-parse", "HEAD"]),
      "Run from a git checkout with at least one commit.",
    ),
    check(
      "inbox folder",
      inboxReady(),
      "inbox/ is watched for .txt requests: create it and make it writable (mkdir -p inbox).",
    ),
    check(
      "target settings",
      (() => {
        try {
          projectSettings();
          return true;
        } catch {
          return false;
        }
      })(),
      "Create settings/<folder>-<hash>.json in the factory, with at least the gates (or run init).",
    ),
    check(
      "docker running",
      run("docker", ["info"]),
      "Install Docker and start it (Docker Desktop).",
    ),
    check(
      "image built",
      run("docker", ["image", "inspect", IMAGE]),
      "Press b to build the image.",
      always,
      { key: "b", action: "build image" },
    ),
    check(".env", hasEnv, "Run: cp .env.example .env", (p) => !p.fake),
    check(
      "API key or token",
      Boolean(
        process.env.ANTHROPIC_API_KEY || process.env.CLAUDE_CODE_OAUTH_TOKEN,
      ),
      "Set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN in .env (a token: claude setup-token).",
      (p) => !p.fake,
    ),
    check(
      "gh installed",
      run("gh", ["--version"]),
      "Install the GitHub CLI (brew install gh).",
      publishes,
    ),
    check(
      "gh logged in",
      run("gh", ["auth", "status"]),
      "Press g to run gh auth login.",
      publishes,
      { key: "g", action: "gh login" },
    ),
    check(
      "base branch clean and synced",
      git("status", "--porcelain") === "" &&
        git("rev-parse", "HEAD") ===
          git("rev-parse", `origin/${baseBranchOf(root)}`),
      "For deliver: merge, check out the base branch, commit or stash changes, then git pull.",
      (p) => !p.fake && p.deliver === "merge",
    ),
  ];
}
export const missing = (checks: Check[], plan: Plan) =>
  checks.filter((c) => !c.ok && c.needs(plan));

// --- drawing helpers. Text is clipped and wrapped while it is still plain, then painted.
const COLOR = !process.env.NO_COLOR;
const paint = (code: string, text: string) =>
  COLOR && text ? `\x1b[${code}m${text}\x1b[0m` : text;
const bold = (t: string) => paint("1", t);
const dim = (t: string) => paint("90", t);
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
export const vlen = (s: string) => s.replace(ANSI, "").length;
const pad = (s: string, width: number) =>
  s + " ".repeat(Math.max(0, width - vlen(s)));
const clip = (s: string, width: number) =>
  s.length > width ? `${s.slice(0, Math.max(0, width - 1))}…` : s;
export const wrap = (line: string, width: number) =>
  line.match(new RegExp(`.{1,${Math.max(1, width)}}`, "g")) ?? [""];
const clean = (s: string) =>
  s.replace(ANSI, "").replace(/[\x00-\x08\x0b-\x1f]/g, " ");

// A rounded panel with its title in the top border. Always exactly w columns by h rows.
export function box(
  title: string,
  rows: string[],
  w: number,
  h: number,
  color: string,
) {
  const head = clip(title, w - 6);
  const top =
    paint(color, "╭─ ") +
    bold(head) +
    paint(color, ` ${"─".repeat(Math.max(0, w - 5 - head.length))}╮`);
  const edge = paint(color, "│");
  const inner = Array.from({ length: h - 2 }, (_, i) => rows[i] ?? "");
  return [
    top,
    ...inner.map((row) => `${edge} ${pad(row, w - 4)} ${edge}`),
    paint(color, `╰${"─".repeat(w - 2)}╯`),
  ];
}

type State = "queued" | "running" | "done" | "failed";
interface Entry {
  title: string;
  file: string;
  state: State;
  fake: boolean;
  id?: string;
  log: string[];
  // Rows scrolled up from the newest output; 0 follows the tail.
  scroll: number;
  // Set when a finished run left tasks undone: what a follow-up request needs to say.
  resume?: { request: string; todo: string[]; title: string };
  startedAt?: number;
  endedAt?: number;
  child?: ChildProcess;
}
const STATE_COLOR: Record<State, string> = {
  queued: "90",
  running: "33",
  done: "32",
  failed: "31",
};
const FIELDS = ["request", "agents", "budget", "model", "deliver"] as const;

const mark = (state: State) =>
  state === "running"
    ? (SPINNER[Math.floor(Date.now() / 120) % SPINNER.length] ?? "●")
    : { queued: "○", done: "✓", failed: "✗" }[state];
const clock = (e: Entry) => {
  if (!e.startedAt) return "";
  const s = Math.floor(((e.endedAt ?? Date.now()) - e.startedAt) / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const lineColor = (line: string) =>
  /\b(error|failed|fail)\b|✗|^exit [1-9]/i.test(line)
    ? "31"
    : /\b(passed|merged|delivered)\b|^exit 0/i.test(line)
      ? "32"
      : /^run \d{14}/.test(line)
        ? "1"
        : "";

// Reads a finished run's report.md and, when tasks are left, writes the follow-up request:
// the original request, the tasks still to do, and the reviewers' last words on each.
export function continuation(report: string) {
  const original = /^## Request\n\n([\s\S]*?)\n\n## /m
    .exec(report)?.[1]
    ?.trim();
  const left = [...report.matchAll(/^- (\S+) \[(\w+)\] (.+)$/gm)].filter(
    (m) => m[2] !== "done",
  );
  if (!original || !left.length) return undefined;
  const feedback = left.flatMap(([, id = ""]) => {
    const safe = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const notes = [
      ...report.matchAll(
        new RegExp(`sent back \\(\\w+\\): ${safe}: (.*)$`, "gm"),
      ),
    ];
    const last = notes.at(-1)?.[1];
    return last ? [`Reviewer feedback on ${id}: ${last}`] : [];
  });
  const request = [
    `${CONTINUE_PREFIX}${original}`,
    `${CONTINUE_MIDDLE.trim()} Still to do: ${left.map((m) => `${m[1]} (${m[3]})`).join("; ")}.`,
    ...feedback,
  ]
    .join(" ")
    .replace(/\s+/g, " ");
  return { request, todo: left.map((m) => m[3] ?? ""), title: original };
}

// Runs from earlier sessions that left tasks undone, newest last. The report on disk is all
// that is needed to continue one, so it does not matter that this session did not start it.
export function pastRuns(runsDir: string, limit = 10): Entry[] {
  let ids: string[];
  try {
    ids = fs.readdirSync(runsDir).filter((id) => /^\d{14}$/.test(id));
  } catch {
    return [];
  }
  return ids
    .sort()
    .reverse()
    .flatMap((id): Entry[] => {
      try {
        const report = fs.readFileSync(
          path.join(runsDir, id, "report.md"),
          "utf8",
        );
        const resume = continuation(report);
        if (!resume) return [];
        const summary = (report.split("## Commits")[0] ?? "")
          .split("\n")
          .map((line) => line.replace(/^#+ /, ""))
          .filter(Boolean);
        return [
          {
            title: resume.title.slice(0, 60),
            file: "",
            state: "failed",
            fake: false,
            id,
            scroll: 0,
            log: [
              "From an earlier session. Press u to continue it.",
              "",
              ...summary,
            ],
            resume,
          },
        ];
      } catch {
        return []; // no report yet: the run was killed or is still going
      }
    })
    .slice(0, limit)
    .reverse();
}

const SAVED_JOBS = 50;
const SAVED_LOG = 200;

// Jobs survive a restart in one small file. Written to a temp file and renamed, so a crash
// never leaves half a file. Child handles and scroll positions are not state worth keeping.
export function saveJobs(file: string, entries: Entry[]) {
  const keep = entries.slice(-SAVED_JOBS).map((e) => ({
    title: e.title,
    file: e.file,
    state: e.state,
    fake: e.fake,
    id: e.id,
    log: e.log.slice(-SAVED_LOG),
    resume: e.resume,
    startedAt: e.startedAt,
    endedAt: e.endedAt,
  }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(keep));
  fs.renameSync(`${file}.tmp`, file);
}

// Saved jobs plus unfinished runs found on disk that the file does not know. A job saved as
// queued or running was cut off by quitting, so it comes back as failed.
export function loadJobs(file: string, past: Entry[]): Entry[] {
  let saved: Entry[] = [];
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Array.isArray(raw))
      saved = raw
        .filter((e): e is Entry => typeof e?.title === "string")
        .map((e) => {
          const cut = e.state === "queued" || e.state === "running";
          return {
            ...e,
            scroll: 0,
            log: Array.isArray(e.log) ? e.log : [],
            state: cut ? "failed" : e.state,
            ...(cut && { endedAt: e.endedAt ?? Date.now() }),
          };
        });
  } catch {
    // no file yet, or unreadable: start from what is on disk
  }
  for (const e of saved)
    if (e.state === "failed" && !e.endedAt) e.endedAt = Date.now();
  const known = new Set(saved.map((e) => e.id).filter(Boolean));
  return [...past.filter((e) => !known.has(e.id)), ...saved];
}

export function start(target?: string) {
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new Error("start needs an interactive terminal");
  const found = describeTarget(target);
  root = found.dir;
  targetSpec = found.source;
  const out = process.stdout;
  const jobsFile = path.join(here, "runs", "jobs.json");
  const entries: Entry[] = loadJobs(
    jobsFile,
    pastRuns(path.join(here, "runs")),
  );
  const save = () => {
    try {
      saveJobs(jobsFile, entries);
    } catch {
      // saving is a convenience: never take the UI down for it
    }
  };
  let checks = preflight();
  let checkedAt = Date.now();
  // What the user typed when setup blocked the submit, so a fix does not cost the text.
  let draft: Form | undefined;
  let setupDeliver = "pr";
  // -1 shows the setup panel first; the arrow keys move into the job list.
  let selected = -1;
  let fake = false;
  let notice = "";
  let help = false;
  let branch = "";
  let confirming: Entry | undefined;
  let form: { values: Form; field: number; error: string } | undefined;
  let quitting = false;

  const note = (text: string) => {
    notice = text;
    draw();
  };
  const add = (entry: Entry, line: string) => {
    entry.log.push(...clean(line).split("\n"));
    if (entry.log.length > KEEP) entry.log.splice(0, entry.log.length - KEEP);
    draw();
  };

  function jobRow(e: Entry, active: boolean, width: number) {
    const time = clock(e);
    const left = `${mark(e.state)} ${clip(e.title, width - 3 - time.length)}`;
    const gap = " ".repeat(Math.max(1, width - left.length - time.length));
    return active
      ? paint("7", `${left}${gap}${time}`)
      : `${paint(STATE_COLOR[e.state], left.slice(0, 1))}${left.slice(1)}${gap}${dim(time)}`;
  }

  function logPanel(w: number, h: number, todo: Check[]) {
    const e = entries[selected];
    const inner = w - 4;
    if (!e) {
      const lines = todo.length
        ? [
            ...todo.flatMap((c) => [
              paint("1;31", `✗ ${clip(c.label, inner - 2)}`),
              ...wrap(c.fix, inner - 2).map((l) => dim(`  ${l}`)),
              "",
            ]),
            "Fix these, then press r to check again.",
          ]
        : [
            paint("32", "Everything is ready."),
            "",
            "Press n to queue a request.",
            dim("Press ? for every key."),
          ];
      return box(
        todo.length ? "Setup needed" : "Ready",
        lines,
        w,
        h,
        todo.length ? "31" : "90",
      );
    }
    const wrapped = e.log.flatMap((line) => {
      const color = lineColor(line);
      return wrap(line, inner).map((chunk) => paint(color, chunk));
    });
    e.scroll = Math.min(e.scroll, Math.max(0, wrapped.length - (h - 2)));
    const end = wrapped.length - e.scroll;
    const title =
      e.title +
      (e.id ? ` · run ${e.id}` : "") +
      (e.fake ? " · fake" : "") +
      (e.scroll ? ` · ↑${e.scroll}, End follows` : "");
    return box(
      title,
      wrapped.slice(Math.max(0, end - (h - 2)), end),
      w,
      h,
      "90",
    );
  }

  function formBox(cols: number) {
    if (!form) return [];
    const w = Math.min(cols - 4, 76);
    const inner = w - 4;
    // 12 columns of marker and label, plus one for the cursor block.
    const room = inner - 13;
    const rows = FIELDS.map((name, i) => {
      const active = i === form?.field;
      const value = form?.values[name] ?? "";
      const label = pad(name[0]?.toUpperCase() + name.slice(1), 9);
      let shown: string;
      if (name === "deliver") {
        shown = DELIVERIES.map((d) =>
          d === value
            ? paint(d === "merge" ? "1;41" : "7", ` ${d} `)
            : dim(` ${d} `),
        ).join("");
      } else if (name === "model") {
        shown = MODELS.map((m) =>
          m.id === value ? paint("7", ` ${m.label} `) : dim(` ${m.label} `),
        ).join("");
      } else {
        const tail =
          value.length > room ? `…${value.slice(-(room - 1))}` : value;
        shown = tail + (active ? paint("7", " ") : "");
      }
      return `${active ? paint("36", "▸ ") : "  "}${active ? bold(label) : dim(label)} ${shown}`;
    });
    const merge = form.values.deliver === "merge";
    const hint = {
      request:
        "What to build. Agents see only committed code and this text, so put all the context here.",
      agents:
        "How many agents work at once, 1-4, or auto to let the planner choose. More is faster, not cheaper.",
      budget:
        "Spending ceiling for the whole run, in US dollars. When it is used up, no new sessions start and the run stops.",
      model:
        "Which Claude model the agents use. default is the model in config.json (haiku). A bigger one costs more per task and may need fewer retries. ← → to change.",
      deliver:
        "none: keep it in the factory. branch: local branch. pr: push and open a pull request. merge: land on main. ← → to change.",
    }[FIELDS[form.field] ?? "request"];
    const message = form.error
      ? wrap(form.error, inner)
          .slice(0, 3)
          .map((l) => paint("31", l))
      : merge
        ? [
            paint(
              "33",
              clip(
                "merge lands on main with nobody reviewing the diff.",
                inner,
              ),
            ),
          ]
        : wrap(hint, inner)
            .slice(0, 2)
            .map((l) => dim(l));
    return box(
      "New request",
      [...rows, "", ...message],
      w,
      rows.length + 5,
      "36",
    );
  }

  function helpBox() {
    const keys: [string, string][] = [
      ["n", "new request"],
      ["↑ ↓", "select a job"],
      ["PgUp PgDn", "scroll the log (End follows)"],
      ["s", "show the run's status"],
      ["c", "make a local branch from the result"],
      ["p", "push the branch and open a pull request"],
      ["u", "continue an unfinished run on its own branch"],
      ["x", "remove the selected job from the list"],
      ["f", "fake Claude: a free rehearsal"],
      ["b", "build the Docker image"],
      ["g", "log in to GitHub"],
      ["r", "recheck preflight and show setup"],
      ["inbox", "a .txt dropped in inbox/ is queued"],
      ["q", "stop running jobs and quit"],
    ];
    const rows = keys.map(([k, text]) => `${paint("36", pad(k, 10))}${text}`);
    // Sized to the longest row: a fixed width let new entries spill out of the box.
    const width = Math.max(...rows.map(vlen)) + 4;
    return box("Keys", rows, width, rows.length + 2, "36");
  }

  function footer(cols: number, todo: Check[]) {
    const e = entries[selected];
    const keys: [string, string][] = form
      ? [
          ["Enter", "submit"],
          ["Tab", "next field"],
          ["Esc", "cancel"],
        ]
      : help
        ? [["any key", "close"]]
        : [
            ["n", "new"],
            ["↑↓", "select"],
            ...(e?.id ? ([["s", "status"]] as [string, string][]) : []),
            ...(e?.resume ? ([["u", "continue"]] as [string, string][]) : []),
            ...(e?.state === "done"
              ? ([
                  ["c", "collect"],
                  ["p", "pr"],
                ] as [string, string][])
              : []),
            ...todo.flatMap((c): [string, string][] =>
              c.key ? [[c.key.key, c.key.action]] : [],
            ),
            ["?", "help"],
            ["q", "quit"],
          ];
    const left = ` ${keys.map(([k, t]) => `${paint("1;36", k)} ${dim(t)}`).join("  ")}`;
    const chips = [
      branch ? dim(branch) : "",
      dim("inbox: inbox/"),
      fake ? paint("1;30;43", " FAKE ") : "",
      todo.length ? paint("1;37;41", ` setup ${todo.length} `) : "",
    ]
      .filter(Boolean)
      .join(" ");
    const keyLine =
      vlen(left) + vlen(chips) + 2 <= cols
        ? `${pad(left, cols - vlen(chips) - 1)}${chips} `
        : pad(left, cols);
    return [pad(` ${clip(notice, cols - 2)}`, cols), keyLine];
  }

  function draw() {
    const cols = out.columns || 100;
    const rows = out.rows || 30;
    if (cols < MIN_COLS || rows < MIN_ROWS) {
      out.write(
        `\x1b[H${pad(`Terminal too small: need ${MIN_COLS}x${MIN_ROWS}`, cols)}\x1b[J`,
      );
      return;
    }
    const height = rows - 2;
    const lw = Math.min(44, Math.max(28, Math.floor(cols * 0.32)));
    const plan = { fake, deliver: setupDeliver };
    const todo = missing(checks, plan);

    const needed = (c: Check) => !c.ok && c.needs(plan);
    const compact = height - (checks.length + 2) < 6;
    const preHeight = compact ? 3 : checks.length + 2;
    const ready = checks.filter((c) => !needed(c)).length;
    const preRows = compact
      ? [paint(todo.length ? "31" : "32", `${ready}/${checks.length} ready`)]
      : checks.map((c) => {
          if (c.ok) return `${paint("32", "✓")} ${clip(c.label, lw - 6)}`;
          if (!needed(c)) return dim(`– ${clip(c.label, lw - 6)}`);
          // The fixing key sits at the end of the row: "✗ image built      [b]".
          const hint = c.key ? `[${c.key.key}]` : "";
          const label = paint(
            "1;31",
            `✗ ${clip(c.label, lw - 6 - hint.length)}`,
          );
          return pad(label, lw - 4 - hint.length) + paint("1;33", hint);
        });
    const pre = box(
      "Preflight",
      preRows,
      lw,
      preHeight,
      todo.length ? "31" : "90",
    );

    const jobsHeight = height - preHeight;
    const room = jobsHeight - 2;
    const first = Math.max(
      0,
      Math.min(selected - Math.floor(room / 2), entries.length - room),
    );
    const jobRows = entries
      .slice(first, first + room)
      .map((e, i) => jobRow(e, first + i === selected, lw - 4));
    const jobs = box(
      `Jobs (${entries.length})`,
      jobRows.length
        ? jobRows
        : wrap(
            "No jobs yet. Press n, or drop a .txt file in inbox/.",
            lw - 4,
          ).map(dim),
      lw,
      jobsHeight,
      form || help ? "90" : "36",
    );

    const log = logPanel(cols - lw, height, todo);
    const frame = [...pre, ...jobs].map((line, i) => `${line}${log[i] ?? ""}`);
    frame.push(...footer(cols, todo));

    let overlay = "";
    const popup = form ? formBox(cols) : help ? helpBox() : [];
    const top = Math.max(1, Math.floor((rows - popup.length) / 2));
    const popupWidth = popup[0] ? vlen(popup[0]) : 0;
    const left = Math.max(1, Math.floor((cols - popupWidth) / 2) + 1);
    popup.forEach((line, i) => {
      overlay += `\x1b[${top + i};${left}H${line}`;
    });
    // Erase first: clearing after the popup would wipe the panels below it.
    out.write(`\x1b[H${frame.join("\n")}\x1b[J${overlay}`);
  }

  function pump() {
    if (quitting || entries.some((e) => e.state === "running")) return;
    const next = entries.find((e) => e.state === "queued");
    if (!next) return;
    next.state = "running";
    next.startedAt = Date.now();
    save();
    const args = ["run", next.file, "--target", targetSpec];
    exec(next, next.fake ? [...args, "--fake"] : args, (code) => {
      next.state = code === 0 ? "done" : "failed";
      next.endedAt = Date.now();
      try {
        const report = fs.readFileSync(
          path.join(here, "runs", next.id ?? "", "report.md"),
          "utf8",
        );
        const resume = continuation(report);
        if (resume) next.resume = resume;
      } catch {
        // no report: nothing to continue from
      }
      add(next, `exit ${code}`);
      save();
      pump();
    });
  }

  // Runs `factory.ts <args>` and streams its output into the entry's log.
  function exec(entry: Entry, args: string[], done?: (code: number) => void) {
    const child = spawn(
      process.execPath,
      [path.join(here, "factory.ts"), ...args],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    if (args[0] === "run") entry.child = child;
    const onData = (chunk: Buffer) => {
      for (const line of String(chunk).split("\n")) {
        const id = /^run (\d{14}):/.exec(line)?.[1];
        if (id) entry.id = id;
        if (line.trim()) add(entry, line);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("close", (code) => {
      if (args[0] === "run") delete entry.child;
      done?.(code ?? 1);
      draw();
    });
  }

  function recheck() {
    checks = preflight();
    branch = git("rev-parse", "--abbrev-ref", "HEAD");
    const todo = missing(checks, { fake, deliver: setupDeliver });
    note(
      todo.length
        ? `Setup needed: ${todo.length} item(s) missing. See the Setup panel.`
        : "Preflight ok.",
    );
  }

  function submit() {
    if (!form) return;
    const values = form.values;
    checks = preflight();
    const todo = missing(checks, { fake, deliver: values.deliver });
    if (todo.length) {
      draft = values;
      setupDeliver = values.deliver;
      selected = -1;
      form = undefined;
      return note(
        `Setup needed (${todo.map((c) => c.label).join(", ")}). Fix it, then press n: your text is kept.`,
      );
    }
    const text = composeRequest(values);
    // Validate with the same parser `run` uses, so errors show here and not after a launch.
    import("./factory.ts")
      .then(({ parseRequest }) => {
        parseRequest(text, projectSettings());
        const dir = path.join(here, "inbox", "processed");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${Date.now()}-tui.txt`);
        fs.writeFileSync(file, text);
        entries.push({
          title: values.request.trim().slice(0, 60),
          file,
          state: "queued",
          fake,
          scroll: 0,
          log: [`queued: deliver ${values.deliver}`],
        });
        selected = entries.length - 1;
        save();
        form = undefined;
        draft = undefined;
        setupDeliver = "pr";
        pump();
        draw();
      })
      .catch((error: unknown) => {
        if (form)
          form.error = error instanceof Error ? error.message : String(error);
        draw();
      });
  }

  // The same folder `watch` reads: a .txt dropped in inbox/ becomes a queued job. A file
  // is taken only once it has stopped changing, and moved first so a bad one is not retried.
  let polling = false;
  let waiting = "";
  async function pollInbox() {
    if (polling || quitting || form) return;
    polling = true;
    try {
      const inbox = path.join(here, "inbox");
      const name = fs
        .readdirSync(inbox)
        .sort()
        .find(
          (n) =>
            n.endsWith(".txt") &&
            Date.now() - fs.statSync(path.join(inbox, n)).mtimeMs > 3000,
        );
      if (!name) return void (waiting = "");
      const text = fs.readFileSync(path.join(inbox, name), "utf8");
      const { parseRequest } = await import("./factory.ts");
      let job: ReturnType<typeof parseRequest> | undefined;
      let error = "";
      try {
        job = parseRequest(text, projectSettings());
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      // Setup problems are fixable, so the file stays where it is until they are.
      // preflight runs docker, so reuse a recent result instead of blocking the UI every poll.
      if (Date.now() - checkedAt > 10_000) {
        checks = preflight();
        checkedAt = Date.now();
      }
      const todo = missing(checks, {
        fake,
        deliver: job?.deliver ?? "none",
      });
      if (job && todo.length) {
        if (waiting !== name)
          note(
            `Inbox: ${name} waits for setup (${todo.map((c) => c.label).join(", ")}).`,
          );
        waiting = name;
        return;
      }
      waiting = "";
      const dir = path.join(inbox, "processed");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${Date.now()}-${name}`);
      fs.renameSync(path.join(inbox, name), file);
      entries.push({
        title: (job?.request ?? text).trim().replace(/\s+/g, " ").slice(0, 60),
        file,
        state: job ? "queued" : "failed",
        fake,
        scroll: 0,
        log: job
          ? [`queued from inbox/${name}: deliver ${job.deliver}`]
          : [`inbox/${name}: ${error}`],
        ...(job ? {} : { endedAt: Date.now() }),
      });
      save();
      note(
        job
          ? `Inbox: queued ${name}.`
          : `Inbox: ${name} is not valid: ${error}`,
      );
      pump();
    } catch {
      // the folder may be missing or a file may vanish mid-read: try again next time
    } finally {
      polling = false;
    }
  }

  // gh login and docker builds need the real terminal, so hand it over for a moment.
  function foreground(cmd: string, args: string[]) {
    process.stdin.setRawMode(false);
    out.write("\x1b[?1049l\x1b[?25h");
    spawnSync(cmd, args, { stdio: "inherit" });
    out.write("\x1b[?1049h\x1b[?25l");
    process.stdin.setRawMode(true);
    recheck();
  }

  // Mirrors the manual way to pick up a failed run: collect its merged work into a branch,
  // switch to it, and start a request that covers what is left. A new run starts from HEAD.
  function resume(e: Entry) {
    if (!e.id || !e.resume) return;
    // The run's own repository, which may not be the one this window was started on.
    let dir: string;
    try {
      dir = loadRunTarget(e.id).dir;
    } catch (error) {
      return note(error instanceof Error ? error.message : String(error));
    }
    if (dir !== root)
      return note(
        `That run belongs to ${dir}. Start the UI with --target for it.`,
      );
    if (git("status", "--porcelain", "--untracked-files=no"))
      return note("Commit or stash your changes first, then press u again.");
    const name = `factory/${e.id}`;
    if (!run("git", ["-C", root, "rev-parse", "--verify", "--quiet", name])) {
      const made = spawnSync(
        process.execPath,
        [path.join(here, "factory.ts"), "collect", e.id],
        { encoding: "utf8" },
      );
      if (made.status !== 0)
        return note(`Collect failed: ${(made.stderr || made.stdout).trim()}`);
    }
    const moved = spawnSync("git", ["-C", root, "checkout", "--quiet", name], {
      encoding: "utf8",
    });
    if (moved.status !== 0)
      return note(`Checkout failed: ${moved.stderr.trim()}`);
    setupDeliver = "pr";
    draft = { ...newForm(), request: e.resume.request };
    form = { values: draft, field: 0, error: "" };
    recheck();
    note(`On branch ${name}. Edit the request, then press Enter.`);
  }

  function quit() {
    quitting = true;
    const running = entries.filter((e) => e.child);
    for (const e of running) e.child?.kill("SIGINT");
    const finish = () => {
      if (running.some((e) => e.child)) return setTimeout(finish, 200);
      save();
      out.write("\x1b[?1049l\x1b[?25h");
      process.exit(0);
    };
    note(running.length ? "Stopping running jobs…" : "Bye.");
    finish();
  }

  function formKey(key: string) {
    if (!form) return;
    const f = form;
    const name = FIELDS[f.field] ?? "request";
    if (key === "\x1b") {
      form = undefined;
      draft = undefined;
    } else if (key === "\r") submit();
    else if (key === "\t" || key === "\x1b[B")
      f.field = (f.field + 1) % FIELDS.length;
    else if (key === "\x1b[A" || key === "\x1b[Z")
      f.field = (f.field + FIELDS.length - 1) % FIELDS.length;
    else if (name === "deliver" && (key === "\x1b[C" || key === "\x1b[D")) {
      const at = DELIVERIES.indexOf(f.values.deliver);
      f.values.deliver =
        DELIVERIES[(at + (key === "\x1b[C" ? 1 : 3)) % 4] ?? "pr";
    } else if (name === "model" && (key === "\x1b[C" || key === "\x1b[D")) {
      const at = Math.max(
        0,
        MODELS.findIndex((m) => m.id === f.values.model),
      );
      f.values.model =
        MODELS[
          (at + (key === "\x1b[C" ? 1 : MODELS.length - 1)) % MODELS.length
        ]?.id ?? "";
    } else if (key === "\x7f") {
      if (name !== "deliver" && name !== "model")
        f.values[name] = f.values[name].slice(0, -1);
    } else if (
      name !== "deliver" &&
      name !== "model" &&
      !key.startsWith("\x1b")
    )
      f.values[name] += key.replace(/[\x00-\x1f\x7f]/g, "");
    f.error = "";
    draw();
  }

  function onKey(key: string) {
    const e = entries[selected];
    if (key === "\x03") return quit();
    if (form) return formKey(key);
    if (confirming) {
      const target = confirming;
      confirming = undefined;
      if (key === "u") return resume(target);
      return note("Cancelled.");
    }
    if (help) {
      help = false;
      return draw();
    }
    const page = Math.max(1, (out.rows || 30) - 6);
    if (key === "q") return quit();
    if (key === "n") form = { values: draft ?? newForm(), field: 0, error: "" };
    else if (key === "?") help = true;
    else if (key === "u") {
      if (!e?.resume)
        return note("Nothing to continue: this job has no unfinished tasks.");
      confirming = e;
      return note(
        `Switch to branch factory/${e.id} and write a request for ${e.resume.todo.length} unfinished task(s)? Press u again to confirm, any other key cancels.`,
      );
    } else if (key === "\x1b[A") selected = Math.max(0, selected - 1);
    else if (key === "\x1b[B")
      selected = Math.min(entries.length - 1, selected + 1);
    else if (key === "\x1b[5~" && e) e.scroll += page;
    else if (key === "\x1b[6~" && e) e.scroll = Math.max(0, e.scroll - page);
    else if (["\x1b[F", "\x1b[4~", "\x1bOF"].includes(key) && e) e.scroll = 0;
    else if (key === "x" && e) {
      if (e.child) return note("Stop the app first: that job is running.");
      entries.splice(selected, 1);
      selected = Math.min(selected, entries.length - 1);
      save();
      return note("Removed from the list. Its run files are kept.");
    } else if (key === "f") {
      fake = !fake;
      return recheck();
    } else if (key === "r") {
      selected = -1;
      return recheck();
    } else if (key === "b")
      return foreground(process.execPath, [
        path.join(here, "factory.ts"),
        "build",
      ]);
    else if (key === "g") return foreground("gh", ["auth", "login"]);
    else if ((key === "s" || key === "c" || key === "p") && e) {
      if (!e.id) return note("That job has no run id yet.");
      const cmd = { s: "status", c: "collect", p: "pr" }[key] ?? "status";
      return exec(e, [cmd, e.id]);
    }
    draw();
  }

  out.write("\x1b[?1049h\x1b[?25l\x1b[2J");
  process.on("exit", () => out.write("\x1b[?1049l\x1b[?25h"));
  out.on("resize", draw);
  // Keeps the spinner and the elapsed clocks moving while a job runs.
  setInterval(() => {
    if (entries.some((e) => e.state === "running")) draw();
  }, 150).unref();
  setInterval(() => void pollInbox(), 2000).unref();
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", onKey);
  recheck();
}
