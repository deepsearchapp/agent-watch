import test from "node:test";
import assert from "node:assert/strict";
import { validate, poll } from "../src/watch.js";
import { readSource } from "../src/storage.js";

const base = {
  id: "x",
  citation: "Example",
  source: "a.json",
  pointer: "/n",
  rule: "lte",
  target: 45,
};
const raw = {
  id: "y",
  citation: "Example",
  source: "a.json",
  pointer: "/n",
  rule: "changes",
};
const step = (n, previous, watch = base) =>
  poll(validate([watch]), previous, async () => ({ document: { n } }), "now");
const events = (state) => state.pending.map((alert) => alert.event);

test("one snapshot drives several citations", async () => {
  let calls = 0;
  const state = await poll(
    [base, raw],
    null,
    async () => ({ document: { n: ++calls } }),
    "now",
  );
  assert.equal(calls, 1);
  assert.deepEqual(
    state.checks.map((c) => c.after.value),
    [1, 1],
  );
});

test("only crossing the boundary matters, including restoration", async () => {
  let state;
  for (const n of [34, 45, 46, 50, 45]) state = await step(n, state);
  assert.deepEqual(events(state), ["failed", "restored"]);
  assert.equal(state.pending[0].before.value, 45);
  assert.equal(state.pending[1].before.value, 50);
});

test("initial false claim alerts immediately", async () => {
  const state = await step(5, null, { ...base, rule: "gte", target: 6 });
  assert.deepEqual(events(state), ["failed"]);
  assert.equal(state.pending[0].before, null);
});
test("false and zero are valid readings", async () => {
  const watch = { ...base, rule: "eq", target: false };
  assert.deepEqual(events(await step(false, null, watch)), []);
  assert.deepEqual(events(await step(0)), []);
});
test("change subscriptions distinguish types and ignore unrelated fields", async () => {
  let state;
  for (const n of [1, 1, "1", false, false]) state = await step(n, state, raw);
  assert.deepEqual(events(state), ["changed", "changed"]);
});
test("a source outage and its recovery each alert once", async () => {
  let state;
  for (const n of [34, null, "45", {}, 49, 50]) state = await step(n, state);
  assert.deepEqual(events(state), ["unavailable", "recovered"]);
  assert.equal(state.pending[1].after.status, "fails");
});
test("a recovery keeps the last reading from before the outage", async () => {
  let state;
  for (const n of ["v1", null, null, "v2"]) state = await step(n, state, raw);
  assert.deepEqual(events(state), ["unavailable", "recovered"]);
  const lastValid = { status: "observed", value: "v1" };
  assert.deepEqual(state.pending[1].lastValid, lastValid);
  assert.equal("lastValid" in state.checks[0], false);
  for (const n of [null, "v2"]) state = await step(n, state, raw);
  assert.equal(state.pending[3].lastValid.value, "v2");
  state = await step("v1", await step(null, null, raw), raw);
  assert.equal("lastValid" in state.pending[1], false);
});
test("unsafe values and type mismatches cannot pass", async () => {
  for (const n of [
    "35",
    "",
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
    "a\x1b",
    null,
    [],
    undefined,
  ]) {
    assert.equal((await step(n)).checks[0].after.status, "unknown");
  }
});
test("JSON Pointer escapes, array indexes and own properties", async () => {
  const lookup = async (pointer) =>
    (
      await poll(
        [{ ...raw, pointer }],
        null,
        async () => ({ document: { "a/b": [{ "~": 9 }] } }),
        "now",
      )
    ).checks[0].after;
  assert.equal((await lookup("/a~1b/0/~0")).value, 9);
  for (const p of ["/a~1b/00", "/a~1b/length", "/toString"])
    assert.equal((await lookup(p)).status, "unknown");
});
test("fail on misspelled fields, invalid rules, bad pointers and duplicate ids", () => {
  for (const bad of [
    { ...base, unexpected: 1 },
    { ...base, rule: "changes" },
    { ...raw, rule: "eq" },
    { ...raw, id: "" },
    { ...raw, pointer: "/a~9" },
    { ...raw, citation: "x\ny" },
    { ...raw, rule: "gte", target: true },
  ]) {
    assert.throws(() => validate([bad]));
  }
  assert.throws(() => validate([base, base]));
  assert.throws(() => validate([]));
});
test("rejects credentials, query, fragment, port, HTTP and path escapes", () => {
  for (const source of [
    "https://a:b@example.com/",
    "https://example.com/?a",
    "https://example.com/#s",
    "https://example.com:8080/a",
    "http://example.com/a",
    "../x",
    "/x",
    "a/../b",
    "file:///a",
  ]) {
    assert.throws(() => validate([{ ...raw, source }]));
  }
});
test("HTTP errors and oversize responses remain unknown and redirects are disabled", async (t) => {
  const source = "https://example.com/a";
  const mock = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("no", { status: 429 }),
  );
  assert.deepEqual(await readSource(".", source), { error: "HTTP 429" });
  assert.equal(mock.mock.calls[0].arguments[1].redirect, "error");
  mock.mock.mockImplementation(async () => new Response("x".repeat(1048577)));
  assert.match((await readSource(".", source)).error, /exceeds/);
});
