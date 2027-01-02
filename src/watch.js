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

// An address that can be a source. It is stored and shown, so it must not hold a secret.
const secret =
  /^(?:key|auth|authorization|pass|passphrase|pwd|sig|app[-_]?id)$|(?:api|access|app|auth|client|licen[cs]e|private|registration|secret|subscription)[-_]?key$|(?:token|secret|password|passwd|signature|credentials?|sess(?:ion)?[-_]?id)$/i;
export function canonical(source) {
  if (!short(source) || !URL.canParse(source)) return false;
  const url = new URL(source);
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.port &&
    !/[#\\]/.test(source) &&
    url.href === source &&
    ![...url.searchParams.keys()].some((name) => secret.test(name))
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
          "use a canonical HTTPS URL without port, fragment, credentials or a parameter for them, such as api_key",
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

// Fields that name an entry of a list. The first one in the list of facts on a web page is @type.
const names =
  "id _id uuid guid sku slug key code symbol identifier name title @type url uri @id".split(
    " ",
  );
// People paste a pointer into a JSON file, so a name has no quotation mark or backslash.
const plain = /^[^=]+=[\p{L}\p{M}\p{N} _.:,+/#?=%@&()!*'–—-]{1,100}$/u;

function namesIn(list, fields) {
  const named = (entry, key) =>
    has(entry, key) && scalar(entry[key]) ? key + "=" + entry[key] : "";
  const count = new Map();
  for (const entry of list)
    for (const key of Object.keys(entry ?? {})) {
      const name = named(entry, key);
      count.set(name, (count.get(name) ?? 0) + 1);
    }
  return (entry, position) => {
    if (!entry || typeof entry !== "object") return position;
    const keys = Object.keys(entry);
    return (
      fields
        .map((field) => keys.find((key) => key.toLowerCase() === field))
        // Without such a field, an entry often starts with its name, like {"cycle":"22","eol":…}.
        // If it's the only one, that may just as well be a date, which is another one tomorrow.
        .concat(
          list.length > 1 && typeof entry[keys[0]] === "string" ? keys[0] : [],
        )
        .map((key) => named(entry, key))
        .find((name) => count.get(name) === 1 && plain.test(name)) ?? position
    );
  };
}

// Every value that a subscription can watch, with a pointer that stays when a list changes its order.
export function values(document) {
  const found = [];
  const visit = (value, pointer) => {
    if (scalar(value)) {
      if (short(pointer) && (typeof value !== "string" || short(value)))
        found.push({ pointer, value });
    } else if (value && typeof value === "object" && pointer.length < 512) {
      const fields = value === document ? ["@type", ...names] : names;
      const nameOf = Array.isArray(value) && namesIn(value, fields);
      for (const [key, item] of Object.entries(value)) {
        const part = nameOf ? nameOf(item, key) : key;
        visit(
          item,
          pointer + "/" + part.replaceAll("~", "~0").replaceAll("/", "~1"),
        );
      }
    }
  };
  visit(document, "");
  return found;
}

const types = {
  number: "a number",
  string: "text",
  boolean: "true or false",
};

function observe(watch, result) {
  if (result.error) return { status: "unknown", reason: result.error };
  try {
    const value = select(result.document, watch.pointer);
    const { rule, target } = watch;
    if (rule === "changes") return { status: "observed", value };
    if (typeof value !== typeof target)
      throw Error(
        "wrong type (the source gives " +
          types[typeof value] +
          ", the target is " +
          types[typeof target] +
          ")",
      );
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
    // Older versions refuse a state without it.
    config: signature(list),
    checkedAt: now,
    checks,
    sequence,
    pending,
  };
}
