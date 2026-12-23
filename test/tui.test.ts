import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { parseRequest } from "../host/request.ts";
import { pickNames } from "../host/run.ts";
import { renderPr, splitContinuation } from "../lib/pr.ts";
import { MODELS, composeRequest, newForm } from "../host/form.ts";
import { box, vlen, wrap } from "../host/screen.ts";
import { missing } from "../host/preflight.ts";
import { continuation, loadJobs, pastRuns, saveJobs } from "../host/jobs.ts";

test("the form defaults to a pull request and parses back", () => {
  const job = parseRequest(
    composeRequest({ ...newForm(), request: "  add a health check  " }),
  );
  assert.equal(job.deliver, "pr");
  assert.equal(job.request, "add a health check");
  assert.equal(job.budgetUsd, 5);
});

test("an empty request is rejected by the run parser", () => {
  assert.throws(() => parseRequest(composeRequest(newForm())), /no request/);
});

test("a check only blocks the jobs that need it", () => {
  const check = (
    needs: (p: { fake: boolean; deliver: string }) => boolean,
  ) => ({
    label: "x",
    ok: false,
    fix: "",
    needs,
  });
  const checks = [check((p) => !p.fake), check((p) => p.deliver === "merge")];
  assert.equal(missing(checks, { fake: false, deliver: "pr" }).length, 1);
  assert.equal(missing(checks, { fake: true, deliver: "merge" }).length, 1);
  assert.equal(missing(checks, { fake: false, deliver: "merge" }).length, 2);
});

test("a box is exactly as wide and tall as asked, whatever the content", () => {
  const lines = box(
    "a long title ".repeat(10),
    ["x".repeat(26), "ok"],
    30,
    6,
    "36",
  );
  assert.equal(lines.length, 6);
  for (const line of lines) assert.equal(vlen(line), 30);
});

test("wrap keeps every character", () => {
  assert.equal(wrap("abcdefghij", 4).join(""), "abcdefghij");
  assert.deepEqual(wrap("", 4), [""]);
});

const REPORT = `# Factory run: incomplete, gates passed

## Request

adjust the ui library

## Tasks

- a-done [done] First part
- b-item [failed] Item pages
- c-css [open] Remove CSS

## Messages

\`\`\`
[15:20:39] linus -> all (review): sent back (failed): b-item: old feedback
[15:21:00] linus -> all (review): sent back (failed): b-item: checkbox stretches
\`\`\`
`;

test("a follow-up request names what is left and the last feedback", () => {
  const next = continuation(REPORT);
  assert.deepEqual(next?.todo, ["Item pages", "Remove CSS"]);
  assert.match(
    next?.request ?? "",
    /^Continue an unfinished request: adjust the ui library/,
  );
  assert.match(
    next?.request ?? "",
    /b-item \(Item pages\); c-css \(Remove CSS\)/,
  );
  assert.match(next?.request ?? "", /feedback on b-item: checkbox stretches/);
  assert.doesNotMatch(next?.request ?? "", /old feedback|\n/);
  assert.doesNotThrow(() =>
    parseRequest(
      composeRequest({ ...newForm(), request: next?.request ?? "" }),
    ),
  );
});

test("a finished run has nothing to continue", () => {
  assert.equal(
    continuation(REPORT.replace(/\[(failed|open)\]/g, "[done]")),
    undefined,
  );
});

test("agent names are a random sample without repeats", () => {
  const names = ["a", "b", "c", "d", "e"];
  const picked = pickNames(names, 3);
  assert.equal(picked.length, 3);
  assert.equal(new Set(picked).size, 3);
  assert.ok(picked.every((n) => names.includes(n)));
  // A fixed "random" source gives a fixed order, so the shuffle is the only thing that varies it.
  assert.deepEqual(
    pickNames(names, 2, () => 0),
    ["b", "c"],
  );
  assert.deepEqual(names, ["a", "b", "c", "d", "e"]);
});

test("past runs with tasks left are listed oldest first, others are skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "factory-runs-"));
  try {
    const write = (id: string, report?: string) => {
      mkdirSync(join(dir, id));
      if (report) writeFileSync(join(dir, id, "report.md"), report);
    };
    write("20260101000000", REPORT);
    write("20260102000000", REPORT.replace(/\[(failed|open)\]/g, "[done]"));
    write("20260103000000"); // killed run, no report
    write("20260104000000", REPORT);
    mkdirSync(join(dir, "not-a-run"));
    const runs = pastRuns(dir);
    assert.deepEqual(
      runs.map((r) => r.id),
      ["20260101000000", "20260104000000"],
    );
    assert.equal(runs[0]?.title, "adjust the ui library");
    assert.equal(runs[0]?.state, "failed");
    assert.deepEqual(pastRuns(join(dir, "missing")), []);
    assert.equal(pastRuns(dir, 1)[0]?.id, "20260104000000");
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("saved jobs come back; cut-off jobs become failed; disk runs are merged", () => {
  const dir = mkdtempSync(join(tmpdir(), "tui-jobs-"));
  try {
    const file = join(dir, "runs", "jobs.json");
    const job = (
      title: string,
      state: "queued" | "running" | "done",
      id?: string,
    ) => ({
      title,
      file: "f.txt",
      state,
      fake: false,
      id,
      scroll: 5,
      log: ["a", "b"],
    });
    saveJobs(file, [
      job("finished", "done", "20260101000000"),
      job("was running", "running", "20260102000000"),
      job("was queued", "queued"),
    ]);
    const disk = {
      ...job("on disk only", "done", "20260103000000"),
      state: "failed" as const,
    };
    const back = loadJobs(file, [disk, { ...disk, id: "20260101000000" }]);
    assert.deepEqual(
      back.map((e) => [e.title, e.state]),
      [
        ["on disk only", "failed"],
        ["finished", "done"],
        ["was running", "failed"],
        ["was queued", "failed"],
      ],
    );
    assert.equal(back[1]?.scroll, 0);
    assert.deepEqual(back[1]?.log, ["a", "b"]);
    assert.deepEqual(loadJobs(join(dir, "none.json"), []), []);
    writeFileSync(join(dir, "bad.json"), "{nope");
    assert.deepEqual(loadJobs(join(dir, "bad.json"), []), []);
    const many = Array.from({ length: 60 }, (_, i) => job(`j${i}`, "done"));
    saveJobs(file, many);
    assert.equal(loadJobs(file, []).length, 50);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a continued run's pull request is titled by the original request", () => {
  const request = continuation(REPORT)?.request;
  const original = continuation(REPORT)?.title;
  assert.ok(request);
  const { title, body } = renderPr(
    "## Summary\n\n<!-- factory:summary -->\n",
    { request, tasks: [] },
    "20260101000000",
  );
  assert.equal(title, `factory: ${original}`);
  assert.match(
    body,
    /Continues an unfinished run\. The tasks that were finished/,
  );
  assert.match(body, /Still to do: b-item \(Item pages\)/);
  assert.equal(splitContinuation("plain request").original, "plain request");
});

test("the model picker adds a model header only when one is chosen", () => {
  const form = { ...newForm(), request: "x" };
  assert.doesNotMatch(composeRequest(form), /model:/);
  const text = composeRequest({ ...form, model: "claude-opus-5-5" });
  assert.match(
    text,
    /^agents: auto\nbudget: 5\nmodel: claude-opus-5-5\ndeliver: pr/,
  );
  assert.equal(parseRequest(text).model, "claude-opus-5-5");
  assert.ok(MODELS.every((m) => !m.id || /^claude-[a-z0-9-]+$/.test(m.id)));
});
