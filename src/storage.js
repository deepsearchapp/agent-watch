import {
  readFile,
  realpath,
  stat,
  writeFile,
  rename,
  unlink,
  open,
} from "node:fs/promises";
import { resolve, dirname, relative, isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { poll, signature, validate } from "./watch.js";

const limit = 1024 * 1024;
const decode = (bytes) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);

async function local(path) {
  const info = await stat(path);
  if (!info.isFile() || info.size > limit)
    throw Error("Expected a regular file up to 1 MiB.");
  return decode(await readFile(path));
}

async function remote(source) {
  const response = await fetch(source, {
    headers: { accept: "application/json", "user-agent": "agent-watch/1.0" },
    redirect: "error",
    credentials: "omit",
    signal: AbortSignal.timeout(10000),
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    return { error: "HTTP " + response.status };
  }
  let total = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > limit) return { error: "response exceeds 1 MiB" };
    chunks.push(chunk);
  }
  return { raw: decode(Buffer.concat(chunks)) };
}

export async function readSource(root, source) {
  let raw;
  try {
    if (source.startsWith("https://")) {
      const response = await remote(source);
      if (response.error) return response;
      raw = response.raw;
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
    return { error: "invalid JSON" };
  }
}

async function load(path, list) {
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
  if (state.config !== signature(list))
    throw Error(
      "Subscriptions changed. Restore the previous list or start a separate watch file.",
    );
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

export async function run(command, file, number, allowed) {
  const config = await realpath(file);
  const root = dirname(config);
  let list;
  try {
    list = JSON.parse(await local(config));
  } catch {
    throw Error("Expected a UTF-8 JSON watch file up to 1 MiB.");
  }
  validate(list);
  const path = config + ".watch-state";
  const lock = path + ".lock";
  let handle;
  try {
    if (command !== "inbox") {
      try {
        handle = await open(lock, "wx", 0o600);
      } catch (e) {
        if (e.code === "EEXIST")
          throw Error(
            "Watch file busy. Check for a running writer or a stale lock.",
          );
        throw e;
      }
    }
    let state = await load(path, list);
    if (command === "check") {
      for (const { source } of list) {
        if (
          source.startsWith("https://") &&
          !allowed.includes(new URL(source).hostname)
        )
          throw Error(
            "Review each HTTPS host and repeat --allow HOST for each one.",
          );
      }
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
    if (handle) await save(path, state);
    return state;
  } finally {
    if (handle) {
      await handle.close();
      await unlink(lock);
    }
  }
}
