import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  // Uploads live in the runtime storage directory and must not be copied into
  // the standalone bundle on local or production builds.
  outputFileTracingExcludes: {
    "/*": ["uploads/**/*"],
  },
  allowedDevOrigins: ["*.ngrok-free.dev"],
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "SAMEORIGIN" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
  experimental: {
    proxyClientMaxBodySize: '500mb',
  },
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "images-api.printify.com" },
      { protocol: "https", hostname: "*.amazonaws.com" },
      { protocol: "https", hostname: "images.printify.com" },
    ],
  },
  turbopack: {
    root: __dirname,
  },
};

export default nextConfig;
