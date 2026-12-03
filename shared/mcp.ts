/** Names `sbx mcp add` accepts: letters, digits, `.`, `-` and `_`. */
export const MCP_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

/** Header names an API key can travel in. */
export const MCP_HEADER_PATTERN = /^[A-Za-z0-9-]+$/;

const HOST_PREFIXES = new Set(["mcp", "www", "api"]);

/** A name for a server from its URL: `https://mcp.exa.ai/mcp` → `exa`. Empty when there is none. */
export function mcpNameFromUrl(url: string): string {
  let host: string;
  try {
    host = new URL(url.trim()).hostname;
  } catch {
    return "";
  }
  const labels = host.split(".").filter(Boolean);
  if (labels.length > 1) labels.pop();
  while (labels.length > 1 && HOST_PREFIXES.has(labels[0])) labels.shift();
  return (labels[0] ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 63);
}
