import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
  symlinkSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir, uptime } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "watches.json");
  const state = file + ".watch-state";
  const source = join(dir, "store.json");
  const example = (name) =>
    readFileSync(new URL("../examples/" + name + ".json", import.meta.url));
  writeFileSync(file, example("watches"));
  const price = (value) =>
    writeFileSync(source, JSON.stringify({ shipping: { freeFromUSD: value } }));
  price(35);
  const call = (code, ...args) => {
    const out = spawnSync(process.execPath, [cli, ...args, "--json"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(out.status, code, out.stdout + out.stderr);
    assert.equal(out.stderr, "");
    return JSON.parse(out.stdout);
  };
  return { call, file, state, price, source, example };
}
test("demo shows exactly the affected citation without writing state", (t) => {
  const { call, state } = setup(t);
  const demo = call(0, "demo");
  assert.deepEqual(
    demo.pending.map((a) => a.id),
    ["starter"],
  );
  assert.equal(existsSync(state), false);
});
test("pending survives repeats and can be acknowledged offline", (t) => {
  const { call, file, state, price, source } = setup(t);
  call(0, "check", file);
  if (process.platform !== "win32")
    assert.equal(statSync(state).mode & 0o777, 0o600);
  price(50);
  const a = call(2, "check", file);
  const repeated = call(2, "check", file);
  assert.deepEqual(repeated.pending, a.pending);
  rmSync(source);
  assert.deepEqual(call(2, "inbox", file), repeated);
  assert.deepEqual(call(0, "ack", file, "1").pending, []);
  call(1, "ack", file, "1");
  price(55);
  assert.equal(call(0, "check", file).checks[0].after.status, "fails");
  price(35);
  assert.equal(call(2, "check", file).pending[0].number, 2);
});
test("a quiet check speaks only when something needs attention, and says how to settle it", (t) => {
  const { file, price, source } = setup(t);
  const check = (...args) => {
    const all = [cli, "check", file, "--quiet", ...args];
    const out = spawnSync(process.execPath, all, { encoding: "utf8" });
    return [out.status, out.stdout + out.stderr];
  };
  assert.deepEqual(check(), [0, ""]);
  assert.deepEqual(check("--json"), [0, ""]);
  price(50);
  const [status, text] = check();
  assert.equal(status, 2);
  assert.match(text, /35 \(passes\) → 50 \(fails\)/);
  assert.equal(JSON.parse(check("--json")[1]).pending.length, 1);
  const [, command] = /After review: (node .* 1)\r?\n$/.exec(text);
  assert.match(execSync(command, { encoding: "utf8" }), /0 pending/);
  // The failure is still there, but somebody has seen it.
  assert.deepEqual(check(), [0, ""]);
  rmSync(source);
  const [code, outage] = check();
  assert.equal(code, 3);
  assert.match(outage, /unreadable source/);
});
test("ack one leaves the other alert intact", (t) => {
  const { call, file, price } = setup(t);
  price(61);
  call(2, "check", file);
  assert.deepEqual(
    call(0, "ack", file, "2").pending.map((a) => a.number),
    [1],
  );
});
test("bad JSON triggers one unavailable event per rule, then recovery", (t) => {
  const { call, file, price, source } = setup(t);
  writeFileSync(source, "{");
  call(3, "check", file);
  assert.equal(call(3, "check", file).pending.length, 2);
  price(45);
  assert.equal(call(2, "check", file).pending[2].event, "recovered");
});
test("files that Windows PowerShell saved as UTF-16 are read", (t) => {
  const { call, file, source } = setup(t);
  for (const path of [file, source])
    writeFileSync(path, "\ufeff" + readFileSync(path, "utf8"), "utf16le");
  assert.equal(call(0, "check", file).checks[0].after.value, 35);
});
test("the inbox shows what changed during an outage", (t) => {
  const { call, file, price, source } = setup(t);
  call(0, "check", file);
  writeFileSync(source, "{");
  call(3, "check", file);
  price(50);
  call(2, "check", file);
  const { stdout } = spawnSync(process.execPath, [cli, "inbox", file]);
  assert.match(
    stdout.toString(),
    /35 \(passes\) → invalid JSON \(unknown\) → 50 \(fails\)/,
  );
});
test("a price on a web page is found with read and watched with check", (t) => {
  const { call, file, source, example } = setup(t);
  assert.deepEqual(call(0, "read", source).values, [
    { pointer: "/shipping/freeFromUSD", value: 35 },
  ]);
  const page = source.replace("store.json", "kettle.html");
  const kettle = readFileSync(
    new URL("../examples/kettle.html", import.meta.url),
    "utf8",
  );
  writeFileSync(page, kettle);
  const { stdout } = spawnSync(process.execPath, [cli, "read", page]);
  const line = '/@type=Product/offers/price   "34.90"';
  assert.ok(stdout.toString().split(/\r?\n/).includes(line));
  const watch = { ...JSON.parse(example("watches"))[0], source: "kettle.html" };
  const [pointer] = line.split("   ");
  const rule = { pointer, rule: "gte", target: "30.00" };
  writeFileSync(file, JSON.stringify([{ ...watch, ...rule }]));
  call(0, "check", file);
  writeFileSync(page, kettle.replace('"34.90"', '"29.90"'));
  assert.equal(call(2, "check", file).pending[0].after.value, "29.90");
  writeFileSync(page, "<p>Only $29.90");
  const { error } = call(3, "read", page);
  assert.equal(error, "page without JSON-LD");
  assert.equal(call(3, "check", file).checks[0].after.reason, error);
  call(1, "read", "https://shop.example/a?token=c");
  call(1, "read", "missing.json");
});
test("a web page is read in its own character set", (t) => {
  const { call, source } = setup(t);
  const page = source.replace("store.json", "page.html");
  const name = (head, bytes) => {
    const [before, after] = ['{"name":"', '"}</script>'];
    const json = head + '<script type="application/ld+json">' + before;
    writeFileSync(
      page,
      Buffer.concat([
        Buffer.from(json),
        Buffer.from(bytes),
        Buffer.from(after),
      ]),
    );
    return call(0, "read", page).values[0].value;
  };
  const meta = (charset) => `<!doctype html><meta charset="${charset}">`;
  assert.equal(name(meta("Shift_JIS"), [0x89, 0xbf, 0x8a, 0x69]), "価格");
  assert.equal(name(meta("EUC-JP"), [0xb2, 0xc1, 0xb3, 0xca]), "価格");
  assert.equal(name("\ufeff<p>", Buffer.from("価格")), "価格");
  assert.equal(name("<p>", [0x43, 0x61, 0x66, 0xe9]), "Café");
  // The header counts more than the page.
  const answer = `data:text/javascript,globalThis.fetch=async()=>new Response(Uint8Array.from([${[
    ...readFileSync(page),
  ]}]),{headers:{"content-type":"text/html;charset=windows-1251"}})`;
  const args = [cli, "read", "https://shop.example/", "--json"];
  const { stdout } = spawnSync(process.execPath, ["--import", answer, ...args]);
  assert.equal(JSON.parse(stdout).values[0].value, "Cafй");
});
test("JSON is preferred, and a web page is accepted", (t) => {
  const { file, example } = setup(t);
  writeFileSync(file, example("live"));
  const answer =
    "data:text/javascript,globalThis.fetch=async(url,{headers})=>new Response(JSON.stringify({tag_name:headers.accept}))";
  const args = [cli, "check", file, "--allow", "api.github.com", "--json"];
  const { stdout } = spawnSync(process.execPath, ["--import", answer, ...args]);
  const { value } = JSON.parse(stdout).checks[0].after;
  assert.equal(value, "application/json, text/html;q=0.9");
});
test("a competing writer cannot overwrite state or remove the lock", (t) => {
  const { call, file, state } = setup(t);
  call(0, "check", file);
  const old = readFileSync(state);
  writeFileSync(state + ".lock", "busy");
  assert.match(call(1, "check", file).error, /busy/);
  assert.deepEqual(readFileSync(state), old);
  assert.ok(existsSync(state + ".lock"));
  call(0, "inbox", file);
});
test("a lock left behind is replaced, one in use is not", async (t) => {
  const { call, file, state, example } = setup(t);
  const lock = state + ".lock";
  const stuck =
    "data:text/javascript,globalThis.fetch=()=>new Promise(()=>setInterval(()=>{},9))";
  writeFileSync(file, example("live"));
  const check = spawn(process.execPath, [
    ...["--import", stuck, cli, "check", file],
    ...["--allow", "api.github.com"],
  ]);
  t.after(() => check.kill("SIGKILL"));
  while (check.exitCode === null && !existsSync(lock)) await setTimeout(10);
  assert.match(call(1, "ack", file, "1").error, /busy/);
  const owner = readFileSync(lock, "utf8");
  check.kill("SIGKILL");
  await once(check, "exit");
  assert.match(call(1, "ack", file, "1").error, /Run check first/);
  assert.equal(existsSync(lock), false);

  writeFileSync(file, example("watches"));
  const running = owner.replace(check.pid, process.pid);
  for (const [name, age, code] of [
    [running, uptime() / 2, 1],
    [running, uptime() + 60, 0],
    ["1 another-machine", 0, 1],
    ["1 another-machine", 21 * 60, 0],
    ["", 0, 1],
    ["", 21 * 60, 0],
  ]) {
    writeFileSync(lock, name);
    const time = Date.now() / 1000 - age;
    utimesSync(lock, time, time);
    call(code, "check", file);
    assert.equal(existsSync(lock), code === 1);
    assert.equal(existsSync(lock + ".next"), false);
  }
});
test("changed subscriptions cannot reinterpret the queue", (t) => {
  const { call, file, price } = setup(t);
  const list = JSON.parse(readFileSync(file));
  call(0, "check", file);
  price(50);
  const { pending } = call(2, "check", file);
  const save = (edited) => writeFileSync(file, JSON.stringify(edited));
  save([
    { ...list[1], target: 40 },
    { ...list[0], citation: "Corrected" },
  ]);
  assert.deepEqual(call(2, "inbox", file).pending, pending);
  const edited = call(2, "check", file);
  assert.deepEqual(edited.pending.slice(0, 1), pending);
  assert.deepEqual(
    edited.pending.map(({ id, target }) => [id, target]),
    [
      [list[0].id, list[0].target],
      [list[1].id, 40],
    ],
  );
  assert.equal(edited.checks[1].citation, "Corrected");
  save([list[1]]);
  call(0, "ack", file, "2");
  assert.equal(call(2, "check", file).pending.length, 1);
});
test("accidental state edits do not silently reset alerts", (t) => {
  const { call, file, state } = setup(t);
  call(0, "check", file);
  writeFileSync(state, readFileSync(state, "utf8").replace("starter", "other"));
  assert.match(call(1, "check", file).error, /Damaged/);
});
test("no implicit host access or state creation", (t) => {
  const { call, file, state, example } = setup(t);
  writeFileSync(file, example("live"));
  assert.match(call(1, "check", file, "--allow", "github.com").error, /allow/);
  assert.equal(existsSync(state), false);
});
test("--version prints the version in package.json", (t) => {
  const { call } = setup(t);
  const { version } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url)),
  );
  assert.deepEqual(call(0, "--version"), { version });
});
test("missing state and invalid arguments return JSON errors", (t) => {
  const { call, file } = setup(t);
  for (const args of [
    ["inbox", file],
    ["check"],
    ["ack", file, "0"],
    ["check", file, "--allow"],
    ["unknown"],
  ])
    assert.ok(call(1, ...args).error);
});
test("a usage error names the argument that is wrong", (t) => {
  const { call, file } = setup(t);
  for (const [problem, ...args] of [
    ["Unknown command: unknown", "unknown"],
    ["Missing SOURCE", "read"],
    ["Missing HOST", "check", file, "--allow"],
    ["Missing NUMBER", "ack", file],
    ["Not the number of an alert: 0", "ack", file, "0"],
    ["Unexpected argument: --allow", "inbox", file, "--allow", "shop.example"],
    ["Unexpected argument: --quiet", "inbox", file, "--quiet"],
  ])
    assert.equal(call(1, ...args).error.split("\n")[0], problem);
  assert.ok(call(0, "read", "--help").usage);
});
test("read takes --allow, too, and then refuses any other host", () => {
  const answer =
    'data:text/javascript,globalThis.fetch=async()=>Response.json({price:"34.90"})';
  const read = (host) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        answer,
        cli,
        "read",
        "https://shop.example/",
        "--allow",
        host,
      ],
      { encoding: "utf8" },
    );
  assert.equal(read("shop.example").stdout, '/price   "34.90"\n');
  const { status, stderr } = read("other.example");
  assert.equal(status, 1);
  assert.match(stderr, /--allow HOST/);
});
test(
  "local symlinks cannot select a file outside the directory",
  { skip: process.platform === "win32" },
  (t) => {
    const { call, file, source } = setup(t);
    rmSync(source);
    symlinkSync(cli, source);
    assert.match(call(3, "check", file).checks[0].after.reason, /outside/);
  },
);
const needsProxySupport =
  !process.allowedNodeEnvironmentFlags.has("--use-env-proxy") &&
  "needs Node.js 22.21";
test(
  "the proxy from the environment is used, and a blocked host is named",
  { skip: needsProxySupport },
  async (t) => {
    const { file, example } = setup(t);
    const [watch] = JSON.parse(example("live"));
    writeFileSync(
      file,
      JSON.stringify([{ ...watch, source: "https://shop.example/a.json" }]),
    );
    const asked = [];
    const proxy = createServer().on("connect", (request, socket) => {
      asked.push(request.url);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = "127.0.0.1:" + proxy.address().port;
    const env = {
      ...process.env,
      https_proxy: address,
      HTTPS_PROXY: address,
      no_proxy: "",
      NO_PROXY: "",
      NODE_USE_ENV_PROXY: "",
    };
    const args = [cli, "check", file, "--allow", "shop.example", "--json"];
    const run = promisify(execFile)(process.execPath, args, { env });
    const { code, stdout } = await run.catch((error) => error);
    proxy.close();
    assert.deepEqual(asked, ["shop.example:443"]);
    assert.equal(code, 3);
    assert.match(
      JSON.parse(stdout).checks[0].after.reason,
      /^could not reach shop\.example: .*403/,
    );
  },
);
test("a proxy that answers in place of the host is recognized", (t) => {
  const { file, example } = setup(t);
  writeFileSync(file, example("live"));
  const blocked =
    'data:text/javascript,globalThis.fetch=async()=>new Response("",{status:403,headers:{"x-deny-reason":"host_not_allowed"}})';
  const args = [cli, "check", file, "--allow", "api.github.com", "--json"];
  const { status, stdout } = spawnSync(
    process.execPath,
    ["--import", blocked, ...args],
    { encoding: "utf8" },
  );
  assert.equal(status, 3);
  assert.equal(
    JSON.parse(stdout).checks[0].after.reason,
    "could not reach api.github.com: a proxy blocked the request",
  );
});
test(
  "a check ends with its answer or when it is stopped, even if the proxy never answers",
  { skip: needsProxySupport },
  async (t) => {
    const { file, example } = setup(t);
    writeFileSync(file, example("live"));
    const proxy = createServer().on("connect", (request, socket) => {
      socket.on("error", () => {});
      t.after(() => socket.destroy());
    });
    await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    t.after(() => proxy.close());
    const address = "127.0.0.1:" + proxy.address().port;
    const env = {
      ...process.env,
      https_proxy: address,
      HTTPS_PROXY: address,
      no_proxy: "",
      NO_PROXY: "",
      NODE_USE_ENV_PROXY: "",
    };
    const args = [cli, "check", file, "--allow", "api.github.com", "--json"];
    const soon =
      "data:text/javascript,const{timeout}=AbortSignal;AbortSignal.timeout=()=>timeout.call(AbortSignal,500)";
    const run = promisify(execFile)(
      process.execPath,
      ["--import", soon, ...args],
      { env, timeout: 10000 },
    );
    const { code, stdout } = await run.catch((error) => error);
    assert.equal(code, 3);
    assert.match(JSON.parse(stdout).checks[0].after.reason, /due to timeout/);

    // Windows can't replace one process with another, so there the second one goes on for a while.
    if (process.platform === "win32") return;
    const child = spawn(process.execPath, args, { env });
    await once(proxy, "connect");
    child.kill("SIGKILL");
    // The output stays open as long as any process can write to it.
    await once(child, "close", { signal: AbortSignal.timeout(5000) });
  },
);
