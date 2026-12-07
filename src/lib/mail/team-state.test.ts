import { describe, expect, it } from 'vitest';
import { asSeenBy, teamUnread } from './team-state';

describe('teamUnread', () => {
	it('is unread for everyone until they read it', () => {
		const t = { unread_count: 2, read_by: [] };
		expect(teamUnread(t, 'alice')).toBe(2);
		expect(teamUnread({ ...t, read_by: ['alice'] }, 'alice')).toBe(0);
		expect(teamUnread({ ...t, read_by: ['alice'] }, 'bob')).toBe(2);
	});

	it('stays read when there is no unread mail (backfilled history)', () => {
		expect(teamUnread({ unread_count: 0, read_by: [] }, 'alice')).toBe(0);
	});

	it('treats threads from before read_by as unread when they have unread mail', () => {
		expect(teamUnread({ unread_count: 1, read_by: null as never }, 'alice')).toBe(1);
	});
});

describe('asSeenBy', () => {
	it('leaves personal threads and unchanged threads as the same object', () => {
		const t = { id: 'x', unread_count: 1, read_by: ['alice'] };
		expect(asSeenBy(t, false, 'alice')).toBe(t);
		expect(asSeenBy(t, true, 'bob')).toBe(t);
		expect(asSeenBy(t, true, 'alice')).toEqual({ ...t, unread_count: 0 });
	});
});
