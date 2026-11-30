import type { RequestHandler } from "express";

interface CachedAssetEntry {
  status: number;
  contentType: string;
  body: Buffer;
  cachedAt: number;
  immutable: boolean;
}

const MAX_CACHE_ENTRIES = 160;
const MUTABLE_TTL_MS = 60_000;
const PROXY_TIMEOUT_MS = 10_000;

/**
 * Proxies static Visualizer UI assets (`index.html`, `/_next/static/*`, icons, fonts)
 * from `https://app.getchomp.dev` when running the published `@getchomp/cli` package
 * (where `apps/web/out` is not bundled in the NPM tarball).
 *
 * Why this exists:
 * WebKit / Safari strictly blocks `https://app.getchomp.dev` from calling `fetch()`
 * against `http://127.0.0.1:<port>` as Mixed Content with no user setting to override it.
 * Serving the hosted static UI transparently on `http://localhost:<port>` (`127.0.0.1:<port>`)
 * lets Safari run 100% same-origin over HTTP while adding 0 KB to the `@getchomp/cli` tarball.
 */
export function createHostedUiProxyMiddleware(
  hostedUiBaseUrl: string,
  fetchImpl: typeof fetch = fetch,
): RequestHandler {
  let upstreamOrigin: string;
  try {
    upstreamOrigin = new URL(hostedUiBaseUrl.trim()).origin;
  } catch {
    upstreamOrigin = "https://app.getchomp.dev";
  }

  const assetCache = new Map<string, CachedAssetEntry>();

  const setBoundedCache = (key: string, entry: CachedAssetEntry) => {
    if (assetCache.has(key)) {
      assetCache.delete(key);
    } else if (assetCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = assetCache.keys().next().value;
      if (oldestKey !== undefined) {
        assetCache.delete(oldestKey);
      }
    }
    assetCache.set(key, entry);
  };

  const fetchUpstreamAsset = async (
    pathname: string,
  ): Promise<CachedAssetEntry | null> => {
    const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
    const immutable = normalizedPath.startsWith("/_next/static/");
    const now = Date.now();
    const cached = assetCache.get(normalizedPath);
    if (
      cached &&
      (cached.immutable || now - cached.cachedAt < MUTABLE_TTL_MS)
    ) {
      return cached;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(normalizedPath, `${upstreamOrigin}/`);
      if (targetUrl.origin !== upstreamOrigin) {
        return null;
      }
    } catch {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROXY_TIMEOUT_MS);
    try {
      const upstreamRes = await fetchImpl(targetUrl.toString(), {
        method: "GET",
        headers: {
          "User-Agent": "chomp-cli-ui-proxy",
          Accept: "*/*",
        },
        signal: controller.signal,
      });

      if (!upstreamRes.ok) {
        if (upstreamRes.status === 404) {
          return {
            status: 404,
            contentType:
              upstreamRes.headers.get("content-type") ||
              "text/plain; charset=utf-8",
            body: Buffer.from("Not Found", "utf-8"),
            cachedAt: now,
            immutable: false,
          };
        }
        return cached ?? null;
      }

      const arrayBuf = await upstreamRes.arrayBuffer();
      const entry: CachedAssetEntry = {
        status: upstreamRes.status,
        contentType:
          upstreamRes.headers.get("content-type") ||
          "application/octet-stream",
        body: Buffer.from(arrayBuf),
        cachedAt: now,
        immutable,
      };
      setBoundedCache(normalizedPath, entry);
      return entry;
    } catch {
      // Serve stale cached copy when briefly offline
      return cached ?? null;
    } finally {
      clearTimeout(timer);
    }
  };

  return async (req, res) => {
    const rawPath = req.path || "/";
    if (
      rawPath === "/api" ||
      rawPath.startsWith("/api/") ||
      (req.method !== "GET" && req.method !== "HEAD")
    ) {
      return res.status(404).json({ error: "Not Found" });
    }

    if (rawPath.includes("..")) {
      return res.status(400).send("Bad Request");
    }

    const normalizedPath = rawPath === "" ? "/" : rawPath;
    let entry = await fetchUpstreamAsset(normalizedPath);

    const hasExtension = /\/[^/]+\.[a-z0-9]{1,8}$/i.test(normalizedPath);
    const acceptsHtml = (req.headers.accept ?? "").includes("text/html");
    if (
      entry &&
      entry.status === 404 &&
      normalizedPath !== "/" &&
      !hasExtension &&
      acceptsHtml
    ) {
      entry = await fetchUpstreamAsset("/");
    }

    if (!entry) {
      return res
        .status(502)
        .type("text/plain; charset=utf-8")
        .send(
          `Unable to reach hosted Chomp Map assets at ${upstreamOrigin}. Check your internet connection and reload.`,
        );
    }

    res.status(entry.status);
    res.setHeader("Content-Type", entry.contentType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Cache-Control",
      entry.immutable
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    );

    if (req.method === "HEAD") {
      return res.end();
    }
    return res.send(entry.body);
  };
}
