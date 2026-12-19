import type { NextConfig } from "next";

const backend = process.env.INTERNAL_BACKEND_URL || "http://127.0.0.1:3001";
const isProd = process.env.NODE_ENV === "production";
const extraConnect = (process.env.NEXT_PUBLIC_BACKEND_URL || "").trim();
const connectSources = [
  "'self'",
  "http://localhost:3001",
  "http://127.0.0.1:3001",
  "ws://localhost:3001",
  "ws://127.0.0.1:3001",
  ...(isProd ? [] : ["ws://localhost:3000", "ws://127.0.0.1:3000"]),
  ...(extraConnect ? [extraConnect, extraConnect.replace(/^http/i, "ws")] : []),
].join(" ");

const cspHeader = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isProd ? "" : " 'unsafe-eval'"}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src ${connectSources}`,
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

const securityHeaders = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), picture-in-picture=(), display-capture=()" },
  { key: "Content-Security-Policy", value: cspHeader },
  ...(isProd ? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" }] : []),
];

const nextConfig: NextConfig = {
  distDir: process.env.EDUQUAS_FRONTEND_DIST_DIR || ".next",
  experimental: { useTypeScriptCli: false, proxyClientMaxBodySize: "21mb" },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
  async rewrites() {
    return [
      { source: "/api/:path*", destination: `${backend}/api/:path*` },
      { source: "/uploads/exams/:path*", destination: `${backend}/uploads/exams/:path*` },
    ];
  },
};
export default nextConfig;
