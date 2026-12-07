import type { Thread } from '#lib/schema.ts';

/**
 * Merge each mailbox's threads into one list, in the view's order.
 *
 * Each source returns at most `limit` rows. A source that came back full may
 * have more rows behind its last one, so the merged list is only exact down to
 * the earliest such cut-off: anything sorting after it is dropped rather than
 * shown out of place (it would jump in later, between rows already on screen).
 */
export function mergeThreads(
	sources: Array<{ threads: Thread[]; limit: number }>,
	order: { field: string; direction: 'ASC' | 'DESC' } | undefined,
): Thread[] {
	if (sources.length === 1) return sources[0].threads;
	const field = (order?.field ?? 'last_message_at') as keyof Thread;
	const asc = order?.direction === 'ASC';
	const key = (t: Thread) => Number(t[field] ?? 0);

	let cutoff: number | null = null;
	for (const s of sources) {
		if (s.threads.length < s.limit) continue;
		const last = s.threads.at(-1);
		if (!last) continue;
		const k = key(last);
		if (cutoff === null || (asc ? k < cutoff : k > cutoff)) cutoff = k;
	}

	const merged = sources.flatMap((s) => s.threads);
	merged.sort((a, b) => (asc ? key(a) - key(b) : key(b) - key(a)));
	if (cutoff === null) return merged;
	const c = cutoff;
	return merged.filter((t) => (asc ? key(t) <= c : key(t) >= c));
}
