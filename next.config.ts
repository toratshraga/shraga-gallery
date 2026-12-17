import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  images: {
    // Thumbnails are resized by Next.js from the originals in the S3 bucket.
    remotePatterns: [
      {
        protocol: "https",
        hostname: "yeshiva-photos.s3.eu-west-2.amazonaws.com",
        pathname: "/**",
      },
    ],
    formats: ["image/webp"],
    minimumCacheTTL: 60 * 60 * 24 * 30,
  },
};

export default nextConfig;
