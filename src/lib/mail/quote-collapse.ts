/**
 * Folds the quoted history at the end of a message body behind a "•••" toggle,
 * the way Gmail trims it. Runs on the reading pane's body document from the
 * parent page (the frame is same-origin but script-free), and uses a native
 * <details>, so opening it needs no script inside the frame.
 *
 * Only TRAILING quotes fold: a quote with the sender's own words after it is an
 * inline reply, and hiding it would hide what they wrote. Forwards stay open,
 * since the forwarded mail is the message.
 */

/** Elements mail clients wrap the quoted reply in, outermost first. */
const QUOTE_SELECTORS = [
	'.gmail_quote_container',
	'.gmail_quote',
	'[name="messageReplySection"]', // Spark
	'.protonmail_quote',
	'.yahoo_quoted',
	'blockquote',
];

/** Outlook marks where its quoted header block starts; everything after is quote. */
const QUOTE_FROM_HERE_SELECTORS = ['#divRplyFwdMsg', '#appendonsend'];

/** "On <date>, <who> wrote:" and its common translations, at the end of a run of text. */
const ATTRIBUTION =
	/(?:^|\n|\s)((?:On\s[\s\S]{4,300}?wrote|Le\s[\s\S]{4,300}?a écrit|Am\s[\s\S]{4,300}?schrieb[\s\S]{0,60}?|El\s[\s\S]{4,300}?escribió)\s?:?|-{3,}\s*Original Message\s*-{3,})\s*$/i;

/** A quote that opens with its own attribution (how this app quotes). */
const LEADING_ATTRIBUTION = /^\s*On\s[\s\S]{4,300}?wrote:?/i;

const FORWARD = /^\s*(?:-{3,}\s*Forwarded message|Begin forwarded message)/i;

/** A trailing run of "> " lines in plain-text mail, optionally led by its attribution line. */
const TEXT_QUOTE =
	/(?:^|\n)((?:On\s[^\n]{4,300}?wrote:?[ \t]*\n(?:[ \t]*\n)*)?>[^\n]*(?:\n(?:>[^\n]*|[ \t]*))*\s*)$/;

const STYLE = `
details.dm-quote{margin:4px 0 0}
details.dm-quote>summary{display:inline-flex;align-items:center;justify-content:center;
	inline-size:30px;block-size:16px;border-radius:999px;cursor:pointer;list-style:none;
	font:700 11px/1 system-ui,sans-serif;letter-spacing:1px;color:inherit;opacity:.65;
	background:color-mix(in oklch,currentColor 14%,transparent);user-select:none;
	transition:opacity .15s,background-color .15s}
details.dm-quote>summary::-webkit-details-marker{display:none}
details.dm-quote>summary:hover{opacity:1;background:color-mix(in oklch,currentColor 22%,transparent)}
details.dm-quote>summary:focus-visible{outline:2px solid color-mix(in oklch,currentColor 60%,transparent);outline-offset:2px}
details.dm-quote[open]>summary{margin-block-end:10px}
`;

/** Collapse the trailing quote, once per document. Returns true when it changed the DOM. */
export function collapseQuotedText(doc: Document): boolean {
	const body = doc.body;
	if (!body || body.hasAttribute('data-dm-quotes')) return false;
	body.setAttribute('data-dm-quotes', '');

	const range = findQuoteRange(doc, body);
	if (!range) return false;
	const [first] = range;
	const quote_text = range.map((n) => n.textContent ?? '').join('');
	if (FORWARD.test(quote_text)) return false;
	// Nothing written above the quote: folding it would leave an empty message.
	if (!significant(textBefore(first, body))) return false;

	const details = doc.createElement('details');
	details.className = 'dm-quote';
	const summary = doc.createElement('summary');
	summary.textContent = '•••';
	summary.title = 'Show quoted text';
	summary.setAttribute('aria-label', 'Show quoted text');
	const inner = doc.createElement('div');
	first.parentNode!.insertBefore(details, first);
	details.appendChild(summary);
	details.appendChild(inner);
	for (const node of range) inner.appendChild(node);

	const style = doc.createElement('style');
	style.textContent = STYLE;
	(doc.head ?? body).appendChild(style);
	return true;
}

/** The nodes to fold, in document order (siblings of one parent), or null. */
function findQuoteRange(doc: Document, body: HTMLElement): Node[] | null {
	for (const selector of QUOTE_FROM_HERE_SELECTORS) {
		const marker = body.querySelector(selector);
		if (!marker?.parentNode) continue;
		// Outlook draws a rule just above its header block; take it along.
		let start: Node = marker;
		const prev = previousSignificant(marker);
		if (prev && isElement(prev) && prev.tagName === 'HR') start = prev;
		if (significant(textAfter(marker.parentNode as Node, body))) continue;
		return withLeadingBlanks(siblingsFrom(start));
	}

	for (const selector of QUOTE_SELECTORS) {
		for (const el of body.querySelectorAll(selector)) {
			// The outermost match only: a nested quote is folded along with its parent.
			if (el.parentElement?.closest(QUOTE_SELECTORS.join(','))) continue;
			if (significant(textAfter(el, body))) continue;
			const lead = attribution(el);
			// A bare <blockquote> is also how mail indents things; fold it only when
			// it reads as a reply (cite type, or an attribution above or atop it).
			if (
				selector === 'blockquote' &&
				el.getAttribute('type') !== 'cite' &&
				!lead.some((n) => ATTRIBUTION.test(n.textContent ?? '')) &&
				!LEADING_ATTRIBUTION.test(el.textContent ?? '')
			) {
				continue;
			}
			return withLeadingBlanks([...lead, el]);
		}
	}

	return textQuote(doc, body);
}

/** Plain-text mail (or HTML that carries it): a trailing run of "> " lines. */
function textQuote(doc: Document, body: HTMLElement): Node[] | null {
	const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT);
	let last: Text | null = null;
	for (let n = walker.nextNode(); n; n = walker.nextNode()) {
		if (significant(n.textContent ?? '')) last = n as Text;
	}
	if (!last) return null;
	const match = TEXT_QUOTE.exec(last.data);
	if (!match || significant(textAfter(last, body))) return null;
	const at = match.index + match[0].indexOf(match[1]);
	if (at === 0) return [last];
	return [last.splitText(at)];
}

/**
 * The attribution line just above a quote ("On …, … wrote:"), as the nodes to
 * fold with it: an element holding only that line, or the tail of a text node
 * (split off so the words before it stay put), plus the <br>s in between.
 */
function attribution(quote: Element): Node[] {
	const between: Node[] = [];
	let node = quote.previousSibling;
	while (node && isBlank(node)) {
		between.unshift(node);
		node = node.previousSibling;
	}
	if (!node) return between;
	const text = node.textContent ?? '';
	const match = ATTRIBUTION.exec(text);
	if (!match) return between;
	if (node.nodeType === Node.TEXT_NODE) {
		const at = match.index + match[0].indexOf(match[1]);
		const tail = at > 0 ? (node as Text).splitText(at) : (node as Text);
		return [tail, ...between];
	}
	// An element counts only when the attribution is all it says.
	if (text.trim().length - match[1].length > 2) return between;
	return [node, ...between];
}

/** Line breaks, whitespace and empty wrappers just above the quote fold with it. */
function withLeadingBlanks(nodes: Node[]): Node[] {
	const out = [...nodes];
	let prev = out[0]?.previousSibling ?? null;
	while (prev && isBlank(prev)) {
		out.unshift(prev);
		prev = prev.previousSibling;
	}
	return out;
}

function siblingsFrom(start: Node): Node[] {
	const out: Node[] = [];
	for (let n: Node | null = start; n; n = n.nextSibling) out.push(n);
	return out;
}

function previousSignificant(node: Node): Node | null {
	let prev = node.previousSibling;
	while (prev && isBlank(prev)) prev = prev.previousSibling;
	return prev;
}

/** Whitespace, <br>, or an element with no text and no image. */
function isBlank(node: Node): boolean {
	if (node.nodeType === Node.TEXT_NODE) return !significant(node.textContent ?? '');
	if (node.nodeType === Node.COMMENT_NODE) return true;
	if (!isElement(node)) return false;
	if (node.tagName === 'BR') return true;
	if (node.tagName === 'HR' || node.querySelector('img, hr, table')) return false;
	return !significant(node.textContent ?? '');
}

/** All text after `node` in document order, up to the end of `root`. */
function textAfter(node: Node, root: Node): string {
	let out = '';
	for (let cur: Node | null = node; cur && cur !== root; cur = cur.parentNode) {
		for (let sib = cur.nextSibling; sib; sib = sib.nextSibling) {
			if (isElement(sib) && (sib.tagName === 'STYLE' || sib.tagName === 'SCRIPT')) continue;
			out += sib.textContent ?? '';
		}
	}
	return out;
}

/** All text before `node` in document order, from the start of `root`. */
function textBefore(node: Node, root: Node): string {
	let out = '';
	for (let cur: Node | null = node; cur && cur !== root; cur = cur.parentNode) {
		for (let sib = cur.previousSibling; sib; sib = sib.previousSibling) {
			if (isElement(sib) && (sib.tagName === 'STYLE' || sib.tagName === 'SCRIPT')) continue;
			out = (sib.textContent ?? '') + out;
		}
	}
	return out;
}

/**
 * The body lives in the frame's realm, so `instanceof Element` (this realm's
 * Element) is always false there. Node type constants are the same everywhere.
 */
function isElement(node: Node): node is Element {
	return node.nodeType === Node.ELEMENT_NODE;
}

/** Visible characters, ignoring whitespace (incl. nbsp and zero-width). */
function significant(text: string): boolean {
	return /[^\s ​-‍﻿]/.test(text);
}
