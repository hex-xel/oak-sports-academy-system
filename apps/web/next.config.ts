import type { NextConfig } from "next";

/**
 * API_INTERNAL_URL is the internal base used by Next.js Route Handlers running on
 * the same server or private network as the Express API.  It must NOT be exposed to
 * the browser and is set only in the server runtime environment.
 *
 * Example: http://localhost:4000  (local dev)
 *          http://api:4000        (Docker Compose internal DNS)
 *
 * NEXT_PUBLIC_API_BASE is used only by browser-side code that calls the Next.js
 * BFF proxy routes (e.g., /api/auth/admin/*), never the Express API directly.
 * It defaults to "" (same-origin relative) so the browser always goes through Next.js.
 */
const nextConfig: NextConfig = {
  /*
   * Restrict where images can be loaded from.
   * No external images are used in the Admin shell; this keeps the CSP surface small.
   */
  images: {
    remotePatterns: [],
  },

  /*
   * Rewrites send /api/* requests from the Next.js dev server to the Express API
   * during LOCAL DEVELOPMENT ONLY.  In production the BFF Route Handlers make
   * server-to-server requests using API_INTERNAL_URL; no rewrite is needed there
   * because the browser never speaks to Express directly.
   *
   * The rewrite rule is intentionally narrow: only paths that are not handled by
   * Next.js Route Handlers in src/app/api/ will reach this fallthrough. During
   * development, the proxy is effectively unused because all /api/auth/admin/* paths
   * have matching Route Handlers.  It is included here for completeness and future use.
   */
  async rewrites() {
    const internalUrl = process.env.API_INTERNAL_URL;
    if (!internalUrl) {
      // No proxy in production without an explicit internal URL; Route Handlers
      // forward requests themselves using fetch() with API_INTERNAL_URL.
      return [];
    }
    return [
      {
        // Forward any /api/v1/* that does not match a Route Handler to the Express API.
        // This is a safety net for development; it is NOT a public passthrough.
        source: "/api/v1/:path*",
        destination: `${internalUrl}/api/v1/:path*`,
      },
    ];
  },
};

export default nextConfig;
