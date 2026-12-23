import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import rehypeParse from 'rehype-parse';
import { htmlToBlocks, type HtmlNode } from './html-doc';
import { docToText } from './compose';

interface Hast {
	type: string;
	tagName?: string;
	value?: string;
	properties?: Record<string, unknown>;
	children?: Hast[];
}
/** The browser's DOM shape, from the parser the sanitizer already uses. */
function toNode(h: Hast): HtmlNode {
	return {
		nodeType: h.type === 'text' ? 3 : h.type === 'comment' ? 8 : 1,
		nodeName: h.type === 'text' ? '#text' : (h.tagName ?? h.type).toUpperCase(),
		nodeValue: h.value ?? null,
		childNodes: (h.children ?? []).map(toNode),
		getAttribute: (name) => (h.properties?.[name] == null ? null : String(h.properties[name])),
	};
}
const parse = (html: string) =>
	htmlToBlocks(toNode(unified().use(rehypeParse, { fragment: true }).parse(html) as Hast));
const lines = (html: string) => parse(html).map((n) => docToText(n).trim());

describe('htmlToBlocks', () => {
	it('keeps paragraphs, line breaks and one blank line between blocks', () => {
		expect(lines('<div>Hi</div><div><br></div><div><br></div><div>one<br>two</div>')).toEqual([
			'Hi',
			'',
			'one\ntwo',
		]);
	});

	it('collapses source whitespace but not the spaces between words', () => {
		expect(lines('<p>\n  a <b> bold </b>\n  word\n</p>')).toEqual(['a bold word']);
	});

	it('keeps every line of a text-only body', () => {
		expect(lines('<div style="white-space:pre-wrap">a\n\nb  c\nd</div>')).toEqual([
			'a',
			'',
			'b  c',
			'd',
		]);
	});

	it('keeps links and emphasis as marks', () => {
		const [p] = parse('<p>See <a href="https://x.test/a"><b>this</b></a></p>');
		expect(p.content?.[1]).toEqual({
			type: 'text',
			text: 'this',
			marks: [{ type: 'link', attrs: { href: 'https://x.test/a' } }, { type: 'bold' }],
		});
	});

	it('never makes a link out of an unsafe or in-page address', () => {
		expect(JSON.stringify(parse('<a href="javascript:x">a</a><a href="#top">b</a>'))).not.toMatch(
			/link/,
		);
	});

	it('nests lists and quotes', () => {
		const [list, quote] = parse(
			'<ol start="3"><li>a<ul><li>b</li></ul></li><li></li></ol><blockquote><p>q</p></blockquote>',
		);
		expect(list).toMatchObject({ type: 'ordered_list', attrs: { start: 3 } });
		expect(list.content).toHaveLength(1);
		expect(list.content?.[0].content?.map((n) => n.type)).toEqual(['paragraph', 'bullet_list']);
		expect(quote.type).toBe('blockquote');
	});

	it('reads a row of plain cells as one line and layout cells top to bottom', () => {
		expect(lines('<table><tr><td>Total</td><td>$20</td></tr></table>')).toEqual(['Total | $20']);
		expect(
			lines('<table><tr><td><p>Left</p></td><td><p>Right</p></td></tr></table>'),
		).toEqual(['Left', 'Right']);
	});

	it('drops hidden preview text, styles and tracking pixels', () => {
		expect(
			parse(
				'<style>p{}</style><div style="display: none">preview</div>' +
					'<img src="https://x.test/p.gif" width="1" height="1"><p>Body</p>',
			),
		).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] }]);
	});

	it('points proxied images back at the sender and leaves embedded ones out', () => {
		expect(
			parse(
				`<img src="/api/img?u=${encodeURIComponent('https://x.test/a.png?b=1')}" alt="Logo">` +
					'<img src="/api/attachments/cid/ab/0">',
			),
		).toEqual([{ type: 'image', attrs: { src: 'https://x.test/a.png?b=1', alt: 'Logo' } }]);
	});
});
