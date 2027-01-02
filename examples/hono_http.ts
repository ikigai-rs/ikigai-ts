/** HTTP decisions shared by the Hono example and its conformance resources. */
import { createHash } from "node:crypto";

/** The most specific range sets a type's quality. Break ties by specificity,
 * then by the order the resource offers its representations. A field with no
 * readable range (empty, commas only, or no type/subtype) counts as absent, as
 * ikigai's shared negotiation rules say. */
export function select(
  accept: string | null,
  offered: string[],
): string | undefined {
  const ranges = (accept ?? "").toLowerCase().split(",").map((item) => {
    const [type, ...params] = item.split(";").map((s) => s.trim());
    const q = Number(params.find((p) => p.startsWith("q="))?.slice(2) ?? 1);
    return { type, q };
  }).filter((range) => range.type.includes("/"));
  if (ranges.length === 0) ranges.push({ type: "*/*", q: 1 });
  let best;
  let quality = 0;
  let specificity = -1;
  for (const type of offered) {
    const patterns = [
      type.toLowerCase(),
      type.split("/")[0].toLowerCase() + "/*",
      "*/*",
    ];
    for (const [i, pattern] of patterns.entries()) {
      const range = ranges.find((r) => r.type === pattern);
      if (!range) continue;
      if (
        range.q > 0 && range.q <= 1 &&
        (range.q > quality || (range.q === quality && 2 - i > specificity))
      ) {
        best = type;
        quality = range.q;
        specificity = 2 - i;
      }
      break;
    }
  }
  return best;
}

export function entityTag(type: string, body: string | Uint8Array): string {
  return '"' +
    createHash("sha256").update(type).update("\0").update(body).digest("hex") +
    '"';
}

/** If-Match compares strong tags. If-None-Match also accepts weak tags. */
export function condition(
  request: Request,
  tag: string,
): 304 | 412 | undefined {
  const match = request.headers.get("If-Match");
  const none = request.headers.get("If-None-Match");
  if (
    match !== null && match !== "*" &&
    !match.split(",").some((s) => s.trim() === tag)
  ) return 412;
  if (
    none === "*" ||
    none?.split(",").some((s) => s.trim().replace(/^W\//, "") === tag)
  ) {
    return request.method === "GET" || request.method === "HEAD" ? 304 : 412;
  }
}

export function readResponse(
  request: Request,
  type: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers = new Headers(),
): Response {
  if (!headers.has("Vary")) headers.set("Vary", "Accept");
  const media = type.split(";")[0].trim();
  if (!select(request.headers.get("Accept"), [media])) {
    return new Response(`Request ${media} in Accept.`, {
      status: 406,
      headers,
    });
  }
  return selectedResponse(request, type, body, headers);
}

/** Serve an already negotiated view, retaining its validator on a 304. */
export function selectedResponse(
  request: Request,
  type: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Headers,
): Response {
  const tag = entityTag(type, body);
  headers.set("ETag", tag);
  const status = condition(request, tag);
  if (status === 304) return new Response(null, { status, headers });
  if (status === 412) {
    return new Response("Read the current version and retry.", {
      status,
      headers,
    });
  }
  headers.set("Content-Type", type);
  headers.set(
    "Content-Length",
    String(
      typeof body === "string"
        ? new TextEncoder().encode(body).length
        : body.length,
    ),
  );
  return new Response(body, { headers });
}
