export interface ThreadExpansionItem {
  id: string | number;
  hidden?: boolean | null;
  displayType?: string | null;
}

function isVisibleThread(thread: ThreadExpansionItem): boolean {
  return !thread.hidden && thread.displayType !== "internal";
}

export function getLatestVisibleThreadId(threads: readonly ThreadExpansionItem[]): string | null {
  const latestThread = [...threads].reverse().find(isVisibleThread);
  return latestThread ? String(latestThread.id) : null;
}

export function preserveExpandedThreadIds(
  expandedThreadIds: readonly string[],
  threads: readonly ThreadExpansionItem[],
): string[] {
  const visibleThreadIds = new Set(
    threads.filter(isVisibleThread).map((thread) => String(thread.id)),
  );
  const retainedThreadIds = expandedThreadIds.filter((id) => visibleThreadIds.has(id));

  // An empty list is a deliberate user choice: do not reopen the latest message
  // just because a background refresh returned a new array instance.
  if (expandedThreadIds.length === 0 || retainedThreadIds.length > 0) {
    return retainedThreadIds;
  }

  const latestThreadId = getLatestVisibleThreadId(threads);
  return latestThreadId ? [latestThreadId] : [];
}
