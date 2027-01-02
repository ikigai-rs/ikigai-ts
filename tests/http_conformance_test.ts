/** Verbatim crates/ikigai-web/tests/conformance/cases.json from ikigai-rs/ikigai-cli
 * 60b3c8f613062469eb8045f3a6cc6c01f70de6d2. Copy again to update. */
import { assertEquals, assertThrows } from "@std/assert";
import { withListeners } from "./http_adapter.ts";
import { check, race, replay, suite } from "./http_runner.ts";
import { parseResponse } from "./http_wire.ts";

const raw = await Deno.readTextFile(new URL("./cases.json", import.meta.url));
const declarations = await Deno.readTextFile(
  new URL("./deviations.json", import.meta.url),
);
const data = suite(raw, declarations);

Deno.test("HTTP cases match the upstream SHA-256 and count", async () => {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw),
  );
  assertEquals(
    Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
      .join(""),
    "dca4aa6fc720f1ddd5c4f96840a34728d564bb9aef4eae477cdb15fe41b5dbce",
  );
  assertEquals(data.cases.length, 47);
});

const testCase = {
  id: "head",
  spec: "test",
  request: { method: "HEAD", path: "/", headers: {} },
  status: 200,
  required: {},
  forbidden: [],
  body: { exact: "" },
};
function head(body: string, declared?: { body: string }) {
  check(
    testCase,
    parseResponse("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n" + body),
    new Map(),
    { writes: 0, calls: 0 },
    declared,
  );
}
Deno.test("HTTP runner rejects an undeclared departure", () => {
  assertThrows(() => head("one"), Error, "Undeclared");
});
Deno.test("HTTP runner rejects a wrongly declared departure", () => {
  assertThrows(() => head("one", { body: "two" }), Error, "got");
});
Deno.test("HTTP runner rejects a stale departure", () => {
  assertThrows(() => head("", { body: "one" }), Error, "Stale");
});
Deno.test("HTTP runner accepts exactly the declared departure", () =>
  head("one", { body: "one" }));

Deno.test("Hono replays all 47 HTTP cases and 100 races", () =>
  withListeners(async (adapter) => {
    await replay(data, adapter);
    await race(adapter.port);
  }));

Deno.test("HTTP runner validates declarations and configurations before replay", () => {
  const entry = {
    id: "head",
    rule: "test",
    behavior: { status: 404 },
    reason: "Missing route.",
  };
  const file = JSON.stringify({ version: 2, cases: [testCase] });
  const parse = (...deviations: unknown[]) =>
    suite(file, JSON.stringify({ version: 2, deviations }));
  assertThrows(() => parse(entry, entry), Error, "Duplicate");
  assertThrows(() => parse({ ...entry, id: "removed" }), Error, "Stale");
  assertThrows(() => parse({ ...entry, rule: "other" }), Error, "Wrong rule");
  assertThrows(
    () => parse({ ...entry, reason: "two\nlines" }),
    Error,
    "Invalid",
  );
  assertThrows(() => parse({ ...entry, extra: true }), Error, "Invalid");
  for (
    const behavior of [{}, { writes: 0 }, { status: null }, {
      headers: { Allow: "GET" },
    }]
  ) {
    assertThrows(() => parse({ ...entry, behavior }), Error, "Invalid");
  }
  assertThrows(
    () => suite(file, '{"version":1,"deviations":[]}'),
    Error,
    "version",
  );
  assertThrows(
    () =>
      suite(
        JSON.stringify({
          version: 2,
          cases: [{ ...testCase, configuration: "other" }],
        }),
        declarations,
      ),
    Error,
    "unknown configuration",
  );
});

Deno.test("HTTP runner compares objects by value and repeated fields in wire order", () => {
  const c = {
    ...testCase,
    required: {
      "Vary": "Accept",
      "Allow": "HEAD, GET",
      "Content-Type": "text/plain",
      "X-Test": "one",
    },
    forbidden: ["X-B", "X-A"],
  };
  const res = parseResponse([
    "HTTP/1.1 405 Method Not Allowed",
    "vary: Origin, ACCEPT",
    "Allow: get",
    "ALLOW: HEAD",
    "Content-Type: Text/Plain; charset=utf-8",
    "x-test: a",
    "X-Test: b",
    "x-a: 1",
    "X-B: 2",
    "",
    "",
  ].join("\r\n"));
  const diff = {
    forbidden: ["X-B", "X-A"],
    headers: { "X-Test": ["a", "b"] },
    status: 405,
  };
  const counts = { writes: 0, calls: 0 };
  check(c, res, new Map(), counts, diff);
  assertThrows(
    () =>
      check(c, res, new Map(), counts, {
        ...diff,
        headers: { "X-Test": ["b", "a"] },
      }),
    Error,
    "got",
  );
  assertThrows(
    () => check({ ...c, writes: 1 }, res, new Map(), counts, diff),
    Error,
    "writes",
  );
  assertThrows(
    () => check({ ...c, calls: 1 }, res, new Map(), counts, diff),
    Error,
    "calls",
  );
  assertThrows(
    () => check({ ...c, capture: "tag" }, res, new Map(), counts, diff),
    Error,
    "strong ETag",
  );
});
