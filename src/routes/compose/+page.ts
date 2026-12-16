import { redirect } from '@sveltejs/kit';
import type { PageLoad } from './$types';

/**
 * PWA entry point for the `mailto:` protocol handler and the share target
 * Both land here; we translate their params into a compose request and
 * bounce into the mail layout, which owns the compose overlay.
 */
export const load: PageLoad = ({ url }) => {
	const out = new URLSearchParams();

	const mailto = url.searchParams.get('mailto');
	if (mailto) {
		// mailto:addr[,addr]?subject=..&body=..&cc=..&bcc=..  (RFC 6068: a `+` is
		// a plus sign, not a space, so it survives the query parsing below).
		const rest = mailto.replace(/^mailto:/i, '');
		const at = rest.indexOf('?');
		const addr = at < 0 ? rest : rest.slice(0, at);
		const q = new URLSearchParams(at < 0 ? '' : rest.slice(at + 1).replaceAll('+', '%2B'));
		const to = [decode(addr), q.get('to')].filter(Boolean).join(',');
		if (to) out.set('to', to);
		for (const key of ['subject', 'body', 'cc', 'bcc']) {
			const value = q.get(key);
			if (value) out.set(key, value);
		}
	} else {
		// Web Share Target (GET): title / text / url.
		const title = url.searchParams.get('title');
		const text = url.searchParams.get('text');
		const shared = url.searchParams.get('url');
		const to = url.searchParams.get('to');
		if (title) out.set('subject', title);
		const body = [text, shared].filter(Boolean).join('\n');
		if (body) out.set('body', body);
		if (to) out.set('to', to);
	}

	out.set('compose', '1');
	redirect(302, `/mail/inbox?${out}`);
};

/** A malformed escape (`%zz`) leaves the text as it was rather than failing the page. */
function decode(text: string): string {
	try {
		return decodeURIComponent(text);
	} catch {
		return text;
	}
}
