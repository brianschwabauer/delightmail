/**
 * Keeps the on-device mail cache (`dm-bodies`: message bodies, images and
 * attachments) under a size limit. Nothing in it is the only copy, so what goes
 * is what is least likely to be opened again: bodies an older app version
 * cached, then images and files, then bodies of mail outside the kept window.
 * Recent mail's bodies always stay, so it still opens offline.
 */
import { BODY_VERSION } from './body-url';

const MAX_BYTES = 300 * 1024 * 1024;
/** Trim a little past the limit, so the next few images don't start it again. */
const TRIM_TO_BYTES = 240 * 1024 * 1024;

export interface CacheEntry {
	url: string;
	size: number;
}

/** The message a cached body belongs to; null for an image, a file or a raw source. */
function bodyOf(url: string): { id: string; version: number } | null {
	const { pathname, searchParams } = new URL(url, 'http://local');
	const id = pathname.match(/^\/api\/messages\/([^/]+)\/body$/)?.[1];
	return id ? { id: decodeURIComponent(id), version: Number(searchParams.get('v')) } : null;
}

/** Which entries to delete (oldest first within each kind) to fit under the limit. */
export function planTrim(
	entries: CacheEntry[],
	keep: ReadonlySet<string>,
	max = MAX_BYTES,
	trim_to = TRIM_TO_BYTES,
): string[] {
	let total = entries.reduce((n, e) => n + e.size, 0);
	if (total <= max) return [];
	const rank = (e: CacheEntry): number => {
		const body = bodyOf(e.url);
		if (!body) return 1;
		if (body.version !== BODY_VERSION) return 0;
		return keep.has(body.id) ? 3 : 2;
	};
	const candidates = entries
		.map((entry) => ({ entry, rank: rank(entry) }))
		.filter((c) => c.rank < 3)
		.sort((a, b) => a.rank - b.rank);
	const out: string[] = [];
	for (const { entry } of candidates) {
		if (total <= trim_to) break;
		total -= entry.size;
		out.push(entry.url);
	}
	return out;
}

/** Entries never change size, so each is measured once per session. */
const sizes = new Map<string, number>();

/** `keep` holds the ids of the messages whose bodies must stay. */
export async function trimBodyCache(cache: Cache, keep: ReadonlySet<string>): Promise<void> {
	// Everything the app stores on the device is an upper bound for this cache:
	// under the limit there is nothing to measure.
	const { usage } = (await navigator.storage?.estimate?.()) ?? {};
	if (usage !== undefined && usage <= MAX_BYTES) return;
	const entries: CacheEntry[] = [];
	for (const req of await cache.keys()) {
		let size = sizes.get(req.url);
		if (size === undefined) {
			size = (await (await cache.match(req))?.blob())?.size ?? 0;
			sizes.set(req.url, size);
		}
		entries.push({ url: req.url, size });
	}
	for (const url of planTrim(entries, keep)) {
		await cache.delete(url);
		sizes.delete(url);
	}
}
