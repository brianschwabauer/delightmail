/**
 * An email's HTML as an editor document, so a forward carries the whole message
 * and can still be edited. Keeps the text, links, lists, headings, emphasis and
 * remote images; drops the layout (tables, colors, fonts), which the editor has
 * no way to hold. Images embedded in the mail travel as its attachments.
 *
 * Works on any DOM-shaped tree, so it is tested without a browser.
 */
import type { ProseNode } from './compose';

/** The part of a DOM `Node` this reads. */
export interface HtmlNode {
	nodeType: number;
	nodeName: string;
	nodeValue: string | null;
	childNodes: ArrayLike<HtmlNode>;
	getAttribute?: (name: string) => string | null;
}

interface Mark {
	type: string;
	attrs?: Record<string, unknown>;
}

const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
const SKIP = new Set(['STYLE', 'SCRIPT', 'HEAD', 'META', 'TITLE', 'LINK', 'TEMPLATE', 'NOSCRIPT']);
const BLOCK = new Set(
	(
		'ADDRESS ARTICLE ASIDE BLOCKQUOTE BODY CENTER DD DIV DL DT FIGCAPTION FIGURE FOOTER H1 H2 H3 ' +
		'H4 H5 H6 HEADER HR LI MAIN NAV OL P PRE SECTION TABLE TBODY TD TFOOT TH THEAD TR UL'
	).split(' '),
);
const MARKS: Record<string, string> = {
	STRONG: 'bold',
	B: 'bold',
	EM: 'italic',
	I: 'italic',
	U: 'underline',
	S: 'strike',
	DEL: 'strike',
	STRIKE: 'strike',
};
/** Spacer and tracking images are a pixel or two. */
const MIN_IMAGE_PX = 3;

const EMPTY_PARAGRAPH: ProseNode = { type: 'paragraph' };

function attr(node: HtmlNode, name: string): string {
	return node.getAttribute?.(name) ?? '';
}

/** Preview text hidden from readers, and anything else the sender hid. */
function isHidden(node: HtmlNode): boolean {
	const style = attr(node, 'style').replace(/\s+/g, '').toLowerCase();
	return /(^|;)(display:none|visibility:hidden|mso-hide:all|max-height:0(px)?(;|$))/.test(style);
}

function isPreformatted(node: HtmlNode): boolean {
	return node.nodeName === 'PRE' || /white-space:\s*pre/i.test(attr(node, 'style'));
}

function hasBlock(node: HtmlNode): boolean {
	return Array.from(node.childNodes).some(
		(child) => BLOCK.has(child.nodeName) || child.nodeName === 'IMG' || hasBlock(child),
	);
}

function textOf(node: HtmlNode): string {
	if (node.nodeType === TEXT_NODE) return node.nodeValue ?? '';
	return Array.from(node.childNodes).map(textOf).join('');
}

/** The sender's own URL for an image our proxy serves; null for one that only
 *  exists inside the mail. */
function remoteImage(src: string): string | null {
	const proxied = src.match(/^\/api\/img\?(?:.*&)?u=([^&]+)/);
	const url = proxied ? decodeURIComponent(proxied[1]) : src;
	return /^https?:\/\//i.test(url) ? url : null;
}

class DocBuilder {
	#blocks: ProseNode[] = [];
	#line: Array<ProseNode & { marks?: Mark[] }> = [];

	text(raw: string, marks: Mark[], pre: boolean): void {
		if (pre) {
			raw.replace(/\r\n?/g, '\n')
				.split('\n')
				.forEach((line, i) => {
					if (i > 0) this.flush(true);
					if (line) this.#push(line, marks);
				});
			return;
		}
		let text = raw.replace(/[ \t\r\n\f]+/g, ' ');
		const last = this.#line.at(-1);
		if (!last || last.type === 'hard_break' || last.text?.endsWith(' ')) text = text.trimStart();
		if (text) this.#push(text, marks);
	}

	#push(text: string, marks: Mark[]): void {
		this.#line.push({ type: 'text', text, ...(marks.length ? { marks } : {}) });
	}

	lineBreak(): void {
		this.#line.push({ type: 'hard_break' });
	}

	block(node: ProseNode): void {
		this.flush();
		this.#blocks.push(node);
	}

	/** End the current line as a paragraph (or `heading`). With `keep_blank`, an
	 *  empty one stays: it was a blank line the sender typed. */
	flush(keep_blank = false, wrap: ProseNode = EMPTY_PARAGRAPH): void {
		const line = this.#line;
		this.#line = [];
		const typed_blank = line.some((n) => n.type === 'hard_break' || n.text?.includes('\u00a0'));
		while (line.at(-1)?.type === 'hard_break') line.pop();
		const has_text = line.some((n) => n.text?.trim());
		if (has_text) {
			this.#blocks.push({ ...wrap, content: line });
			return;
		}
		// One blank line is spacing; a run of them is leftover layout.
		const last = this.#blocks.at(-1);
		if ((keep_blank || typed_blank) && last && !isBlank(last)) this.#blocks.push(EMPTY_PARAGRAPH);
	}

	finish(): ProseNode[] {
		this.flush();
		while (this.#blocks.length && isBlank(this.#blocks[this.#blocks.length - 1])) this.#blocks.pop();
		return this.#blocks;
	}
}

function isBlank(node: ProseNode): boolean {
	return node.type === 'paragraph' && !node.content?.length;
}

function walk(node: HtmlNode, out: DocBuilder, marks: Mark[], pre: boolean): void {
	if (node.nodeType === TEXT_NODE) {
		out.text(node.nodeValue ?? '', marks, pre);
		return;
	}
	if (node.nodeType !== ELEMENT_NODE) return;
	const tag = node.nodeName.toUpperCase();
	if (SKIP.has(tag) || isHidden(node)) return;
	pre = pre || isPreformatted(node);
	const children = Array.from(node.childNodes);
	const walkChildren = (next: Mark[] = marks) => {
		for (const child of children) walk(child, out, next, pre);
	};

	if (tag === 'BR') return out.lineBreak();
	if (tag === 'HR') return out.block({ type: 'horizontal_rule' });
	if (tag === 'IMG') {
		const alt = attr(node, 'alt').trim();
		const sizes = [attr(node, 'width'), attr(node, 'height')].map((v) => parseInt(v, 10));
		if (sizes.some((px) => px < MIN_IMAGE_PX)) return;
		const src = remoteImage(attr(node, 'src'));
		if (src) out.block({ type: 'image', attrs: { src, alt } });
		// The editor's image can't be a link, so a linked one keeps it as text.
		if (alt && marks.some((m) => m.type === 'link')) {
			out.text(alt, marks, false);
			out.flush();
		}
		return;
	}
	if (/^H[1-6]$/.test(tag) && !hasBlock(node)) {
		out.flush();
		walkChildren();
		return out.flush(false, { type: 'heading', attrs: { level: Number(tag[1]) } });
	}
	if (tag === 'BLOCKQUOTE') {
		const content = blocksOf(children, marks, pre);
		if (content.length) out.block({ type: 'blockquote', content });
		return;
	}
	if (tag === 'UL' || tag === 'OL') {
		const items = children
			.filter((child) => child.nodeName.toUpperCase() === 'LI')
			.map((li) => blocksOf(Array.from(li.childNodes), marks, pre))
			.filter((content) => content.length > 0)
			.map((content) => ({
				type: 'list_item',
				// A list item opens with a paragraph.
				content: content[0].type === 'paragraph' ? content : [EMPTY_PARAGRAPH, ...content],
			}));
		if (items.length) {
			const start = parseInt(attr(node, 'start'), 10) || 1;
			out.block(
				tag === 'UL'
					? { type: 'bullet_list', content: items }
					: { type: 'ordered_list', attrs: { start }, content: items },
			);
		}
		return;
	}
	if (tag === 'TR') {
		// A row of plain cells is data ("Total | $20"): keep it on one line. Cells
		// holding blocks are layout, and read top to bottom.
		const cells = children.filter(
			(child) => /^T[DH]$/i.test(child.nodeName) && !isHidden(child) && textOf(child).trim(),
		);
		if (cells.length > 1 && !cells.some(hasBlock)) {
			out.flush();
			cells.forEach((cell, i) => {
				if (i > 0) out.text(' | ', [], true);
				for (const child of Array.from(cell.childNodes)) walk(child, out, marks, pre);
			});
			return out.flush();
		}
	}
	if (tag === 'A') {
		const href = attr(node, 'href');
		const is_link = /^(https?:|mailto:|tel:)/i.test(href);
		return walkChildren(is_link ? withMark(marks, { type: 'link', attrs: { href } }) : marks);
	}
	if (MARKS[tag]) return walkChildren(withMark(marks, { type: MARKS[tag] }));
	if (BLOCK.has(tag)) {
		out.flush();
		walkChildren();
		return out.flush();
	}
	walkChildren();
}

function withMark(marks: Mark[], mark: Mark): Mark[] {
	return [...marks.filter((m) => m.type !== mark.type), mark];
}

function blocksOf(nodes: HtmlNode[], marks: Mark[], pre: boolean): ProseNode[] {
	const out = new DocBuilder();
	for (const node of nodes) walk(node, out, marks, pre);
	return out.finish();
}

/** The blocks of an email body. `root` is its `<body>` (or any element). */
export function htmlToBlocks(root: HtmlNode): ProseNode[] {
	return blocksOf(Array.from(root.childNodes), [], false);
}
