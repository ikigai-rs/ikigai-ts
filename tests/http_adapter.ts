import type { Hono } from "@hono/hono";
import { createServer } from "node:http";
import { resources } from "../examples/hono_resources.ts";

/** Bridge the three runtimes' built-in HTTP listener to Hono's Fetch handler. */
async function listen(app: Hono) {
  const server = createServer(async (req, res) => {
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(key, String(value));
      }
      // Pull only as Hono reads. Canceling an oversized request must leave
      // the socket open long enough to return the 413 response.
      const chunks = req[Symbol.asyncIterator]();
      const body = req.method === "GET" || req.method === "HEAD"
        ? undefined
        : new ReadableStream<Uint8Array>({
          async pull(controller) {
            const chunk = await chunks.next();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          },
        }, { highWaterMark: 0 });
      const init = { method: req.method, headers, body, duplex: "half" };
      const response = await app.request(`http://127.0.0.1${req.url}`, init);
      res.statusCode = response.status;
      response.headers.forEach((v, k) => res.setHeader(k, v));
      const data = new Uint8Array(await response.arrayBuffer());
      if (
        req.method !== "HEAD" && response.status !== 204 &&
        response.status !== 304 && !res.hasHeader("Content-Length")
      ) res.setHeader("Content-Length", data.length);
      res.end(data);
    } catch (e) {
      res.destroy(e as Error);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing TCP address");
  return {
    port: addr.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function withListeners(
  run: (
    adapter: {
      port: number;
      cors: number;
      counts: { calls: number; writes: number };
    },
  ) => Promise<void>,
) {
  const { app, counts } = resources();
  const main = await listen(app(false));
  try {
    const cors = await listen(app(true));
    try {
      await run({ port: main.port, cors: cors.port, counts });
    } finally {
      await cors.close();
    }
  } finally {
    await main.close();
  }
}
