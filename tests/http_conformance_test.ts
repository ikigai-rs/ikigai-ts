/** Verbatim crates/ikigai-web/tests/conformance/cases.json from ikigai-rs/ikigai-cli
 * 60b3c8f613062469eb8045f3a6cc6c01f70de6d2. Copy again to update. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { createConnection } from "node:net";
import { resources } from "../examples/hono_resources.ts";
import { readResponse } from "../examples/hono_http.ts";
import { withListeners } from "./http_adapter.ts";
import { check, race, replay, suite } from "./http_runner.ts";
import { parseResponse, send } from "./http_wire.ts";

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

for (const method of ["PUT", "PATCH"]) {
  Deno.test(`Hono refuses deep JSON ${method} and preserves the document`, async () => {
    const { app, counts } = resources();
    const server = app(false);
    const write = (body: string) =>
      server.request("/test/json", {
        method,
        body,
        headers: {
          "Content-Type": method === "PUT"
            ? "application/json"
            : "application/merge-patch+json",
        },
      });
    const nested = (depth: number) =>
      method === "PUT"
        ? "[".repeat(depth) + "0" + "]".repeat(depth)
        : '{"a":'.repeat(depth) + "0" + "}".repeat(depth);
    const before = await (await server.request("/test/json")).text();
    for (const depth of [16000, 65]) {
      const refused = await write(nested(depth));
      const after = await server.request("/test/json");
      assertEquals([refused.status, after.status], [400, 200]);
      assert((await refused.text()).includes("64"));
      assertEquals(await after.text(), before);
      assertEquals(counts.writes, 0);
    }
    assertEquals((await write(nested(64))).status, 200);
    assertEquals(
      (await write(JSON.stringify({ value: '\\"' + "[{".repeat(64) }))).status,
      200,
    );
  });
}

for (const name of ["graph", "race"]) {
  Deno.test(`Hono checks both write preconditions on ${name}`, () =>
    withListeners(async ({ port }) => {
      const path = "/test/" + name;
      const get = () => send(port, { method: "GET", path, headers: {} });
      const put = (headers: Record<string, string>) =>
        send(port, {
          method: "PUT",
          path: path + "?expected=initial",
          headers,
          body: "updated",
        });
      const before = await get();
      const tag = before.headers.get("etag")?.[0];
      assertEquals((await put({ "If-Match": '"stale"' })).status, 412);
      assert(tag && tag.startsWith('"'));
      assertEquals((await put({ "If-None-Match": "W/" + tag })).status, 412);
      assertEquals((await get()).body, before.body);
      assertEquals((await put({ "If-Match": tag })).status, 200);
      const after = await get();
      assertEquals(after.body, "updated");
      assert(after.headers.get("etag")?.[0] !== tag);
    }));
}

Deno.test("Hono limits HTTP writes to 1 MiB before UTF-8 decoding", () =>
  withListeners(async ({ port }) => {
    const put = (body: string) =>
      send(port, { method: "PUT", path: "/test/graph", headers: {}, body });
    const limit = "é".repeat(512 * 1024);
    assertEquals((await put(limit)).status, 200);
    const over = await put(limit + "a");
    assertEquals(over.status, 413);
    assert(over.body.includes("1 MiB"));
    assertEquals(
      (await send(port, { method: "GET", path: "/test/graph", headers: {} }))
        .body.length,
      limit.length,
    );
  }));

Deno.test("Hono stops reading an oversized stream without Content-Length", async () => {
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++pulls === 4) controller.close();
      else controller.enqueue(new Uint8Array(600000));
    },
  }, { highWaterMark: 0 });
  const init = { method: "POST", body, duplex: "half" };
  const { app, counts } = resources();
  const response = await app(false).request("/test/send", init);
  assertEquals(response.status, 413);
  assertEquals(pulls, 2);
  assertEquals(counts.calls, 0);
});

Deno.test("Hono returns 413 before the last chunk arrives", () =>
  withListeners(async ({ port }) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const timeout = setTimeout(
      () => socket.destroy(new Error("Still waiting for the last chunk")),
      10000,
    );
    try {
      // Leave off the terminating zero-length chunk. A buffering adapter
      // would wait for EOF instead of handing the bytes to the handler.
      socket.write([
        "PUT /test/graph HTTP/1.1",
        "Host: localhost",
        "Connection: close",
        "Transfer-Encoding: chunked",
        "",
        "100001",
        "x".repeat(1048577),
        "",
      ].join("\r\n"));
      let response = "";
      for await (const chunk of socket) {
        response += chunk.toString();
        if (response.includes("\r\n")) break;
      }
      assert(response.startsWith("HTTP/1.1 413 "));
    } finally {
      clearTimeout(timeout);
      socket.destroy();
    }
  }));

Deno.test("Hono reads an unreadable Accept as absent and refuses a JSON-only one", () => {
  for (const accept of [null, "", ",", "garbage", "application/json"]) {
    const request = new Request("http://localhost/hello/Ada", {
      headers: accept === null ? {} : { Accept: accept },
    });
    assertEquals(
      readResponse(request, "text/plain", "Hello, Ada!").status,
      accept === "application/json" ? 406 : 200,
    );
  }
});

Deno.test("HTTP runner trims header names before comparison", () => {
  assertEquals(
    parseResponse("HTTP/1.1 200 OK\r\n X-Test \t: one\r\n\r\n").headers.get(
      "x-test",
    ),
    ["one"],
  );
});

Deno.test("HTTP runner refuses duplicate JSON members even with escaped names", () => {
  const file = JSON.stringify({ version: 2, cases: [testCase] });
  const entry =
    '{"id":"head","rule":"test","reason":"A string with } and :","behavior":{"status":404}}';
  for (
    const duplicate of [
      entry.replace('"id"', '"id":"other","id"'),
      entry.replace('"status"', '"status":200,"st\\u0061tus"'),
      entry.replace('"status":404', '"headers":{"Allow":[],"Allow":["GET"]}'),
    ]
  ) {
    assertThrows(
      () => suite(file, '{"version":2,"deviations":[' + duplicate + "]}"),
      Error,
      "Duplicate",
    );
  }
});
