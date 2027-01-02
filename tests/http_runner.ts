/** Ordered replay of ikigai-web's version 2 HTTP contract. */
import { equal } from "@std/assert";
import { type parseResponse, type RequestSpec, send } from "./http_wire.ts";

type Body = "nonempty" | "problem" | { exact: string } | { line: string } | {
  contains: string[];
} | { json: unknown };
interface Case {
  id: string;
  spec: string;
  configuration?: "cors";
  request: RequestSpec;
  status: number;
  required: Record<string, string>;
  forbidden: string[];
  body: Body;
  capture?: string;
  writes?: number;
  calls?: number;
}
interface Behavior {
  status?: number;
  headers?: Record<string, string[]>;
  forbidden?: string[];
  body?: string;
}
interface Declaration {
  id: string;
  rule: string;
  behavior: Behavior;
  reason: string;
}

function fields(value: object, allowed: string[]) {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).some((k) => !allowed.includes(k))
  ) throw new Error(`Invalid fields in ${JSON.stringify(value)}`);
}

function read(raw: string) {
  if (/[^\p{ASCII}]|\r/u.test(raw)) {
    throw new Error("Use ASCII JSON with LF line endings");
  }
  const file = JSON.parse(raw);
  if (file.version !== 2) throw new Error("Expected HTTP suite version 2");
  return file;
}

// JSON.parse validates syntax but keeps only the last value of a repeated
// name. Scan the validated source for object boundaries and member strings.
function rejectDuplicates(raw: string) {
  const objects: Set<string>[] = [];
  for (const [token] of raw.matchAll(/[{}]|"(?:[^"\\]|\\.)*"(?:\s*:)?/g)) {
    if (token === "{") objects.push(new Set());
    else if (token === "}") objects.pop();
    else if (token.endsWith(":")) {
      const key = JSON.parse(token.slice(0, -1));
      const keys = objects[objects.length - 1];
      if (keys.has(key)) throw new Error(`Duplicate member ${key}`);
      keys.add(key);
    }
  }
}

function strings(value: unknown): boolean {
  return Array.isArray(value) && value.every((s) => typeof s === "string");
}

function validateBehavior(b: Behavior) {
  fields(b, ["status", "headers", "forbidden", "body"]);
  if (
    !Object.keys(b).length ||
    ("status" in b && !Number.isInteger(b.status)) ||
    ("body" in b && typeof b.body !== "string") ||
    ("headers" in b &&
      (!b.headers || typeof b.headers !== "object" ||
        Array.isArray(b.headers) ||
        !Object.values(b.headers).every(strings))) ||
    ("forbidden" in b && !strings(b.forbidden))
  ) throw new Error("Invalid deviation behavior");
}

export function suite(raw: string, deviations: string) {
  const data: { version: number; cases: Case[] } = read(raw);
  const file: { version: number; deviations: Declaration[] } = read(deviations);
  rejectDuplicates(deviations);
  fields(data, ["version", "cases"]);
  fields(file, ["version", "deviations"]);
  if (
    !Array.isArray(data.cases) || !data.cases.length ||
    !Array.isArray(file.deviations)
  ) throw new Error("Invalid cases or deviations");
  const rules = new Map<string, string>();
  for (const c of data.cases) {
    fields(c, [
      "id",
      "spec",
      "configuration",
      "request",
      "status",
      "required",
      "forbidden",
      "body",
      "capture",
      "writes",
      "calls",
    ]);
    fields(c.request, ["method", "path", "headers", "body"]);
    if (!c.id.trim() || !c.spec.trim() || rules.has(c.id)) {
      throw new Error(`Invalid or duplicate case ${c.id}`);
    }
    if (c.configuration !== undefined && c.configuration !== "cors") {
      throw new Error(`${c.id} has unknown configuration`);
    }
    rules.set(c.id, c.spec);
  }
  const known = new Map<string, Declaration>();
  for (const d of file.deviations) {
    fields(d, ["id", "rule", "reason", "behavior"]);
    validateBehavior(d.behavior);
    if (
      typeof d.reason !== "string" || !d.reason.trim() ||
      /[\r\n]/.test(d.reason)
    ) throw new Error(`Invalid deviation for ${d.id}`);
    if (known.has(d.id)) throw new Error(`Duplicate deviation for ${d.id}`);
    if (!rules.has(d.id)) {
      throw new Error(`Stale deviation for unknown case ${d.id}`);
    }
    if (rules.get(d.id) !== d.rule) throw new Error(`Wrong rule for ${d.id}`);
    known.set(d.id, d);
  }
  return { cases: data.cases, known };
}

function bodyMatches(want: Body, body: string) {
  if (want === "nonempty") return body.length > 0;
  if (want !== "problem") {
    if ("exact" in want) return body === want.exact;
    if ("line" in want) return body.trim() === want.line;
    if ("contains" in want) return want.contains.every((s) => body.includes(s));
    if (!("json" in want)) throw new Error("Unknown body predicate");
  }
  try {
    const value = JSON.parse(body);
    return want === "problem"
      ? typeof value?.type === "string" && value.type.includes(":") &&
        typeof value.title === "string" && /\p{Alphabetic}/u.test(value.title)
      : equal(value, want.json);
  } catch {
    return false;
  }
}

const listHeaders = [
  "allow",
  "accept-patch",
  "vary",
  "cache-control",
  "access-control-allow-methods",
];
function matches(name: string, actual: string[], expected: string) {
  if (listHeaders.includes(name)) {
    const tokens = (s: string) =>
      new Set(s.toLowerCase().split(",").map((t) => t.trim()));
    const got = tokens(actual.join(","));
    const want = tokens(expected);
    return (name === "vary" || got.size === want.size) &&
      [...want].every((t) => got.has(t));
  }
  if (actual.length !== 1) return false;
  return name === "content-type"
    ? actual[0].split(";")[0].trim().toLowerCase() === expected.toLowerCase()
    : actual[0] === expected;
}

function describe(b: Behavior) {
  const parts = [];
  if (b.status !== undefined) parts.push(`status ${b.status}`);
  for (const [key, values] of Object.entries(b.headers ?? {})) {
    parts.push(
      `header ${key} ${values.length ? JSON.stringify(values) : "absent"}`,
    );
  }
  if (b.forbidden) {
    parts.push(`forbidden headers present ${b.forbidden.join(", ")}`);
  }
  if (b.body !== undefined) parts.push(`body ${JSON.stringify(b.body)}`);
  return parts.join(", ");
}

export function check(
  c: Case,
  res: ReturnType<typeof parseResponse>,
  tags: Map<string, string>,
  counts: { writes: number; calls: number },
  declared?: Behavior,
) {
  const diff: Behavior = {};
  if (res.status !== c.status) diff.status = res.status;
  for (const [name, value] of Object.entries(c.required)) {
    const key = name.toLowerCase();
    const values = res.headers.get(key) ?? [];
    if (!matches(key, values, expand(value, tags))) {
      (diff.headers ??= {})[name] = values;
    }
  }
  for (const name of c.forbidden) {
    if (res.headers.has(name.toLowerCase())) {
      (diff.forbidden ??= []).push(name);
    }
  }
  if (!bodyMatches(c.body, res.body)) diff.body = res.body;
  if (c.capture) {
    const etags = res.headers.get("etag");
    if (
      etags?.length !== 1 || !/^"[!#-~]*"$/.test(etags[0]) ||
      tags.has(c.capture)
    ) throw new Error("Expected a strong ETag and a new capture name");
    tags.set(c.capture, etags[0]);
  }
  for (const key of ["writes", "calls"] as const) {
    if (c[key] !== undefined && c[key] !== counts[key]) {
      throw new Error(`Expected ${c[key]} ${key}, got ${counts[key]}`);
    }
  }
  if (!Object.keys(diff).length) {
    if (declared) {
      throw new Error(`Stale deviation declaring ${describe(declared)}`);
    }
  } else if (!declared) {
    throw new Error(`Undeclared departure with ${describe(diff)}`);
  } else if (!equal(diff, declared)) {
    throw new Error(`Declared ${describe(declared)}, got ${describe(diff)}`);
  }
}

function expand(value: string, tags: Map<string, string>) {
  return value.replace(/\$\{([^}]+)\}/g, (_, name) => {
    const tag = tags.get(name);
    if (!tag) throw new Error(`Unknown ETag ${name}`);
    return tag;
  });
}

export async function replay(
  data: ReturnType<typeof suite>,
  adapter: {
    port: number;
    cors: number;
    counts: { writes: number; calls: number };
  },
) {
  const tags = new Map<string, string>();
  const failures = [];
  for (const d of data.known.values()) {
    console.log(
      `Declared departure ${d.id} (${d.rule}) — ${
        describe(d.behavior)
      }. ${d.reason}`,
    );
  }
  for (const c of data.cases) {
    try {
      const headers = Object.fromEntries(
        Object.entries(c.request.headers).map(([k, v]) => [k, expand(v, tags)]),
      );
      const res = await send(
        c.configuration === "cors" ? adapter.cors : adapter.port,
        { ...c.request, headers },
      );
      check(c, res, tags, adapter.counts, data.known.get(c.id)?.behavior);
    } catch (e) {
      failures.push(`${c.id} (${c.spec}) ${e}`);
    }
  }
  if (failures.length) throw new Error(failures.join("\n"));
}

export async function race(port: number) {
  let expected = "initial";
  for (let i = 0; i < 100; i++) {
    const put = (body: string) =>
      send(port, {
        method: "PUT",
        path: `/test/race?expected=${expected}`,
        headers: { "Content-Type": "text/plain" },
        body,
      });
    const [a, b] = await Promise.all([put(`a${i}`), put(`b${i}`)]);
    if (!equal([a.status, b.status].sort(), [200, 409])) {
      throw new Error(
        `Round ${i} expected 200 and 409, got ${a.status} and ${b.status}`,
      );
    }
    expected = a.status === 200 ? `a${i}` : `b${i}`;
    const read = await send(port, {
      method: "GET",
      path: "/test/race",
      headers: {},
    });
    if (read.status !== 200 || read.body !== expected) {
      throw new Error(`Round ${i} did not store winner ${expected}`);
    }
  }
}
