import type { NextConfig } from "next";

// Static export: the dashboard is a pure client app talking to the Worker API,
// so it can be hosted on Cloudflare Pages with no server runtime.
const nextConfig: NextConfig = {
  output: "export",
  images: { unoptimized: true },
};

export default nextConfig;
