/** Hono example for the shared HTTP suite. The test adapter owns both listeners.
 * Mount these in-memory resources only for a test run. */
import { Hono } from "@hono/hono";
import {
  condition,
  entityTag,
  readResponse,
  select,
  selectedResponse,
} from "./hono_http.ts";
import { parseRange, RangeParseError, resolveRange } from "../src/range.ts";

const text = "text/plain";
const json = "application/json";
const triples = "application/n-triples";
const merge = "application/merge-patch+json";
const bytes = "0123456789abcdefghijklmnopqrstuvwxyz";
const faces = {
  [text]: "one",
  [json]: JSON.stringify({ value: "one" }),
  "text/turtle": '<urn:s> <urn:p> "one" .',
};

function quota(request: Request, headers: Headers) {
  const wait = Math.ceil(1500 / 1000);
  headers.set("Retry-After", String(wait));
  const title = "Too many requests";
  const detail = `Try again in ${wait} seconds.`;
  const problem = "application/problem+json";
  const type =
    select(request.headers.get("Accept"), [text, "text/html", problem]) ?? text;
  headers.set("Content-Type", type);
  const body = type === problem
    ? JSON.stringify({ type: "about:blank", title, status: 429, detail })
    : type === "text/html"
    ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body><main><h1>429 ${title}</h1><p>${detail}</p></main></body></html>`
    : `${title}. ${detail}`;
  return new Response(body, { status: 429, headers });
}

function range(request: Request, headers: Headers) {
  headers.set("Accept-Ranges", "bytes");
  const full = readResponse(request, text, bytes, headers);
  const range = request.headers.get("Range");
  const validator = request.headers.get("If-Range");
  if (
    full.status !== 200 || !range || request.method !== "GET" ||
    (validator !== null && validator !== full.headers.get("ETag"))
  ) return full;
  try {
    const { ranges } = parseRange(range);
    if (ranges.length !== 1) return full;
    const interval = resolveRange(ranges[0], BigInt(bytes.length));
    headers.delete("Content-Length");
    if (!interval) {
      headers.set("Content-Range", `bytes */${bytes.length}`);
      return new Response("Request a range within the resource.", {
        status: 416,
        headers,
      });
    }
    const [start, end] = interval;
    headers.set("Content-Range", `bytes ${start}-${end}/${bytes.length}`);
    return new Response(bytes.slice(Number(start), Number(end) + 1), {
      status: 206,
      headers,
    });
  } catch (e) {
    if (e instanceof RangeParseError) return full;
    throw e;
  }
}

const maxDepth = 64;

// Count open containers before parsing. JSON.parse checks the syntax afterward.
function tooDeep(body: string): boolean {
  let depth = 0;
  let quoted = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoted && ch === "\\") i++;
    else if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "[" || ch === "{")) {
      if (++depth > maxDepth) return true;
    } else if (!quoted && (ch === "]" || ch === "}")) depth--;
  }
  return false;
}

/** Count bytes before decoding, even when the sender omits Content-Length. */
async function readBody(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let remaining = 1024 * 1024;
  let body = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return body + decoder.decode();
      remaining -= value.byteLength;
      if (remaining < 0) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** RFC 7396. Use own keys even for JSON names like __proto__. */
function mergePatch(target: unknown, patch: unknown): unknown {
  if (!object(patch)) return patch;
  const result = new Map(Object.entries(object(target) ? target : {}));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) result.delete(key);
    else result.set(key, mergePatch(result.get(key), value));
  }
  return Object.fromEntries(result);
}

interface Invocation {
  request: Request;
  headers: Headers;
  query: URLSearchParams;
  reading: boolean;
  body: string;
  error: (status: number, message: string) => Response;
}

/** Derive Allow and preflight methods from the same resource metadata.
 * Refusals and metadata queries never invoke the underlying resource. */
function routes(app: Hono, cors: boolean) {
  return function mount(
    name: string,
    access: "read" | "write" | "both",
    invoke: (call: Invocation) => Response,
    patchType?: string,
  ) {
    const methods = [
      ...(access !== "write" ? ["GET", "HEAD"] : []),
      ...(access !== "read" ? ["POST", "PUT"] : []),
      ...(access === "both" ? ["PATCH"] : []),
      "OPTIONS",
    ];
    const allow = methods.join(", ");
    app.all(`/test/${name}`, async (c) => {
      const request = c.req.raw;
      const { method } = request;
      const origin = request.headers.get("Origin");
      const headers = new Headers({
        "Vary": cors ? "Accept, Origin" : "Accept",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'",
      });
      const error = (status: number, message: string) => {
        headers.set("Content-Type", "text/plain; charset=utf-8");
        return new Response(message, { status, headers });
      };
      if (cors && origin === "https://app.example") {
        headers.set("Access-Control-Allow-Origin", origin);
        if (method === "OPTIONS") {
          headers.set("Access-Control-Allow-Methods", allow);
        }
      }
      if (method === "OPTIONS" || !methods.includes(method)) {
        headers.set("Allow", allow);
        if (patchType) headers.set("Accept-Patch", patchType);
        return method === "OPTIONS"
          ? new Response(null, { status: 204, headers })
          : error(405, `Use one of these methods: ${allow}.`);
      }
      const reading = method === "GET" || method === "HEAD";
      if (!reading && origin !== null && origin !== "https://door.example") {
        return error(403, "Write from an allowed origin.");
      }
      if (access === "write" && request.headers.has("If-Match")) {
        return error(
          412,
          "This resource cannot be read, so If-Match cannot be checked.",
        );
      }

      // Read the body first. Each synchronous handler can compare and replace
      // its mutable state without yielding to a concurrent request.
      const body = reading ? "" : await readBody(request);
      if (body === null) return error(413, "Send a body of at most 1 MiB.");
      return invoke({
        request,
        headers,
        query: new URL(request.url).searchParams,
        reading,
        body,
        error,
      });
    });
  };
}

/** Choose the same view for a read and for a conditional write. */
function negotiate(call: Invocation, views: Record<string, string>) {
  const { request, query, error } = call;
  const offered = Object.keys(views);
  const explicit = query.getAll("as");
  if (explicit.length > 1) return error(400, "Supply as only once.");
  const type = explicit[0] ?? select(request.headers.get("Accept"), offered);
  if (!type || !offered.includes(type)) {
    return error(406, `Request one of ${offered.join(", ")}.`);
  }
  return { type, body: views[type] };
}

/** Create one set of example resources. Both apps share the same state. */
export function resources() {
  let document: unknown = { value: "one", keep: true };
  let graph = "";
  let state = "initial";
  const counts = { writes: 0, calls: 0 };

  function app(cors: boolean) {
    const app = new Hono();
    const mount = routes(app, cors);
    mount("limited", "read", ({ request, headers }) => quota(request, headers));
    mount("range", "read", ({ request, headers }) => range(request, headers));
    mount("send", "write", ({ headers }) => {
      counts.calls++;
      headers.set("Content-Type", text);
      return new Response("sent", { headers });
    });
    mount(
      "race",
      "both",
      ({ request, headers, reading, query, error, body }) => {
        if (request.method === "PATCH") {
          return error(
            415,
            "Use PUT to replace the text.",
          );
        }
        if (reading) return readResponse(request, text, state, headers);
        if (condition(request, entityTag(text, state))) {
          return error(412, "Read the current version and retry.");
        }
        if (query.get("expected") !== state) {
          return error(409, "Read the current value before writing again.");
        }
        state = body;
        headers.set("Content-Type", text);
        return new Response(state, { headers });
      },
    );
    mount("graph", "both", ({ request, headers, reading, error, body }) => {
      if (request.method === "PATCH") {
        return error(415, "Use PUT to replace the graph.");
      }
      if (reading) return readResponse(request, triples, graph, headers);
      if (condition(request, entityTag(triples, graph))) {
        return error(412, "Read the current version and retry.");
      }
      graph = body;
      headers.set("Content-Type", triples);
      return new Response(graph, { headers });
    });
    mount("faces", "read", (call) => {
      const view = negotiate(call, faces);
      if (view instanceof Response) return view;
      call.headers.set("Cache-Control", "public, no-cache");
      return selectedResponse(call.request, view.type, view.body, call.headers);
    });
    mount("json", "both", (call) => {
      const { request, headers, reading, error, body } = call;
      const view = negotiate(call, {
        [json]: JSON.stringify(document),
        [text]: object(document) && typeof document.value === "string"
          ? document.value
          : "",
      });
      if (view instanceof Response) return view;
      headers.set("Cache-Control", "no-store");
      if (reading) {
        return selectedResponse(request, view.type, view.body, headers);
      }
      if (condition(request, entityTag(view.type, view.body))) {
        return error(412, "Read the current version and retry.");
      }
      const patch = request.method === "PATCH";
      const contentType = request.headers.get("Content-Type")?.split(";")[0]
        .trim().toLowerCase();
      if (contentType !== (patch ? merge : json)) {
        if (patch) headers.set("Accept-Patch", merge);
        return error(
          415,
          patch ? "Use JSON Merge Patch." : "Send application/json.",
        );
      }
      if (tooDeep(body)) {
        return error(400, `Limit JSON nesting to ${maxDepth} levels.`);
      }
      let input;
      try {
        input = JSON.parse(body);
      } catch {
        return error(400, "Send valid JSON.");
      }
      const next = patch ? mergePatch(document, input) : input;
      headers.set("Content-Type", json);
      const response = new Response(JSON.stringify(next), { headers });
      document = next;
      counts.writes++;
      return response;
    }, merge);
    return app;
  }
  return { app, counts };
}
