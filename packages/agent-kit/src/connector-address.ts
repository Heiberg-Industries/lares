// How a connector address is told apart as PUBLIC (reached through the egress proxy) or PRIVATE (reached
// directly). The keeper classifies a typed address with this rule and the digest decides what to register with
// the egress dispatcher with it, so the two cannot disagree.
import { isIP } from "node:net";

/** A host the keeper treats as private by name: a bare name, or `.local`, `.lan` or `.internal`. */
export function isPrivateConnectorName(host: string): boolean {
  const h = host.toLowerCase();
  return !h.includes(".") || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".internal");
}

/** The host of an address the keeper would classify as public, or undefined for anything else. */
export function publicConnectorHost(value: string): string | undefined {
  const text = value.trim();
  if (!text || text.length > 200 || /[\s\\]/.test(text)) return undefined;
  let url: URL;
  try { url = new URL(text); } catch { return undefined; }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash) return undefined;
  if (url.pathname !== "/" && url.pathname !== "") return undefined;
  const host = url.hostname.toLowerCase();
  if (host.startsWith("[") || isIP(host) !== 0 || isPrivateConnectorName(host)) return undefined;
  return host;
}
