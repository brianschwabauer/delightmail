import { describe, it, expect } from 'vitest';
import { viewToQuery, viewTitle } from './views';

describe('viewToQuery', () => {
	it('maps inbox to a folder eq filter ordered by last_message_at', () => {
		const q = viewToQuery('inbox');
		expect(q.where).toEqual({ folder: { eq: 'inbox' } });
		expect(q.order).toEqual([{ field: 'last_message_at', direction: 'DESC' }]);
	});

	it('maps filtered to the quarantine folder', () => {
		expect(viewToQuery('filtered').where).toEqual({ folder: { eq: 'quarantine' } });
	});

	it('maps notifications and pitches to their own folders', () => {
		expect(viewToQuery('notifications').where).toEqual({ folder: { eq: 'notifications' } });
		expect(viewToQuery('pitches').where).toEqual({ folder: { eq: 'pitches' } });
	});

	it('maps starred to a boolean filter', () => {
		expect(viewToQuery('starred').where).toEqual({ starred: true });
	});

	it('maps sent/drafts/archive/spam/trash to their folders', () => {
		for (const v of ['sent', 'drafts', 'archive', 'spam', 'trash']) {
			expect(viewToQuery(v).where).toEqual({ folder: { eq: v } });
		}
	});

	it('lists conversations with a send waiting, soonest first', () => {
		const q = viewToQuery('scheduled');
		expect(q.where).toEqual({ scheduled_at: { gt: 0 } });
		expect(q.order).toEqual([{ field: 'scheduled_at', direction: 'ASC' }]);
	});

	it('lists conversations with a send that has not gone through', () => {
		const q = viewToQuery('outbox');
		expect(q.where).toEqual({ outbox_at: { gt: 0 } });
		expect(q.order).toEqual([{ field: 'outbox_at', direction: 'ASC' }]);
	});

	it('lists the signed-in member’s drafts wherever they live', () => {
		expect(viewToQuery('drafts', { me: 'u1' }).where).toEqual({ draft_by: 'u1' });
	});

	it('applies an account scope filter when given', () => {
		const q = viewToQuery('inbox', { account_id: 'acc-1' });
		expect(q.where).toEqual({ folder: { eq: 'inbox' }, account_ids: 'acc-1' });
	});

	it('maps search to a term query', () => {
		const q = viewToQuery('search', { term: 'invoice' });
		expect(q.term).toBe('invoice');
	});

	it('maps label/<id> to a label filter', () => {
		expect(viewToQuery('label/work').where).toEqual({ label_ids: 'work' });
	});

	it('falls back to inbox for unknown views', () => {
		expect(viewToQuery('nonsense').where).toEqual({ folder: { eq: 'inbox' } });
	});
});

describe('viewTitle', () => {
	it('returns friendly titles', () => {
		expect(viewTitle('inbox')).toBe('Inbox');
		expect(viewTitle('filtered')).toBe('AI Filtered');
		expect(viewTitle('label/x')).toBe('Label');
	});
});
