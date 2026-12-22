/**
 * Origin gate for POST /api/sessions (audit 7.9). Session creation is
 * unauthenticated by design (it mints the tokens), so without this check any
 * website could mint sessions from a visitor's browser. Browsers always send
 * Origin on POST; non-browser clients do not, and stay allowed.
 *
 * The Facet app runs in a Capacitor WebView with default config (no
 * server.hostname/androidScheme override in capacitor.config.ts), so its
 * origin is https://localhost on Android and capacitor://localhost on iOS.
 * Local dev servers (vite) are http://localhost:<port>. Everything else —
 * public web origins, "null" (sandboxed/file pages), lookalike hosts such as
 * localhost.evil.example — is rejected.
 */
export function isAllowedSessionOrigin(origin: string | null): boolean {
  if (origin === null) return true; // non-browser client (curl, MCP tooling, tests)
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  // capacitor: is not a WHATWG "special scheme", so URL.origin is "null" for it;
  // match the exact serialized form the iOS WebView sends instead.
  if (url.protocol === "capacitor:") return origin === "capacitor://localhost";
  // A real Origin header is exactly scheme://host[:port]: no path, no trailing
  // slash, no userinfo. "null" and file:// serialize to origin "null" and fail here.
  if (url.origin !== origin) return false;
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}
