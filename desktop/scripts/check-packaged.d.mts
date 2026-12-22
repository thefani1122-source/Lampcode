/** Types for check-packaged.mjs, so the backend's suite can import its two functions. */
export function findUnpacked(
  release: string,
  platform: string,
  manifest: { name: string; build: { productName: string; linux?: { executableName?: string } } },
): { exec: string; resources: string } | { problem: string };
export function esbuildPackageFor(platform: string, arch: string): string;
