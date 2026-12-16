import { describe, expect, it } from 'vitest';
import { mergeThreads } from './merge-threads';
import type { Thread } from '#lib/schema.ts';

const t = (id: string, last_message_at: number, extra: Partial<Thread> = {}) =>
	({ id, last_message_at, ...extra }) as Thread;
const DESC = { field: 'last_message_at', direction: 'DESC' as const };

describe('mergeThreads', () => {
	it('returns a single source untouched', () => {
		const threads = [t('a', 1), t('b', 9)];
		expect(mergeThreads([{ threads, remaining: 0 }], DESC)).toBe(threads);
	});

	it('interleaves mailboxes newest first', () => {
		const merged = mergeThreads(
			[
				{ threads: [t('p1', 50), t('p2', 10)], remaining: 0 },
				{ threads: [t('t1', 40), t('t2', 5)], remaining: 0 },
			],
			DESC,
		);
		expect(merged.map((x) => x.id)).toEqual(['p1', 't1', 'p2', 't2']);
	});

	it('drops rows past the cut-off of a full source', () => {
		// The team list came back full at 30, so it may hold more rows older than
		// 30 that weren't returned. Personal rows older than 30 would show above
		// them once they arrived, so they wait.
		const merged = mergeThreads(
			[
				{ threads: [t('p1', 50), t('p2', 10)], remaining: 0 },
				{ threads: [t('t1', 40), t('t2', 30)], remaining: 5 },
			],
			DESC,
		);
		expect(merged.map((x) => x.id)).toEqual(['p1', 't1', 't2']);
	});

	it('honours ascending order (snoozed: soonest wake first)', () => {
		const ASC = { field: 'snoozed_until', direction: 'ASC' as const };
		const merged = mergeThreads(
			[
				{
					threads: [t('p1', 0, { snoozed_until: 20 }), t('p2', 0, { snoozed_until: 90 })],
					remaining: 5,
				},
				{ threads: [t('t1', 0, { snoozed_until: 10 })], remaining: 0 },
			],
			ASC,
		);
		expect(merged.map((x) => x.id)).toEqual(['t1', 'p1', 'p2']);
	});
});
