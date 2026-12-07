<script lang="ts">
	/**
	 * Renders a message body inside a sandboxed iframe. The body HTML is
	 * served sanitized from /api/messages/:id/body with a strict CSP
	 * (`default-src 'none'`), and the sandbox omits `allow-scripts`, so scripts can
	 * never run even if sanitization missed something. We DO grant
	 * `allow-same-origin` — with `allow-scripts` absent that grants no script
	 * capability, but it lets the parent read `contentDocument` to auto-size the
	 * frame (without it the document is opaque-origin and the read throws,
	 * pinning every body at the 120px default).
	 */
	interface Props {
		messageId: string;
		/** The team mailbox holding the message; undefined for the personal one. */
		org?: string;
		excerpt: string;
		/** Whether the message has a stored HTML body (else render the excerpt). */
		hasHtml?: boolean;
		/**
		 * Reports whether the sender designed this body ('design') or it is plain /
		 * personal mail ('plain' | 'flip') that should sit straight on the pane
		 * without a card. Decided server-side (dark-mail.ts classifyBody).
		 */
		onTier?: (tier: 'design' | 'plain' | 'flip') => void;
		/** Called once the body has painted (frame sized, or the excerpt fallback). */
		onReady?: () => void;
	}
	const { messageId, org, excerpt, hasHtml = false, onTier, onReady }: Props = $props();

	let bare = $state(false);
	function readTier(doc: Document) {
		const tier = doc.querySelector('meta[name="dm-tier"]')?.getAttribute('content');
		if (tier !== 'design' && tier !== 'plain' && tier !== 'flip') return;
		bare = tier !== 'design';
		onTier?.(tier);
	}
	// The excerpt fallback is plain text by definition.
	$effect(() => {
		if (failed || !hasHtml) onTier?.('plain');
	});
	// Painted: the frame has its real height (it is invisible until then), or the
	// excerpt is showing instead. The reader uses this to swap threads only once
	// the new one is fully on screen.
	$effect(() => {
		if (sized || failed || !hasHtml) untrack(() => onReady?.());
	});

	import { untrack } from 'svelte';
	import { scheme as liveScheme } from '#lib/theme.ts';
	import { bodyUrl } from '#lib/mail/body-url.ts';
	import { warmBody } from '#lib/mail/warm-threads.ts';
	import { collapseQuotedText } from '#lib/mail/quote-collapse.ts';
	// Reactive: a theme flip (including the OS switching while on 'system')
	// reloads the frame with the body rendered for the new scheme.
	const scheme = $derived(liveScheme.current);

	const url = $derived(bodyUrl(messageId, scheme, org));
	/**
	 * Warmed bodies (list neighbours — see mail/warm-threads.ts) render straight
	 * from memory via srcdoc: no request and no navigation, so the body paints
	 * within a frame or two of the switch. The CSP the endpoint would have sent
	 * as a header goes in as a meta tag; the sandbox is the same either way.
	 */
	const BODY_CSP =
		"default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https: data:";
	const srcdoc = $derived.by(() => {
		const html = warmBody(url);
		return html ? `<meta http-equiv="Content-Security-Policy" content="${BODY_CSP}">${html}` : undefined;
	});
	/** The frame holds the real body (not the initial about:blank). */
	function isBodyDocument(doc: Document): boolean {
		if (srcdoc) return doc.URL === 'about:srcdoc';
		return !!doc.location?.pathname.includes('/api/messages/');
	}

	let iframe = $state<HTMLIFrameElement>();
	let frameHeight = $state(120);
	let failed = $state(false);
	/** The frame stays invisible until its height is measured — painting the
	 *  120px default first flashed an inner scrollbar for one frame, then grew. */
	let sized = $state(false);

	// Reveal on DOM-ready, not on `load`. An iframe's load event waits for every
	// remote IMAGE in the email, so gating visibility on it left image-heavy
	// newsletters showing the skeleton for seconds after the HTML had already
	// arrived. Instead: poll for the document (same-origin, so readable), reveal
	// the moment its body has content, and let a ResizeObserver keep the frame
	// height honest as images stream in below. `load` stays as the settler for
	// the empty/error cases the poll deliberately leaves alone.
	let observer: ResizeObserver | null = null;
	$effect(() => {
		const el = iframe;
		if (!el) return;
		let raf = 0;
		const poll = () => {
			if (!tryReveal(el)) raf = requestAnimationFrame(poll);
		};
		raf = requestAnimationFrame(poll);
		return () => {
			cancelAnimationFrame(raf);
			observer?.disconnect();
			observer = null;
		};
	});

	/**
	 * Keyboard events inside the frame never reach the app: once you click into an
	 * email (to select text, or after following a link and coming back) focus lives
	 * in the frame's document, and every shortcut went dead until you clicked
	 * outside it. Re-dispatch each keydown on the app's window so the global
	 * handler sees it, and cancel the original when the app handled it.
	 */
	const forwarded = new WeakSet<Document>();
	function forwardKeys(doc: Document) {
		if (forwarded.has(doc)) return;
		forwarded.add(doc);
		doc.addEventListener('keydown', (e) => {
			// Copying a selection is the one thing you do inside a body; let the
			// browser have it.
			if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'a')) return;
			const copy = new KeyboardEvent('keydown', {
				key: e.key,
				code: e.code,
				location: e.location,
				repeat: e.repeat,
				ctrlKey: e.ctrlKey,
				shiftKey: e.shiftKey,
				altKey: e.altKey,
				metaKey: e.metaKey,
				bubbles: true,
				cancelable: true,
			});
			// On the document so listeners on either document or window hear it.
			document.dispatchEvent(copy);
			if (copy.defaultPrevented) {
				e.preventDefault();
				// Hand focus back to the app so the next key goes straight there.
				iframe?.blur();
				window.focus();
			}
		});
	}

	function docOf(el: HTMLIFrameElement | undefined): Document | null {
		try {
			return el?.contentDocument ?? null;
		} catch {
			return null; // cross-origin (shouldn't happen) — onLoad's default height stands
		}
	}

	/** Reveal + start observing once the real document has content. Returns true
	 *  when settled (revealed or failed) so the poll stops. */
	function tryReveal(el: HTMLIFrameElement): boolean {
		const doc = docOf(el);
		// Still on the initial about:blank — the real navigation hasn't committed.
		if (!doc || !isBodyDocument(doc)) return false;
		// An error response (404/500) is JSON — the browser renders it as raw
		// text in the frame. Fall back to the excerpt rather than showing it.
		if (doc.contentType === 'application/json') {
			failed = true;
			sized = true;
			return true;
		}
		// No content yet: either still streaming (keep polling) or a genuinely
		// empty body — that case is settled by onLoad, which fires fast when
		// there are no subresources to wait for.
		if (!doc.body?.innerHTML?.trim()) return false;
		// Scrollbar-flash guard: images finishing after reveal grow the body, and
		// for the beat before the ResizeObserver's height lands the content is
		// taller than the frame — the frame's internal scrollbar would blink on.
		// Suppress the document's own scrollbar until `load` (onLoad restores it,
		// so a body taller than the height cap can still scroll internally).
		doc.documentElement.style.overflowY = 'hidden';
		readTier(doc);
		forwardKeys(doc);
		// Only once parsing is done: a quote that looks trailing mid-stream may
		// still have the sender's words arriving after it. onLoad catches the rest.
		if (doc.readyState !== 'loading') foldQuotes(doc);
		measure(doc);
		sized = true;
		// Images/fonts loading after reveal grow the body — track it so the frame
		// never clips content it already shows.
		observer = new ResizeObserver(() => measure(doc));
		observer.observe(doc.body);
		return true;
	}

	/** Content height, measured in a way that can't depend on the frame's own
	 *  height. Two traps, both seen in real mail:
	 *  - `body.scrollHeight` on a `height:100%` body is the viewport height.
	 *  - Bodies are served without a doctype (quirks mode), where a percentage
	 *    height on a wrapper `<table>` resolves against the VIEWPORT even when
	 *    html/body are `auto`. Foundation-for-Emails newsletters wrap everything
	 *    in `table.body { height:100% }` with tracking pixels after it, so the
	 *    bottom-most element sat at frame-height + 2px no matter how we
	 *    measured — every ResizeObserver tick grew the frame by ~27px until the
	 *    4000px cap.
	 *  Pinning `<html>` to 0px for the duration of the measurement makes those
	 *  percentages resolve to 0 (a table's height is only a minimum, so the real
	 *  content still lays out at its natural size), then restore. Style-toggle +
	 *  read + restore is synchronous, so nothing paints in between. */
	function contentHeight(doc: Document): number {
		const body = doc.body;
		const html = doc.documentElement;
		if (!body || !html) return 0;
		const prev = html.style.height;
		html.style.height = '0px';
		let max = 0;
		for (const el of body.querySelectorAll<HTMLElement>('*')) {
			const r = el.getBoundingClientRect();
			if (r.height <= 0 || r.bottom <= max) continue;
			// A closed <details> (the folded quote) keeps its content laid out
			// under content-visibility:hidden, boxes and all — skip what isn't shown.
			if (!el.checkVisibility()) continue;
			max = r.bottom;
		}
		// Text directly in <body> with no elements at all.
		if (max === 0) max = body.getBoundingClientRect().bottom;
		const h = Math.ceil(max + html.scrollTop);
		html.style.height = prev;
		return h;
	}

	/** Grow-only after the first measure: images streaming in push the content
	 *  down; nothing legitimately shrinks a finished email. */
	let measured = false;
	function measure(doc: Document) {
		const h = contentHeight(doc);
		if (h <= 0) return;
		const want = Math.min(h + 24, 4000);
		if (!measured) {
			measured = true;
			frameHeight = want;
		} else if (want > frameHeight) {
			frameHeight = want;
		}
	}

	/**
	 * Fold the quoted history behind its "•••" toggle, and re-measure from
	 * scratch whenever the fold changes the height (measure is otherwise
	 * grow-only, so closing the quote would leave a gap).
	 */
	const folded = new WeakSet<Document>();
	function foldQuotes(doc: Document) {
		if (folded.has(doc)) return;
		folded.add(doc);
		if (collapseQuotedText(doc)) measured = false;
		doc.addEventListener(
			'toggle',
			() => {
				measured = false;
				measure(doc);
			},
			true,
		);
	}

	function onLoad() {
		sized = true;
		const doc = docOf(iframe);
		if (!doc) return;
		// Empty response → show the excerpt instead of a blank sheet. Checked
		// FIRST: an empty document's body.scrollHeight is the iframe viewport
		// height (never 0), so gating this behind `scrollHeight === 0` made the
		// fallback unreachable and text-only mail rendered as a white void.
		if (!doc.body?.innerHTML?.trim()) {
			failed = true;
			return;
		}
		if (doc.contentType === 'application/json') {
			failed = true;
			return;
		}
		// Final measure with all subresources in; also covers the case where the
		// poll somehow never caught the document mid-stream.
		readTier(doc);
		forwardKeys(doc);
		foldQuotes(doc);
		measure(doc);
		// Everything is in and the frame is sized — hand the scrollbar back so a
		// body taller than the 4000px cap can scroll inside the frame.
		doc.documentElement.style.overflowY = '';
		if (!observer) {
			observer = new ResizeObserver(() => measure(doc));
			observer.observe(doc.body);
		}
	}
</script>

{#if failed || !hasHtml}
	<pre class="excerpt">{excerpt || '(no content)'}</pre>
{:else}
	<iframe
		bind:this={iframe}
		title="Message body"
		src={srcdoc ? undefined : url}
		{srcdoc}
		class:dark={scheme === 'dark'}
		class:bare
		class:sized
		sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
		referrerpolicy="no-referrer"
		style:height="{frameHeight}px"
		onload={onLoad}></iframe>
{/if}

<style>
	iframe {
		width: 100%;
		border: none;
		background: white;
		display: block;
		/* Hidden until the body DOM is measured; the un-sized 120px default
		   otherwise paints its internal scrollbar for a frame before growing.
		   Opacity (not visibility) so the load + measure still happen normally. */
		opacity: 0;
	}
	iframe.sized {
		opacity: 1;
	}
	/* Match the endpoint's dark palette so the frame never flashes white while
	   loading. Emails that paint their own background stay on their white sheet
	   (the endpoint only darkens unstyled mail — a brief white flash is correct
	   for those). */
	iframe.dark {
		background: #16181c;
	}
	/* Plain mail is transparent so the pane shows through. */
	iframe.bare {
		background: transparent;
	}
	.excerpt {
		padding: var(--space-4);
		white-space: pre-wrap;
		font-family: inherit;
		margin: 0;
		font-size: 0.9375rem;
		line-height: 1.65;
		overflow-wrap: break-word;
	}
</style>
