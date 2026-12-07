/**
 * Naming a team mailbox on a request. Everything a browser fetches belongs to
 * one mailbox; the server picks it from the `Org-ID` header, or from `?org=` on
 * the URLs that can't carry a header (iframes, images, links, websockets).
 *
 * The personal mailbox is the server's default, so its URLs carry nothing: they
 * stay byte-identical to what they were before teams, which keeps every body
 * already in the device cache (keyed by URL) valid.
 */

/** `url` with `?org=` added when `org` names a team; unchanged otherwise. */
export function withOrg(url: string, org: string | undefined): string {
	if (!org) return url;
	return `${url}${url.includes('?') ? '&' : '?'}org=${encodeURIComponent(org)}`;
}

/** Headers that point a fetch at `org` (none for the personal mailbox). */
export function orgHeaders(org: string | undefined): Record<string, string> {
	return org ? { 'Org-ID': org } : {};
}

/** `fetch` bound to one mailbox: every request names it. */
export function orgFetch(org: string | undefined, base: typeof fetch = fetch): typeof fetch {
	if (!org) return base;
	return (input, init) => {
		const headers = new Headers(init?.headers);
		headers.set('Org-ID', org);
		return base(input, { ...init, headers });
	};
}
