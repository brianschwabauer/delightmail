import { describe, it, expect } from 'vitest';
import {
	mintMessageId,
	buildReferences,
	replySubject,
	replyAllRecipients,
	replyRecipients,
	quoteText,
	docToText,
	mergeSignatureDoc,
	buildQuoteDoc,
	splitQuoteDoc,
	withQuoteDoc,
	buildForwardDoc,
} from './compose';

const para = (t: string) => ({ type: 'paragraph', content: [{ type: 'text', text: t }] });

describe('docToText', () => {
	it('flattens paragraphs to newline-separated text', () => {
		const doc = { type: 'doc', content: [para('hello'), para('world')] };
		expect(docToText(doc).trim()).toBe('hello\nworld');
	});
});

describe('mergeSignatureDoc', () => {
	it('appends the signature below a -- marker without touching the body', () => {
		const body = { type: 'doc', content: [para('my message')] };
		const sig = { type: 'doc', content: [para('Brian')] };
		const merged = mergeSignatureDoc(body, sig);
		expect(merged.content?.[0]).toEqual(para('my message'));
		expect(docToText(merged)).toContain('-- ');
		expect(docToText(merged)).toContain('Brian');
	});
	it('is a no-op when there is no signature', () => {
		const body = { type: 'doc', content: [para('x')] };
		expect(mergeSignatureDoc(body, null).content).toHaveLength(1);
	});
});

describe('buildQuoteDoc', () => {
	it('produces an empty paragraph then a blockquote with attribution', () => {
		const doc = buildQuoteDoc({ from: { name: 'Ann', email: 'a@x' }, date: 0, text: 'hi\nthere' });
		expect(doc.content?.[0]).toEqual({ type: 'paragraph' });
		expect(doc.content?.[1]?.type).toBe('blockquote');
		expect(docToText(doc)).toContain('Ann');
		expect(docToText(doc)).toContain('hi');
	});
});

describe('splitQuoteDoc / withQuoteDoc', () => {
	const quoted = () =>
		buildQuoteDoc({ from: { name: 'Ann', email: 'a@x' }, date: 0, text: 'hi\nthere' });

	it('folds a reply quote out of the doc and puts it back unchanged', () => {
		const doc = quoted();
		const { body, quote } = splitQuoteDoc(doc);
		expect(body.content).toEqual([{ type: 'paragraph' }]);
		expect(quote?.type).toBe('blockquote');
		expect(withQuoteDoc(body, quote)).toEqual(doc);
	});

	it('keeps what was written above the quote, and drops empty lines after it', () => {
		const doc = quoted();
		doc.content = [para('Sounds good'), doc.content![1], { type: 'paragraph' }];
		const { body, quote } = splitQuoteDoc(doc);
		expect(body.content).toEqual([para('Sounds good')]);
		expect(docToText(quote)).toContain('Ann wrote:');
	});

	it('leaves a blockquote that is not a reply quote in the editor', () => {
		const doc = {
			type: 'doc',
			content: [para('Look:'), { type: 'blockquote', content: [para('a famous line')] }],
		};
		expect(splitQuoteDoc(doc).quote).toBeNull();
		expect(splitQuoteDoc(doc).body).toEqual(doc);
	});

	it('leaves a quote with writing after it (an inline reply) alone', () => {
		const doc = quoted();
		doc.content = [doc.content![1], para('my answer')];
		expect(splitQuoteDoc(doc).quote).toBeNull();
	});

	it('puts the signature above the quoted history', () => {
		const doc = quoted();
		doc.content = [para('Sounds good'), doc.content![1]];
		const merged = mergeSignatureDoc(doc, { type: 'doc', content: [para('Brian')] });
		const text = docToText(merged);
		expect(text.indexOf('Brian')).toBeLessThan(text.indexOf('Ann wrote:'));
		expect(merged.content?.at(-1)?.type).toBe('blockquote');
	});
});

describe('mintMessageId', () => {
	it('uses the sender domain', () => {
		expect(mintMessageId('brian@example.com', 'abc')).toBe('<abc@example.com>');
	});
	it('falls back to a local domain', () => {
		expect(mintMessageId('bogus', 'abc')).toBe('<abc@delightmail.local>');
	});
});

describe('buildReferences', () => {
	it('appends in-reply-to to the chain', () => {
		expect(buildReferences(['<a@x>'], '<b@x>')).toEqual(['<a@x>', '<b@x>']);
	});
	it('does not duplicate', () => {
		expect(buildReferences(['<a@x>'], '<a@x>')).toEqual(['<a@x>']);
	});
	it('handles no parent references', () => {
		expect(buildReferences(undefined, '<b@x>')).toEqual(['<b@x>']);
	});
});

describe('replySubject', () => {
	it('adds Re: without doubling', () => {
		expect(replySubject('Hello', 'reply')).toBe('Re: Hello');
		expect(replySubject('Re: Hello', 'reply')).toBe('Re: Hello');
	});
	it('adds Fwd: and strips existing prefix', () => {
		expect(replySubject('Re: Hello', 'forward')).toBe('Fwd: Hello');
	});
});

describe('replyAllRecipients', () => {
	it('replies to the sender, ccs the rest, excludes self', () => {
		const r = replyAllRecipients(
			{
				from: { email: 'sarah@x.com' },
				to: [{ email: 'me@x.com' }, { email: 'bob@x.com' }],
				cc: [{ email: 'carol@x.com' }],
			},
			['me@x.com'],
		);
		expect(r.to.map((a) => a.email)).toEqual(['sarah@x.com']);
		expect(r.cc.map((a) => a.email).sort()).toEqual(['bob@x.com', 'carol@x.com']);
	});
	it('prefers reply-to over from', () => {
		const r = replyAllRecipients(
			{ from: { email: 'noreply@x.com' }, reply_to: [{ email: 'real@x.com' }] },
			[],
		);
		expect(r.to.map((a) => a.email)).toEqual(['real@x.com']);
	});
});

describe('replyRecipients', () => {
	const incoming = {
		from: { email: 'sarah@x.com' },
		to: [{ email: 'me@x.com' }, { email: 'bob@x.com' }],
		cc: [{ email: 'carol@x.com' }],
	};
	it('replies to the sender only', () => {
		const r = replyRecipients(incoming, ['me@x.com'], false);
		expect(r.to.map((a) => a.email)).toEqual(['sarah@x.com']);
		expect(r.cc).toEqual([]);
	});
	it('prefers reply-to over from', () => {
		const r = replyRecipients(
			{ from: { email: 'noreply@x.com' }, reply_to: [{ email: 'real@x.com' }] },
			[],
			false,
		);
		expect(r.to.map((a) => a.email)).toEqual(['real@x.com']);
	});
	it('reply-all matches replyAllRecipients for incoming mail', () => {
		expect(replyRecipients(incoming, ['me@x.com'], true)).toEqual(
			replyAllRecipients(incoming, ['me@x.com']),
		);
	});
	it('a follow-up to your own message goes to its recipients', () => {
		const sent = {
			from: { email: 'ME@x.com' },
			to: [{ email: 'sarah@x.com' }],
			cc: [{ email: 'bob@x.com' }, { email: 'me@x.com' }],
		};
		const r = replyRecipients(sent, ['me@x.com'], false);
		expect(r.to.map((a) => a.email)).toEqual(['sarah@x.com']);
		expect(r.cc).toEqual([]);
		const all = replyRecipients(sent, ['me@x.com'], true);
		expect(all.to.map((a) => a.email)).toEqual(['sarah@x.com']);
		expect(all.cc.map((a) => a.email)).toEqual(['bob@x.com']);
	});
	it('treats is_outbound as self even when from is unknown', () => {
		const r = replyRecipients(
			{ from: { email: 'alias@mine.com' }, to: [{ email: 'sarah@x.com' }], is_outbound: true },
			[],
			false,
		);
		expect(r.to.map((a) => a.email)).toEqual(['sarah@x.com']);
	});
	it('a note-to-self replies to self', () => {
		const r = replyRecipients(
			{ from: { email: 'me@x.com' }, to: [{ email: 'me@x.com' }] },
			['me@x.com'],
			false,
		);
		expect(r.to.map((a) => a.email)).toEqual(['me@x.com']);
	});
});

describe('quoteText', () => {
	it('prefixes each line with >', () => {
		const q = quoteText('line1\nline2', { name: 'Sarah' }, 0);
		expect(q).toContain('> line1');
		expect(q).toContain('> line2');
		expect(q).toContain('Sarah wrote:');
	});
});

describe('buildForwardDoc', () => {
	const doc = buildForwardDoc(
		{
			from: { name: 'Ann', email: 'ann@x.test' },
			to: [{ email: 'me@x.test' }],
			date: Date.UTC(2026, 0, 2),
			subject: 'Plans',
		},
		[para('first'), para('last')],
	);

	it('names the original and keeps its whole body', () => {
		const text = docToText(doc);
		expect(text).toMatch(/Forwarded message/);
		expect(text).toContain('From: Ann <ann@x.test>\n');
		expect(text).toContain('Subject: Plans\nTo: me@x.test\n');
		expect(text).not.toMatch(/Cc:/);
		expect(text.trimEnd().endsWith('first\nlast')).toBe(true);
	});

	it('puts the signature above the forwarded message', () => {
		const signed = mergeSignatureDoc(doc, { type: 'doc', content: [para('Sig')] });
		const texts = (signed.content ?? []).map((n) => docToText(n).trim());
		expect(texts.indexOf('Sig')).toBeLessThan(texts.findIndex((t) => t.includes('Forwarded')));
		expect(texts.at(-1)).toBe('last');
	});
});
