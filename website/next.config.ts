import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: 'export',
  reactCompiler: true,
  // Stops `next dev` from writing AGENTS.md; CLAUDE.md is the project's agent guide.
  agentRules: false,
  experimental: { agentUpgrade: false },
  images: {
    loader: 'custom',
    loaderFile: './image-loader.ts',
  },
};

export default nextConfig;
