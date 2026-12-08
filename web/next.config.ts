import { join } from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  // The shared packages ship TypeScript source.
  transpilePackages: ["@aevum-kit/aevum", "@paybound/core", "agent"],
  // The agent feed reads the Claude agent's decision log from the monorepo, outside this app.
  outputFileTracingRoot: join(import.meta.dirname, ".."),
  outputFileTracingIncludes: {
    "/api/decisions": ["../agent/proof/decisions.jsonl"],
  },
};

export default config;
