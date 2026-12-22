// Render signatures: topbar/tabs/strip are rebuilt with replaceChildren()
// on every state emit. On Android WebView over the WebGL canvas, tearing
// down and recreating identical DOM is what leaves ghost/double text
// behind (old layer composited under the new one at a sub-pixel offset).
// Skipping the rebuild when nothing the region displays has changed
// removes that churn at the source.
export function signature(parts: readonly unknown[]): string {
  return JSON.stringify(parts);
}
export function shouldRebuild(previous: string | null, next: string): boolean {
  return previous !== next;
}
