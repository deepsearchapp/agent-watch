import { createHash } from "node:crypto";

const scalar = (x) =>
  ["string", "boolean"].includes(typeof x) ||
  (typeof x === "number" &&
    Number.isFinite(x) &&
    Math.abs(x) <= Number.MAX_SAFE_INTEGER);
// A price such as "16.99", as most shops give it.
const decimal = (x) =>
  typeof x === "string" && /^-?\d+(\.\d+)?$/.test(x) && scalar(Number(x));
const short = (s) =>
  typeof s === "string" &&
  s.trim() &&
  s.length <= 512 &&
  !/[\p{Cc}\p{Cf}]/u.test(s);

// An address that can be a source, so it holds no credentials or query.
export function canonical(source) {
  if (!short(source) || !URL.canParse(source)) return false;
  const url = new URL(source);
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    !/[?#\\]/.test(source) &&
    url.href === source
  );
}

const compare = {
  eq: (value, target) => value === target,
  lt: (value, target) => Number(value) < Number(target),
  lte: (value, target) => Number(value) <= Number(target),
  gt: (value, target) => Number(value) > Number(target),
  gte: (value, target) => Number(value) >= Number(target),
};

export function validate(list) {
  if (!Array.isArray(list) || !list.length || list.length > 100)
    throw Error("Supply an array of 1 to 100 subscriptions.");
  const ids = new Set();
  for (const [i, item] of list.entries()) {
    const bad = (reason) => {
      throw Error("Subscription " + (i + 1) + " — " + reason);
    };
    if (
      !item ||
      typeof item !== "object" ||
      Object.keys(item).some(
        (key) =>
          !["id", "citation", "source", "pointer", "rule", "target"].includes(
            key,
          ),
      )
    )
      bad("unexpected fields");
    const { id, citation, source, pointer, rule, target } = item;
    if (!short(id) || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) || ids.has(id))
      bad("invalid or duplicate id");
    ids.add(id);
    if (!short(citation) || !short(source))
      bad("supply a short citation and source");
    if (source.startsWith("https://")) {
      if (!canonical(source))
        bad(
          "use a canonical HTTPS URL without credentials, query, port or fragment",
        );
    } else if (
      source.startsWith("/") ||
      /[:\\]/.test(source) ||
      source.split("/").includes("..")
    ) {
      bad("use a relative path below the watch file or an HTTPS URL");
    }
    if (
      !short(pointer) ||
      !pointer.startsWith("/") ||
      /~(?![01])/.test(pointer)
    )
      bad("use a JSON Pointer such as /shipping/freeFromUSD");
    if (rule === "changes" && target === undefined) continue;
    if (
      rule === "eq" &&
      scalar(target) &&
      (typeof target !== "string" || short(target))
    )
      continue;
    if (
      ["lt", "lte", "gt", "gte"].includes(rule) &&
      ((typeof target === "number" && scalar(target)) || decimal(target))
    )
      continue;
    bad(
      "use changes alone, eq with a scalar, or lt/lte/gt/gte with a number or a decimal in quotes",
    );
  }
  return list;
}

const has = (value, key) =>
  value !== null &&
  typeof value === "object" &&
  Object.hasOwn(value, key) &&
  (!Array.isArray(value) || /^(0|[1-9]\d*)$/.test(key));

// In a list, sku=pro stands for the one entry whose sku is pro.
function step(value, key) {
  const named = Array.isArray(value) && /^([^=]+)=(.*)$/.exec(key);
  if (!named) {
    if (!has(value, key)) throw Error("missing field");
    return value[key];
  }
  const [, field, name] = named;
  const found = value.filter(
    (entry) =>
      has(entry, field) &&
      scalar(entry[field]) &&
      String(entry[field]) === name,
  );
  if (found.length !== 1)
    throw Error(found.length ? "several matching entries" : "missing entry");
  return found[0];
}

function select(document, pointer) {
  let value = document;
  for (const segment of pointer.slice(1).split("/"))
    value = step(value, segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (!scalar(value) || (typeof value === "string" && !short(value)))
    throw Error("invalid value");
  return value;
}

function observe(watch, result) {
  if (result.error) return { status: "unknown", reason: result.error };
  try {
    const value = select(result.document, watch.pointer);
    const { rule, target } = watch;
    if (rule === "changes") return { status: "observed", value };
    if (typeof value !== typeof target)
      throw Error("wrong type (" + typeof value + ")");
    if (rule !== "eq" && typeof value === "string" && !decimal(value))
      throw Error("not a decimal");
    return { status: compare[rule](value, target) ? "passes" : "fails", value };
  } catch (e) {
    return { status: "unknown", reason: e.message };
  }
}

function transition(before, after) {
  if (after.status === "unknown")
    return before?.status === "unknown" ? null : "unavailable";
  if (!before) return after.status === "fails" ? "failed" : null;
  if (before.status === "unknown") return "recovered";
  if (after.status === "observed")
    return before.value !== after.value ? "changed" : null;
  if (before.status === after.status) return null;
  return after.status === "fails" ? "failed" : "restored";
}

export function signature(list) {
  return createHash("sha256").update(JSON.stringify(list)).digest("hex");
}

// The list can change between two checks. A reading belongs to what was read and compared, not to its place.
const same = (check, watch) =>
  ["id", "source", "pointer", "rule", "target"].every(
    (key) => check[key] === watch[key],
  );

// Read each distinct source once. Every citation sees the same snapshot.
export async function poll(list, previous, read, now) {
  const sources = new Map();
  for (const { source } of list) {
    if (!sources.has(source)) sources.set(source, await read(source));
  }
  const pending = [...(previous?.pending ?? [])];
  let sequence = previous?.sequence ?? 0;
  const checks = list.map((watch) => {
    const check = previous?.checks.find((old) => same(old, watch));
    const before = check?.after ?? null;
    const after = observe(watch, sources.get(watch.source));
    const event = transition(before, after);
    // An outage must not hide that the value changed in the meantime.
    const valid = before?.status === "unknown" ? check.lastValid : before;
    const lastValid = valid ? { lastValid: valid } : {};
    if (event)
      pending.push({
        number: ++sequence,
        time: now,
        event,
        ...watch,
        ...(event === "recovered" ? lastValid : {}),
        before,
        after,
      });
    return {
      ...watch,
      ...(after.status === "unknown" ? lastValid : {}),
      after,
    };
  });
  return {
    version: 1,
    // Version 1.1.3 and older refuse a state without it.
    config: signature(list),
    checkedAt: now,
    checks,
    sequence,
    pending,
  };
}
