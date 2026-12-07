import { describe, expect, it, vi } from 'vitest';
import { orgFetch, withOrg } from './org-url';
import { bodyUrl } from './body-url';

describe('withOrg', () => {
	it('leaves personal-mailbox URLs byte-identical (device caches key on them)', () => {
		expect(withOrg('/api/attachments/x', undefined)).toBe('/api/attachments/x');
		expect(bodyUrl('m1', 'dark')).not.toContain('org=');
	});

	it('names a team mailbox with ?org= or &org=', () => {
		expect(withOrg('/api/attachments/x', 'T')).toBe('/api/attachments/x?org=T');
		expect(withOrg('/a?b=1', 'T 1')).toBe('/a?b=1&org=T%201');
		expect(bodyUrl('m1', 'light', 'T')).toMatch(/\?scheme=light&v=\d+&org=T$/);
	});
});

describe('orgFetch', () => {
	it('adds Org-ID to every request without dropping other headers', async () => {
		const base = vi.fn(async () => new Response('ok'));
		await orgFetch('T', base as unknown as typeof fetch)('/api/send', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
		});
		const init = (base.mock.calls[0] as unknown as [string, RequestInit])[1];
		const headers = new Headers(init.headers);
		expect(headers.get('Org-ID')).toBe('T');
		expect(headers.get('content-type')).toBe('application/json');
		expect(init.method).toBe('POST');
	});

	it('is plain fetch for the personal mailbox', () => {
		const base = vi.fn() as unknown as typeof fetch;
		expect(orgFetch(undefined, base)).toBe(base);
	});
});
