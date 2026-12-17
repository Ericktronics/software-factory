import assert from "node:assert/strict";
import test from "node:test";
import { parseMessages, toPayload, toSql, type RunInfo } from "../lib/dblog.ts";
import { initialState } from "../lib/board.ts";

const info = {
  id: "20260101000000",
  source: "x",
  base: "a".repeat(40),
  baseBranch: "main",
  settings: {},
  agents: 2,
  deliver: "branch",
  names: ["ada", "hedy"],
  requestId: "00000000-0000-0000-0000-000000000001",
} as unknown as RunInfo;
const state = initialState({
  request: "r",
  agents: 2,
  budgetUsd: 5,
  maxAttempts: 3,
});

test("a cut-off last message line is dropped", () => {
  const rows = parseMessages('{"n":1,"from":"a"}\n{"n":2,"fr');
  assert.equal(rows.length, 1);
});

test("a final sync finishes the run, closes claims and maps message fields", () => {
  state.claims.ada = { role: "plan", task: null, allotUsd: 1 };
  const live = toPayload(info, state, [], false);
  assert.equal(live.run.status, "planning");
  assert.equal(live.claims.length, 1);
  const done = toPayload(
    info,
    state,
    [
      {
        n: 1,
        at: "2026-01-01T00:00:00Z",
        from: "ada",
        to: "all",
        type: "update",
        text: "hi",
      },
    ],
    true,
  );
  assert.equal(done.run.status, "stopped-early");
  assert.equal(done.run.finished, true);
  assert.equal(done.claims.length, 0);
  assert.deepEqual(done.messages[0], {
    n: 1,
    at: "2026-01-01T00:00:00Z",
    sender: "ada",
    recipient: "all",
    type: "update",
    body: "hi",
  });
  assert.deepEqual(done.agents.map((a) => a.name).sort(), ["ada", "hedy"]);
});

test("agent text never reaches SQL outside the quoted payload, and NUL is removed", () => {
  const sql = toSql({ body: "x'; drop table runs; --\0" });
  assert.ok(!sql.includes("\0") && !sql.includes("\\u0000"));
  const tag = /\$(p[0-9a-f]{16})\$/.exec(sql)![1];
  assert.equal(sql.split(`$${tag}$`).length, 3);
});

test("a cut never splits an emoji", async () => {
  const { cut } = await import("../lib/pr.ts");
  assert.equal(cut("ab😀cd", 3), "ab😀");
  assert.equal(cut("abc", 5), "abc");
});
