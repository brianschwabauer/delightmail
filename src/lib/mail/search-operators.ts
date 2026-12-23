/**
 * Search operator parsing for the `/` search bar. Pure — unit-tested in
 * search-operators.test.ts.
 *
 * Supported operators (everything else stays in the free-text term). A value
 * with spaces goes in quotes: subject:"q3 plan".
 *   from:alice@x.com | from:alice    sender
 *   to:bob                           recipient (To or Cc)
 *   subject:invoice                  text in the subject
 *   after:2026-03-01                 that day or later (also 2026-03, 2026)
 *   before:2026-03-01                earlier than that day
 *   has:attachment                   thread has attachments
 *   is:unread                        thread has unread messages
 *   is:starred                       thread is starred
 *   in:archive / in:trash / …        limit to a folder (all-mail scope)
 */
export interface ParsedSearch {
	/** The free-text term with all operators removed. */
	term: string;
	from?: string;
	to?: string;
	subject?: string;
	/** Epoch ms, start of the named day in local time. */
	after?: number;
	before?: number;
	hasAttachment?: boolean;
	unread?: boolean;
	starred?: boolean;
	/** Folder restriction from in:<folder>. */
	folder?: string;
}

const FOLDER_VALUES = new Set([
	'inbox',
	'quarantine',
	'notifications',
	'pitches',
	'sent',
	'drafts',
	'archive',
	'spam',
	'trash',
	'snoozed',
	'scheduled',
]);

/** The start of a day, month or year, in local time. */
function parseDay(value: string): number | undefined {
	const m = value.match(/^(\d{4})(?:[-/](\d{1,2})(?:[-/](\d{1,2}))?)?$/);
	if (!m) return undefined;
	const [year, month, day] = [Number(m[1]), Number(m[2] ?? 1), Number(m[3] ?? 1)];
	const date = new Date(year, month - 1, day);
	// 2026-02-31 rolls over into March; treat it as the typo it is.
	return date.getMonth() === month - 1 && date.getDate() === day ? date.getTime() : undefined;
}

export function parseSearchInput(input: string): ParsedSearch {
	const out: ParsedSearch = { term: '' };
	const words: string[] = [];
	for (const token of input.match(/[a-z]+:"[^"]*"?|\S+/gi) ?? []) {
		const m = token.match(/^(from|to|subject|after|before|has|is|in):(.+)$/i);
		if (!m) {
			words.push(token);
			continue;
		}
		const op = m[1].toLowerCase();
		const value = m[2].replace(/^"|"$/g, '').trim().toLowerCase();
		const day = op === 'after' || op === 'before' ? parseDay(value) : undefined;
		// An empty quote is a value still being typed.
		if (!value) continue;
		if (op === 'from' || op === 'to' || op === 'subject') out[op] = value;
		else if ((op === 'after' || op === 'before') && day !== undefined) out[op] = day;
		else if (op === 'has' && (value === 'attachment' || value === 'attachments'))
			out.hasAttachment = true;
		else if (op === 'is' && value === 'unread') out.unread = true;
		else if (op === 'is' && value === 'starred') out.starred = true;
		else if (op === 'in' && FOLDER_VALUES.has(value)) out.folder = value;
		// Unknown operator values fall back to plain text so typos still search.
		else words.push(token);
	}
	out.term = words.join(' ');
	return out;
}

/** Whether the search names something about one message (who, when, its subject),
 *  which only the message rows can answer. */
export function isMessageSearch(p: ParsedSearch): boolean {
	return !!(p.from || p.to || p.subject || p.after !== undefined || p.before !== undefined);
}

/** Whether the parsed input has any effect beyond a free-text term. */
export function hasOperators(p: ParsedSearch): boolean {
	return !!(isMessageSearch(p) || p.hasAttachment || p.unread || p.starred || p.folder);
}
