#!/usr/bin/env node
import "./proxy.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { open, run } from "./storage.js";
import { validate, values, poll } from "./watch.js";

const usage = `Agent Watch · subscribe to changes in cited JSON facts

  agent-watch demo
  agent-watch read SOURCE [--allow HOST]
  agent-watch check FILE [--quiet] [--allow HOST ...]
  agent-watch inbox FILE
  agent-watch ack FILE NUMBER
  agent-watch --version

Add --json to any command. read lists the values in a JSON source or a web page,
each with its pointer. check polls once. With --quiet, it prints nothing if it
exits 0, which suits cron. inbox and ack work offline.
Exit 0 clear, 1 usage/storage error, 2 pending alert, 3 unavailable source.
demo and successful ack exit 0. Acknowledging never edits the source.`;

async function demo() {
  const fixture = async (name) =>
    JSON.parse(await readFile(new URL("../examples/" + name, import.meta.url)));
  const list = validate(await fixture("watches.json"));
  const initial = await poll(
    list,
    null,
    async () => ({ document: await fixture("store.json") }),
    "morning",
  );
  return poll(
    list,
    initial,
    async () => ({ document: await fixture("updated.json") }),
    "afternoon",
  );
}

function render(state, file) {
  const describe = (result) =>
    result
      ? (result.reason ?? JSON.stringify(result.value)) +
        " (" +
        result.status +
        ")"
      : "no reading";
  const lines = ["Checked " + state.checkedAt];
  for (const check of state.checks) {
    lines.push(
      "  " + check.id + "   " + describe(check.after) + "   " + check.citation,
    );
  }
  lines.push("", state.pending.length + " pending");
  for (const alert of state.pending) {
    lines.push(
      "#" +
        alert.number +
        " " +
        alert.event +
        " · " +
        alert.time +
        " · " +
        alert.citation,
      "  " +
        alert.source +
        "#" +
        alert.pointer +
        "   " +
        alert.rule +
        " " +
        (alert.target ?? ""),
      "  " +
        (alert.lastValid ? describe(alert.lastValid) + " → " : "") +
        describe(alert.before) +
        " → " +
        describe(alert.after),
    );
  }
  // A scheduled check repeats an alert until somebody acknowledges it. Say how.
  if (file && state.pending.length)
    lines.push(
      "",
      `After review: node "${process.argv[1]}" ack "${resolve(file)}" ${state.pending[0].number}`,
    );
  return lines.join("\n");
}

const args = process.argv.slice(2);
const json = args.includes("--json");
if (json) args.splice(args.indexOf("--json"), 1);
const [command, ...rest] = args;
const needs = new Map([
  ["demo", []],
  ["read", ["SOURCE"]],
  ["check", ["FILE"]],
  ["inbox", ["FILE"]],
  ["ack", ["FILE", "NUMBER"]],
]);
const misuse = (problem) => Error(problem + "\n\n" + usage);

async function main() {
  if (!command || args.includes("--help") || args.includes("-h")) {
    console.log(json ? JSON.stringify({ usage }) : usage);
    return;
  }
  if (command === "--version") {
    const { version } = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url)),
    );
    console.log(json ? JSON.stringify({ version }) : version);
    return;
  }
  if (!needs.has(command)) throw misuse("Unknown command: " + command);
  const quiet = command === "check" && rest.includes("--quiet");
  if (quiet) rest.splice(rest.indexOf("--quiet"), 1);
  const allowed = [];
  while (["read", "check"].includes(command) && rest.includes("--allow")) {
    const [, host] = rest.splice(rest.indexOf("--allow"), 2);
    if (!host || host.startsWith("-")) throw misuse("Missing HOST");
    allowed.push(host);
  }
  const wanted = needs.get(command);
  const extra = rest.find((arg) => arg.startsWith("-")) ?? rest[wanted.length];
  if (extra) throw misuse("Unexpected argument: " + extra);
  const missing = wanted[rest.length];
  if (missing) throw misuse("Missing " + missing);
  const [file, number] = rest;
  if (number && !/^[1-9]\d*$/.test(number))
    throw misuse("Not the number of an alert: " + number);
  if (command === "read") {
    const { error, document } = await open(file, allowed);
    if (error) process.exitCode = 3;
    const found = error ? [] : values(document);
    if (json) console.log(JSON.stringify(error ? { error } : { values: found }));
    else if (error) console.error(error);
    else
      for (const { pointer, value } of found)
        console.log(pointer + "   " + JSON.stringify(value));
    return;
  }
  const state =
    command === "demo"
      ? await demo()
      : await run(command, file, Number(number), allowed);
  if (command === "check" || command === "inbox") {
    if (state.checks.some((check) => check.after.status === "unknown"))
      process.exitCode = 3;
    else if (state.pending.length) process.exitCode = 2;
  }
  if (!quiet || process.exitCode)
    console.log(json ? JSON.stringify(state) : render(state, file));
}

main().catch((error) => {
  const message = error.code
    ? "File operation failed (" + error.code + ")"
    : error.message;
  if (json) console.log(JSON.stringify({ error: message }));
  else console.error(message);
  process.exitCode = 1;
}).finally(() => {
  // A proxy can keep the connection of a request that timed out for minutes, and Node.js would wait for that.
  process.stdout.write("", () => process.exit());
});
