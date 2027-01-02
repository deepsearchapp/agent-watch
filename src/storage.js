import { isUtf8 } from "node:buffer";
import {
  readFile,
  readlink,
  realpath,
  stat,
  writeFile,
  rename,
  unlink,
} from "node:fs/promises";
import { hostname, uptime } from "node:os";
import { basename, resolve, dirname, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { pageFacts } from "./page.js";
import { canonical, poll, signature, validate } from "./watch.js";

const limit = 16 * 1024 * 1024;
const isPage = (start) => /^(?:\xef\xbb\xbf|\ufeff)?\s*</.test(start);

// JSON is UTF-8. A web page can name another character set in its header or near its beginning.
function decode(bytes, type = "") {
  const start = bytes.toString("latin1", 0, 4096);
  const page = isPage(start);
  const charset = (text) => /charset\s*=\s*["']?([\w:-]+)/i.exec(text)?.[1];
  const named =
    page &&
    (charset(type) ?? charset(/<meta\s[^<>]*charset[^<>]*>/i.exec(start)));
  const isUtf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  const old = page && !isUtf8(bytes) ? "windows-1252" : "utf-8";
  const usual = isUtf16 ? "utf-16le" : old;
  return new TextDecoder(named || usual, { fatal: !page }).decode(bytes);
}

async function local(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit)
    throw Error("Expected a regular file up to 16 MiB.");
  return decode(await readFile(path));
}

async function remote(source) {
  try {
    const response = await fetch(source, {
      headers: {
        accept: "application/json, text/html;q=0.9",
        "user-agent": "agent-watch/1.3",
      },
      redirect: "manual",
      credentials: "omit",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      const error = "HTTP " + response.status;
      const location = response.headers.get("location");
      if (!location || !URL.canParse(location, source)) return { error };
      const { href, host } = new URL(location, source);
      return {
        error: error + ", redirects to " + (canonical(href) ? href : host),
      };
    }
    let total = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > limit) return { error: "response exceeds 16 MiB" };
      chunks.push(chunk);
    }
    const type = response.headers.get("content-type") ?? "";
    return { bytes: Buffer.concat(chunks), type };
  } catch (error) {
    // Node.js only says "fetch failed". The reason is behind it, such as a proxy that blocks the host.
    while (error.cause) error = error.cause;
    return {
      error:
        "could not reach " +
        new URL(source).host +
        ": " +
        (error.message || error.code),
    };
  }
}

export async function readSource(root, source) {
  let raw;
  try {
    if (source.startsWith("https://")) {
      const response = await remote(source);
      if (response.error) return response;
      raw = decode(response.bytes, response.type);
    } else {
      const file = await realpath(resolve(root, source));
      const path = relative(root, file);
      if (isAbsolute(path) || path.split(/[\\/]/)[0] === "..")
        return { error: "outside watch directory" };
      raw = await local(file);
    }
  } catch {
    return { error: "unreadable source" };
  }
  try {
    return { document: JSON.parse(raw) };
  } catch {
    if (!isPage(raw)) return { error: "invalid JSON" };
  }
  const document = pageFacts(raw);
  return document.length ? { document } : { error: "page without JSON-LD" };
}

function requireHost(source, allowed) {
  if (!allowed.includes(new URL(source).hostname))
    throw Error("Review each HTTPS host and repeat --allow HOST for each one.");
}

// Here the person who runs the command names the source, not a file that somebody else may have written.
export async function open(source, allowed = []) {
  if (!/^https?:/i.test(source)) {
    const file = await realpath(source);
    return readSource(dirname(file), basename(file));
  }
  if (!canonical(source))
    throw Error(
      "Use a canonical HTTPS URL without port, fragment, credentials or a parameter for them, such as api_key.",
    );
  if (allowed.length) requireHost(source, allowed);
  return readSource("", source);
}

async function load(path) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch {
    throw Error("Unreadable watch state.");
  }
  const { digest, ...data } = state ?? {};
  if (state?.version !== 1 || signature(data) !== digest)
    throw Error("Damaged watch state.");
  return data;
}

async function save(path, data) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(
      temp,
      JSON.stringify({ ...data, digest: signature(data) }),
      { mode: 0o600, flag: "wx" },
    );
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}

// A lock names its process, so that one left behind differs from one in use.
// Containers can share a hostname but number their processes separately.
async function owner(pid) {
  const container = await readlink("/proc/self/ns/pid").catch(() => "");
  return [pid, container, hostname()].join(" ");
}

async function abandoned(lock) {
  const name = await readFile(lock, "utf8");
  const pid = parseInt(name, 10);
  const age = (Date.now() - (await stat(lock)).mtimeMs) / 1000;
  // Another machine, another container or an older version made it. With 10
  // seconds for each of 100 sources, no check takes 20 minutes.
  if (name !== (await owner(pid))) return age > 20 * 60;
  // Since a restart, another process may have the same number.
  if (pid === process.pid || age > uptime()) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    // It may just have finished, and the lock may be a new one by now.
    return e.code === "ESRCH" && (await readFile(lock, "utf8")) === name;
  }
}

async function acquire(lock) {
  const create = async (path) =>
    writeFile(path, await owner(process.pid), { mode: 0o600, flag: "wx" });
  try {
    return await create(lock);
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const busy = Error(
    "Watch file busy. Check for a running writer or a stale lock.",
  );
  // Only the writer that creates this file may replace the lock.
  const next = lock + ".next";
  await create(next).catch(() => {
    throw busy;
  });
  try {
    if (await abandoned(lock)) return await rename(next, lock);
  } catch {
    // The lock is gone by now or can't be replaced.
  }
  await unlink(next).catch(() => {});
  throw busy;
}

export async function run(command, file, number, allowed) {
  const config = await realpath(file);
  const root = dirname(config);
  let list;
  try {
    list = JSON.parse(await local(config));
  } catch {
    throw Error("Expected a UTF-8 JSON watch file up to 16 MiB.");
  }
  validate(list);
  const path = config + ".watch-state";
  const lock = path + ".lock";
  const writes = command !== "inbox";
  if (writes) await acquire(lock);
  try {
    let state = await load(path);
    if (command === "check") {
      for (const { source } of list)
        if (source.startsWith("https://")) requireHost(source, allowed);
      state = await poll(
        list,
        state,
        (source) => readSource(root, source),
        new Date().toISOString(),
      );
    } else if (!state) throw Error("Run check first.");
    else if (command === "ack") {
      const index = state.pending.findIndex((item) => item.number === number);
      if (index === -1) throw Error("No pending alert with that number.");
      state.pending.splice(index, 1);
    }
    if (writes) await save(path, state);
    return state;
  } finally {
    if (writes) await unlink(lock);
  }
}
