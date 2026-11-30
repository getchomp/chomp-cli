import assert from "node:assert/strict";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { describe, it } from "node:test";
import express from "express";
import { resolveAvailableUiPort } from "../commands/ui.js";
import { createHostedUiProxyMiddleware } from "./hostedUiProxy.js";

describe("createHostedUiProxyMiddleware", () => {
  it("proxies root HTML, caches immutable /_next/static/* assets, and returns 404 JSON on unknown /api/* paths", async () => {
    const fetchCalls: string[] = [];
    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      fetchCalls.push(url);
      if (url === "https://app.getchomp.dev/") {
        return new Response("<!doctype html><html><body>Chomp Map</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url === "https://app.getchomp.dev/_next/static/chunks/main-abc.js") {
        return new Response("console.log('chomp');", {
          status: 200,
          headers: { "content-type": "application/javascript; charset=utf-8" },
        });
      }
      return new Response("Not Found", {
        status: 404,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }) as typeof fetch;

    const app = express();
    app.get("/api/status", (_req, res) => res.json({ ok: true }));
    app.use(createHostedUiProxyMiddleware("https://app.getchomp.dev", mockFetch));

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });

    try {
      const port = (server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${port}`;

      // 1. Root HTML loads over HTTP same-origin (Safari path)
      const rootRes = await fetch(`${base}/`);
      assert.equal(rootRes.status, 200);
      assert.match(rootRes.headers.get("content-type") ?? "", /text\/html/);
      assert.match(await rootRes.text(), /Chomp Map/);

      // 2. Immutable `/_next/static/*` chunk is fetched once and served from memory cache on repeat
      const chunkRes1 = await fetch(`${base}/_next/static/chunks/main-abc.js`);
      assert.equal(chunkRes1.status, 200);
      assert.match(
        chunkRes1.headers.get("cache-control") ?? "",
        /immutable/,
      );
      assert.equal(await chunkRes1.text(), "console.log('chomp');");

      const chunkRes2 = await fetch(`${base}/_next/static/chunks/main-abc.js`);
      assert.equal(chunkRes2.status, 200);
      assert.equal(await chunkRes2.text(), "console.log('chomp');");
      assert.equal(
        fetchCalls.filter((u) => u.endsWith("/main-abc.js")).length,
        1,
        "Expected immutable Next.js chunk to hit upstream only once",
      );

      // 3. Extensionless navigation with Accept: text/html falls back to `/`
      const spaRes = await fetch(`${base}/design-system`, {
        headers: { Accept: "text/html" },
      });
      assert.equal(spaRes.status, 200);
      assert.match(await spaRes.text(), /Chomp Map/);

      // 4. Local `/api/status` still hits local Express route, while unknown `/api/*` returns 404 JSON
      const apiOk = await fetch(`${base}/api/status`);
      assert.equal(apiOk.status, 200);
      assert.deepEqual(await apiOk.json(), { ok: true });

      const apiMissing = await fetch(`${base}/api/missing`);
      assert.equal(apiMissing.status, 404);
      assert.deepEqual(await apiMissing.json(), { error: "Not Found" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("resolveAvailableUiPort auto-increments past an occupied port cleanly", async () => {
    const blocker = await new Promise<ReturnType<typeof createNetServer>>(
      (resolve) => {
        const s = createNetServer();
        s.listen(0, "127.0.0.1", () => resolve(s));
      },
    );
    try {
      const busyPort = (blocker.address() as AddressInfo).port;
      const nextPort = await resolveAvailableUiPort(busyPort, "127.0.0.1");
      assert.ok(
        nextPort > busyPort,
        `Expected auto-incremented port > ${busyPort}, got ${nextPort}`,
      );
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});
