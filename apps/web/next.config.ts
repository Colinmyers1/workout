import path from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  agentRules: false,
  experimental: {
    externalDir: true,
    agentUpgrade: false,
  },
  serverExternalPackages: ["@neondatabase/serverless", "googleapis"],
  turbopack: {
    root: path.resolve(import.meta.dirname, "../.."),
  },
  images: {
    unoptimized: true,
  },
};

export default nextConfig;
