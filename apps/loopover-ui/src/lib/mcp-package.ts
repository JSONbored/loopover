import { useQuery } from "@tanstack/react-query";

export const MCP_PACKAGE_NAME = "@loopover/mcp";
export const MCP_PACKAGE_ENCODED_NAME = "@loopover%2fmcp";
export const MCP_PACKAGE_REGISTRY_URL = `https://registry.npmjs.org/${MCP_PACKAGE_ENCODED_NAME}`;
export const MCP_PACKAGE_NPM_URL = `https://www.npmjs.com/package/${MCP_PACKAGE_NAME}`;
// Tracks the latest PUBLISHED release: ui:version-audit requires this to equal npm dist-tags.latest, so it is
// bumped to a new version only AFTER that version publishes (never ahead of npm).
export const MCP_PACKAGE_KNOWN_LATEST_VERSION = "3.21.2";
export const MCP_MINIMUM_SUPPORTED_VERSION = "0.5.0";

export type NpmPackageMetadata = {
  "dist-tags": { latest?: string };
  time: Record<string, string>;
  versions: Record<string, unknown>;
};

export function useMcpPackageMetadata() {
  return useQuery({
    queryKey: ["npm", MCP_PACKAGE_NAME],
    queryFn: fetchMcpPackageMetadata,
    staleTime: 1000 * 60 * 30,
    retry: 1,
  });
}

// Read from the public npm registry in the browser (never during the build-time prerender, where react-query
// does not fetch): the site has no backend of its own, and until the request lands every caller falls back to
// MCP_PACKAGE_KNOWN_LATEST_VERSION.
export async function fetchMcpPackageMetadata(): Promise<NpmPackageMetadata> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(MCP_PACKAGE_REGISTRY_URL, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return (await response.json()) as NpmPackageMetadata;
  } finally {
    clearTimeout(timer);
  }
}

export function getLatestMcpVersion(data: NpmPackageMetadata | undefined): string {
  const latest = data?.["dist-tags"].latest;
  return latest && isStableVersion(latest) ? latest : MCP_PACKAGE_KNOWN_LATEST_VERSION;
}

export function getMcpInstallCommand(version?: string): string {
  return `npm i -g ${MCP_PACKAGE_NAME}@${version && isStableVersion(version) ? version : "latest"}`;
}

export function getMcpNpxPackage(version?: string): string {
  return `${MCP_PACKAGE_NAME}@${version && isStableVersion(version) ? version : "latest"}`;
}

export function getRecentMcpVersions(data: NpmPackageMetadata | undefined, limit = 6): string[] {
  if (!data) return [MCP_PACKAGE_KNOWN_LATEST_VERSION];
  return Object.keys(data.versions)
    .filter((version) => isStableVersion(version) && data.time[version])
    .sort((left, right) => data.time[right].localeCompare(data.time[left]))
    .slice(0, limit);
}

export function isStableVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version);
}
