import cors from "cors";
import express, { type Express } from "express";

const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const HOSTED_CHOMP_ORIGIN_RE =
  /^https:\/\/(?:(?:[a-z0-9-]+\.)*getchomp\.dev|(?:[a-z0-9-]+\.)*chomp-visualizer\.pages\.dev)$/i;

/**
 * Validates that the HTTP `Host` header targets a loopback interface (`localhost`, `127.0.0.1`, `[::1]`),
 * blocking DNS rebinding attacks against the local Visualizer server.
 */
export function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  return LOOPBACK_HOST_RE.test(hostHeader.trim());
}

/**
 * Validates that the HTTP `Origin` header (when present) originates from a local loopback port
 * (`http://localhost:3000`, `http://127.0.0.1:5555`, etc.) or the official hosted Cloudflare Visualizer
 * (`https://app.getchomp.dev`), blocking cross-origin requests from arbitrary external websites.
 */
export function isAllowedLocalhostOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true;
  const trimmed = originHeader.trim();
  return LOCALHOST_ORIGIN_RE.test(trimmed) || HOSTED_CHOMP_ORIGIN_RE.test(trimmed);
}

/**
 * Installs loopback `Host` & `Origin` validation, Chrome/Edge Private Network Access
 * preflight headers (`Access-Control-Allow-Private-Network: true`), localhost/hosted CORS,
 * and JSON body parsing onto the local Express daemon.
 */
export function registerLoopbackSecurityMiddleware(app: Express): void {
  app.use((req, res, next) => {
    if (!isLoopbackHostHeader(req.headers.host)) {
      return res.status(403).json({ error: "Forbidden: non-loopback Host header" });
    }
    const originHeader =
      typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (!isAllowedLocalhostOrigin(originHeader)) {
      return res.status(403).json({ error: "Forbidden: non-localhost Origin header" });
    }
    // Support Chrome/Edge Private Network Access preflights (`https://app.getchomp.dev` -> `http://127.0.0.1:5555`)
    if (req.headers["access-control-request-private-network"] === "true") {
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    }
    return next();
  });

  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || isAllowedLocalhostOrigin(origin)) {
          callback(null, true);
        } else {
          callback(new Error("Not allowed by Chomp localhost CORS policy"));
        }
      },
    }),
  );

  app.use(express.json({ limit: "15mb" }));
}
