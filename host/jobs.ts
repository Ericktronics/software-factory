// Jobs of the terminal UI: what is saved between sessions, and how a finished run is continued.
import { type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CONTINUE_MIDDLE, CONTINUE_PREFIX } from "../lib/pr.ts";

export type State = "queued" | "running" | "done" | "failed";

export interface Entry {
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
