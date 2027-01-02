/** HTTP/1.1 transport for the small, unchunked UTF-8 fixtures. */
import { createConnection } from "node:net";
import { NodeConn } from "../src/runtime_node.ts";

export interface RequestSpec {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

export function parseResponse(raw: string) {
  const end = raw.indexOf("\r\n\r\n");
  if (end < 0) throw new Error("Incomplete HTTP response");
  const [line, ...fields] = raw.slice(0, end).split("\r\n");
  const status = /^HTTP\/1\.1 (\d{3})\b/.exec(line);
  if (!status) throw new Error(`Invalid HTTP status line ${line}`);
  const headers = new Map<string, string[]>();
  for (const field of fields) {
    const colon = field.indexOf(":");
    if (colon < 1) throw new Error("Malformed HTTP header");
    const key = field.slice(0, colon).trim().toLowerCase();
    const values = headers.get(key) ?? [];
    values.push(field.slice(colon + 1).trim());
    headers.set(key, values);
  }
  // Deliberately keep everything through EOF, including stray bytes after HEAD.
  return { status: Number(status[1]), headers, body: raw.slice(end + 4) };
}

export async function send(port: number, request: RequestSpec) {
  const host = "127.0.0.1";
  const body = request.body ?? "";
  const encoder = new TextEncoder();
  const raw = [
    `${request.method} ${request.path} HTTP/1.1`,
    `Host: ${host}:${port}`,
    "Connection: close",
    ...Object.entries(request.headers).map(([k, v]) => `${k}: ${v}`),
    `Content-Length: ${encoder.encode(body).length}`,
    "",
    body,
  ].join("\r\n");
  const socket = createConnection({ host, port });
  const conn = new NodeConn(socket);
  const timeout = setTimeout(
    () => socket.destroy(new Error(`${request.path} timed out`)),
    10000,
  );
  try {
    await conn.write(encoder.encode(raw));
    const buffer = new Uint8Array(8192);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let response = "";
    while (true) {
      const n = await conn.read(buffer);
      if (n === null) break;
      response += decoder.decode(buffer.subarray(0, n), { stream: true });
    }
    return parseResponse(response + decoder.decode());
  } finally {
    clearTimeout(timeout);
    conn.close();
  }
}
