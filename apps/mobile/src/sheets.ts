// One sheet per title at a time. Double-tapping an opener (Menu in the
// stacked two identical sheets; the dimmed one underneath
// read as duplicated menu items. Different titles may still stack.
export function shouldOpenSheet(openTitles: Iterable<string>, title: string): boolean {
  for (const t of openTitles) if (t === title) return false;
  return true;
}
