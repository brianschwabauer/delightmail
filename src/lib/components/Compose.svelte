<script lang="ts">
	import { tick, onMount, onDestroy, getContext, untrack } from "svelte";
	import { armUndoSend, takeUndoSend } from "#lib/mail/undo-send.ts";
	import { Editor as EditorClass, defaultBlocks } from "@delightstack/editor";
	// The package's generated Editor.svelte.d.ts has an internal name collision
	// (component `Editor` vs the core `Editor` type it imports), so the named
	// re-export resolves type-only under verbatimModuleSyntax. A namespace import
	// is unambiguously a value import; pull the component off it.
	import * as EditorComponents from "@delightstack/editor/components";
	// The same .d.ts collision types the value as the editor INSTANCE, not the
	// component, so cast it back to a Svelte component that takes `editor`.
	const EditorView =
		EditorComponents.Editor as unknown as import("svelte").Component<{
			editor: EditorClass;
		}>;
	import {
		Avatar,
		Button,
		Expand,
		Input,
		List,
		ListItem,
		Modal,
		toast,
	} from "@delightstack/components";
	import type { InputOption } from "@delightstack/components";
	import { ripple } from "@delightstack/utilities";
	import Icon from "./Icon.svelte";
	import ScheduleSendMenu from "./ScheduleSendMenu.svelte";
	import { fmtSendTime } from "#lib/mail/schedule-send.ts";
	import type { MailDatabaseClient } from "#lib/clients.ts";
	import type { Address, Identity } from "#lib/schema.ts";
	import { verifiedAvatarUrl } from "#lib/mail/avatar.svelte.ts";
	import { renderHTML } from "@delightstack/editor/render";
	import {
		mergeSignatureDoc,
		docToText,
		splitQuoteDoc,
		withQuoteDoc,
		textToDoc,
	} from "#lib/mail/compose.ts";
	import { resolveComposeIdentity } from "#lib/mail/identity.ts";
	import { DraftAutosaver } from "#lib/mail/draft-autosave.ts";
	import { fillTemplate, templateVars } from "#lib/mail/templates.ts";
	import type { Template } from "#lib/schema.ts";
	import { useMailboxes } from "#lib/mail/mailboxes.svelte.ts";
	import type { Mailbox } from "#lib/clients.ts";
	import { dismissDraft, noteSettling, rememberDraft } from "#lib/mail/draft-memory.svelte.ts";

	export interface ComposeInit {
		/** What started this compose — sets the title. Omitted = a new message. */
		kind?: "reply" | "reply_all" | "forward";
		to?: Address[];
		cc?: Address[];
		bcc?: Address[];
		subject?: string;
		bodyDoc?: unknown;
		identity_id?: string;
		/** Resume from this address when no `identity_id` is known (a saved draft
		 *  remembers the address it was written as, not the identity row). */
		identity_email?: string;
		in_reply_to?: string;
		references?: string[];
		thread_id?: string;
		/** Set when editing an existing draft so autosave updates it in place. */
		draft_id?: string;
		/** The mailbox (org) holding `draft_id`, when there's no thread to tell. */
		draft_org?: string;
		/** Already-uploaded files to carry over (an undone send reopening). */
		attachments?: Array<{ filename: string; size: number; mime_type: string; r2_key: string }>;
		/** Holds writing the server doesn't have yet (its last save failed), so it
		 *  is saved again even if nothing more is typed. */
		unsaved?: boolean;
	}

	interface Props {
		db: MailDatabaseClient;
		init: ComposeInit;
		/** The composer is done (sent, discarded, closed, popped out): unmount it.
		 *  Unmounting saves whatever wasn't saved yet. */
		onClose: () => void;
		/** `modal`: a dialog over the mail. `inline`: a card in the reading pane,
		 *  under the conversation it answers (or filling it, for a new message). */
		variant?: "modal" | "inline";
		/** Inline only: take the keyboard on mount. A draft that's just there
		 *  when you open the thread doesn't; pressing r does. */
		autofocus?: boolean;
		/** Inline only: this reader is the one on screen (presence goes out only then). */
		active?: boolean;
		/** Inline only: say so when closing leaves the message in Drafts. */
		announceSave?: boolean;
	}
	const {
		db,
		init: init_prop,
		onClose,
		variant = "modal",
		autofocus = true,
		active = true,
		announceSave = false,
	}: Props = $props();
	// A composer is one message: what it started from is read once. (Read
	// through the prop, a parent that has already dropped its init would make
	// the closing save throw while this component tears down.)
	// svelte-ignore state_referenced_locally
	const init = init_prop;
	// svelte-ignore state_referenced_locally
	const inline = variant === "inline";
	/** Unique per instance: a reader can hold two composers (its shown and staged
	 *  slots) next to the modal, and the field ids must not collide. */
	const uid = $props.id();

	// The Modal is open for the lifetime of this component (it only mounts while a
	// draft is being composed). Closing it — Escape, backdrop, or the ✕ — resolves
	// through `onClose`, which unmounts us. Escape is owned by the Modal alone, so
	// it can no longer leak past compose to close the mail you were reading.
	let open = $state(true);

	const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

	interface Attachment {
		id: string;
		filename: string;
		size: number;
		mime_type: string;
		r2_key: string;
		uploading: boolean;
		/** The picked file itself, to upload again if From moves to another mailbox. */
		file?: File;
	}

	// Every address the user can send as: their own and each team's. A message
	// goes out through the mailbox that owns the address it's sent from.
	const mailboxes = useMailboxes();
	const identityLists = mailboxes.all.map((mb) => ({
		mb,
		list: mb.db.list("identity", { limit: 50 }),
	}));
	const identities = {
		get items(): Identity[] {
			return identityLists.flatMap((l) => l.list.items as Identity[]);
		},
	};
	const identityMailbox = $derived(
		new Map(
			identityLists.flatMap((l) => l.list.items.map((i) => [String(i.id), l.mb] as const)),
		),
	);
	// That list is the client index: id + email only. Name and signature live on
	// the full rows, so load those once — the signature preview, the picker's
	// names, and send() (which waits on this) read from here.
	let identity_rows = $state<Identity[]>([]);
	const identity_rows_ready = loadIdentityRows();
	async function loadIdentityRows(): Promise<void> {
		const loaded = await Promise.all(
			mailboxes.all.map(async (mb) => {
				try {
					const res = (await mb.db
						.list("identity", { limit: 50, sparse: false } as never)
						.load()) as unknown as { hits?: Array<{ document?: Identity }> };
					return (res.hits ?? [])
						.map((h) => h.document)
						.filter((i): i is Identity => i != null);
				} catch {
					/* offline — no signature preview; send still goes out */
					return [];
				}
			}),
		);
		identity_rows = loaded.flat();
	}
	function identityRow(id: string | number | undefined): Identity | undefined {
		return identity_rows.find((i) => String(i.id) === String(id));
	}
	const TITLES = {
		reply: "Reply",
		reply_all: "Reply all",
		forward: "Forward",
	} as const;
	const title = $derived(
		init.kind ? TITLES[init.kind] : init.draft_id ? "Draft" : "New message",
	);

	// A new message starts from the identity you last sent from on this device
	// (a per-device convenience, like theme/density), else the default.
	const LAST_IDENTITY_KEY = "dm-last-identity";
	function lastUsedIdentity(): string | undefined {
		try {
			return localStorage.getItem(LAST_IDENTITY_KEY) ?? undefined;
		} catch {
			return undefined;
		}
	}
	function rememberIdentity(id: string): void {
		try {
			localStorage.setItem(LAST_IDENTITY_KEY, id);
		} catch {
			/* storage blocked — the default still applies next time */
		}
	}
	let identityId = $state(
		init.identity_id ?? (init.identity_email ? undefined : lastUsedIdentity()) ?? "",
	);
	// is_default is only on the full rows: once they land, settle on the default
	// unless a valid identity was handed in, remembered, or picked meanwhile.
	void identity_rows_ready.then(() => {
		if (!identityId && init.identity_email) {
			const email = init.identity_email.toLowerCase();
			const match = identity_rows.find((i) => i.email?.toLowerCase() === email);
			if (match) identityId = String(match.id);
		}
		const pick = resolveComposeIdentity(
			identity_rows.map((i) => ({
				id: String(i.id),
				email: i.email,
				account_id: String(i.account_id),
				is_default: i.is_default,
			})),
			identityId,
		);
		if (pick) identityId = pick.id;
	});
	let showCc = $state((init.cc?.length ?? 0) > 0);
	// Inline, a reply arrives addressed: its header folds into one "To …" line
	// you can open. Everything else (a forward, a new message) starts open.
	let fieldsOpen = $state(!inline || !init.kind || !(init.to?.length ?? 0));
	/** An inline reply's subject is the thread's; only a new message asks for one. */
	const showSubject = !inline || !init.kind;
	let showBcc = $state((init.bcc?.length ?? 0) > 0);
	// Recipients are held as the delightstack <Input multiple> value: a string[]
	// of chips. Each chip is the email address (a picked contact stores its email;
	// a typed "Name <email>" is kept verbatim) — both round-trip back to an
	// Address via parseAddress. Display names for picked/known contacts live in
	// `nameByEmail` so the sent message still carries them (chips show the email).
	let to = $state<string[]>(initChips(init.to));
	let cc = $state<string[]>(initChips(init.cc));
	let bcc = $state<string[]>(initChips(init.bcc));
	let subject = $state(init.subject ?? "");
	let sending = $state(false);
	/** The schedule-send menu is open (Ctrl+Shift+Enter, or the clock by Send). */
	let scheduling = $state(false);
	/** The clock button, when that's what opened it: the menu hangs off it. */
	let scheduleAnchor = $state<HTMLElement | undefined>();
	let attachments = $state<Attachment[]>(
		(init.attachments ?? []).map((a) => ({ ...a, id: crypto.randomUUID(), uploading: false })),
	);
	// Reopens compose after an undone send. Read at init: the context belongs to
	// the mail layout, which outlives this component.
	const composer = getContext<
		{ open: (init: ComposeInit, opts?: { modal?: boolean }) => void } | undefined
	>("mail:compose");
	let fileInput = $state<HTMLInputElement>();
	let overlayEl = $state<HTMLElement>();

	// email → display name, so a chip (which shows only the email) can still be
	// reconstituted into a named Address at send time. Primed from any incoming
	// draft and topped up as autocomplete options stream in. Plain map (a lookup
	// cache, not reactive UI state).
	const nameByEmail = new Map<string, string>();
	for (const a of [
		...(init.to ?? []),
		...(init.cc ?? []),
		...(init.bcc ?? []),
	]) {
		if (a.email && a.name) nameByEmail.set(a.email.toLowerCase(), a.name);
	}

	// A reply's quoted history stays folded out of the editor behind "•••" and
	// rides along on every draft save and on send. A forward shows what it forwards.
	const split =
		init.bodyDoc && init.kind !== "forward"
			? splitQuoteDoc(init.bodyDoc)
			: { body: init.bodyDoc, quote: null };
	const quote = split.quote;
	const quoteHtml = quote ? renderHTML({ type: "doc", content: [quote] } as never) : "";
	let quoteOpen = $state(false);

	const editor = new EditorClass({
		placeholder: "Write your message…",
		blocks: defaultBlocks(),
		content: (split.body as never) ?? undefined,
	});

	const fromIdentity = $derived(
		(identities.items as Identity[]).find((i) => String(i.id) === identityId) ??
			(identities.items[0] as Identity | undefined),
	);
	/** The mailbox the message is written in: the one owning the From address. */
	const fromMailbox = $derived<Mailbox>(
		identityMailbox.get(String(fromIdentity?.id)) ?? mailboxes.personal,
	);
	// --- collisions: new mail while you write; two teammates answering at once ---
	// A reply stops a send that hasn't seen mail that arrived while you wrote. In a
	// team conversation it also tells teammates you're writing and shows who else is.
	// svelte-ignore state_referenced_locally
	const replyMailbox = init.thread_id ? mailboxes.forThread(init.thread_id) : undefined;
	// svelte-ignore state_referenced_locally
	const replyThread = replyMailbox?.kind === "team" ? init.thread_id : undefined;
	const alsoReplying = $derived(
		mailboxes.presenceOn(replyMailbox, replyThread).filter((p) => p.state === "replying"),
	);
	// svelte-ignore state_referenced_locally
	const answering = init.kind && init.thread_id ? init.thread_id : undefined;
	const threadNow = answering
		? replyMailbox!.db.list("thread", { where: { id: { in: [answering] } }, limit: 1 })
		: undefined;
	/** The conversation's latest message when compose opened (set on first answer). */
	let seenUntil = $state<number | null>(null);
	$effect(() => {
		const t = threadNow?.items?.[0];
		if (t && seenUntil === null) seenUntil = t.last_message_at ?? 0;
	});
	const newSinceOpen = $derived(
		seenUntil !== null && (threadNow?.items?.[0]?.last_message_at ?? 0) > seenUntil,
	);
	/** Set by the first Send after new mail arrived: the second one sends. */
	let sendAnyway = $state(false);
	$effect(() => {
		if (!replyThread || !active) return;
		mailboxes.setReplying(replyMailbox, replyThread);
		return () => mailboxes.setReplying(replyMailbox, null);
	});
	onDestroy(() => threadNow?.destroy());

	/** Where the autosaved draft lives. Switching From to another mailbox's
	 *  address moves the draft there. */
	// svelte-ignore state_referenced_locally
	let draftMailbox: Mailbox | null = init.draft_id
		? (mailboxes.byOrg(init.draft_org) ?? mailboxes.forThread(init.thread_id))
		: null;

	// The uncommitted text sitting in each recipient field. It lives inside the
	// <Input>, which doesn't expose it — but its `input` events bubble, so we
	// mirror them here (see onFieldInput). That lets Send light up for an address
	// that's fully typed but not yet a chip.
	const drafts = $state({ to: "", cc: "", bcc: "" });
	const typedTo = $derived.by(() => {
		const a = parseAddress(drafts.to);
		return a?.email && isSendableEmail(a.email) ? a : null;
	});

	// The Send button is enabled only when the message can actually go out: a
	// recipient (chipped, or typed and complete — send() commits it), a sending
	// identity, and no attachment mid-upload.
	const canSend = $derived(
		!sending &&
			!!fromIdentity &&
			(to.length > 0 || !!typedTo) &&
			!attachments.some((a) => a.uploading),
	);

	// --- draft autosave. Saves are driven by CHANGES (a short idle debounce after
	// the last edit), and forced on every way out of the composer — Escape / ✕,
	// the tab hiding or unloading — so a long message can't be lost between
	// timer ticks. The saver serializes saves, so fast typing during an in-flight
	// create can't spawn a second create (duplicate/orphan drafts). ---
	let sent = $state(false);
	const SAVE_IDLE_MS = 1200;
	const SAVE_MAX_WAIT_MS = 5000;

	// Once the composer is closing the editor is about to be destroyed, so the
	// final save reads from this snapshot instead of the live doc.
	let frozen_doc: unknown = null;
	function currentDoc(): unknown {
		return frozen_doc ?? editor.doc;
	}
	function currentSig(): string {
		return JSON.stringify({
			s: subject,
			t: to,
			c: showCc ? cc : [],
			b: showBcc ? bcc : [],
			a: attachments.map((a) => a.r2_key).filter(Boolean),
			d: currentDoc(),
		});
	}
	function hasContent(): boolean {
		return !!(
			subject.trim() ||
			to.length ||
			(showCc && cc.length) ||
			(showBcc && bcc.length) ||
			attachments.some((a) => a.r2_key) ||
			docToText(currentDoc()).trim()
		);
	}
	/** A tab that is closing only carries requests smaller than this. */
	const MAX_KEEPALIVE_BYTES = 60 * 1024;

	const saver = new DraftAutosaver(
		{
			signature: currentSig,
			hasContent,
			save: async (id, final) => {
				if (!fromIdentity) throw new Error("no identity to save under");
				const mb = fromMailbox;
				if (id && draftMailbox && draftMailbox !== mb) {
					// From moved to another mailbox: the draft follows it.
					void draftMailbox.fetch(`/api/drafts/${encodeURIComponent(id)}`, { method: "DELETE" });
					id = undefined;
				}
				const body = JSON.stringify({
					draft_id: id,
					identity_id: fromIdentity.id,
					to: toAddresses(to),
					cc: showCc ? toAddresses(cc) : [],
					bcc: showBcc ? toAddresses(bcc) : [],
					subject,
					doc: withQuoteDoc(currentDoc(), quote),
					attachments: attachments
						.filter((a) => a.r2_key.startsWith(`${mb.org_id}/`))
						.map(({ filename, size, mime_type, r2_key }) => ({
							filename,
							size,
							mime_type,
							r2_key,
						})),
					// A reply's draft is saved into the conversation it answers
					// (only within that conversation's mailbox).
					...(answering && mb === replyMailbox
						? {
								thread_id: answering,
								in_reply_to: init.in_reply_to,
								references: init.references,
							}
						: {}),
				});
				const res = await mb.fetch("/api/drafts", {
					method: "POST",
					headers: { "content-type": "application/json" },
					// keepalive lets the last save outlive a closing tab. The browser
					// refuses it for a large body, which then goes as a normal request.
					keepalive: final && new Blob([body]).size < MAX_KEEPALIVE_BYTES,
					body,
				});
				if (!res.ok) throw new Error("draft save failed");
				draftMailbox = mb;
				return ((await res.json()) as { draft_id: string }).draft_id;
			},
			remove: async (id) => {
				await (draftMailbox ?? fromMailbox).fetch(`/api/drafts/${encodeURIComponent(id)}`, {
					method: "DELETE",
				});
			},
		},
		init.draft_id,
	);

	/** The field element for one of this composer's rows. */
	function fieldEl(name: Field | "subject"): HTMLInputElement | null {
		return overlayEl?.querySelector<HTMLInputElement>(`#${CSS.escape(`${uid}-${name}`)}`) ?? null;
	}

	/** Put the cursor where writing starts: the first empty field — To, then
	 *  Subject — else the body (the top of a fresh reply, so you type above the
	 *  quote; the end of a draft you're coming back to). */
	export function focusStart(): void {
		if (!to.length) {
			fieldsOpen = true;
			void tick().then(() => fieldEl("to")?.focus());
		} else if (showSubject && !subject.trim()) fieldEl("subject")?.focus();
		else editor.focus(init.draft_id ? "end" : "start");
		if (inline) overlayEl?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}

	onMount(() => {
		if (!inline) {
			// delightstack's Modal leaves its icon-only ✕ unnamed and its title without
			// the id the dialog's aria-labelledby points at — patch both until it does.
			const modal = overlayEl?.closest(".modal");
			modal?.querySelector("header .close button")?.setAttribute("aria-label", "Close");
			const labelled_by = modal?.getAttribute("aria-labelledby");
			if (labelled_by) modal?.querySelector("header h2")?.setAttribute("id", labelled_by);
		}
		// What a composer opens with isn't a change: a draft is on the server as it
		// stands, and a reply you leave without typing shouldn't become one. Once
		// the editor has settled its doc, that state counts as saved.
		if (!init.unsaved) {
			void tick().then(() => {
				last_seen_sig = currentSig();
				saver.markSaved(last_seen_sig);
			});
		}
		// Focus inside the overlay also lets Esc reach its own handler (fixing "n
		// then Esc doesn't close it"). Inline, only when asked: a draft that's simply
		// there when you open its thread must not steal the keyboard.
		if (!inline || autofocus) void tick().then(focusStart);
		// The tab going away is a way out of the composer too — flush the draft
		// (the request is keepalive, so it survives the unload).
		const onHidden = () => {
			if (document.visibilityState === "hidden") void saver.flush();
		};
		window.addEventListener("pagehide", flushDraft);
		document.addEventListener("visibilitychange", onHidden);
		return () => {
			window.removeEventListener("pagehide", flushDraft);
			document.removeEventListener("visibilitychange", onHidden);
			clearTimeout(idle_timer);
			clearTimeout(max_wait_timer);
			// Every way out that isn't a send, a discard or a pop-out — Escape, ✕,
			// leaving the thread — keeps what was written. Snapshot the doc (the
			// editor goes next), save it, and let the reader know it's coming.
			if (!sent && !sending && !handedOff) {
				frozen_doc = $state.snapshot(editor.doc);
				const had_content = hasContent();
				const saving = saver.flush().then(() => {
					const id = saver.draftId;
					if (id) rememberDraft(id, snapshotInit());
					if (announceSave && had_content && id) toast("Saved to Drafts.");
				});
				if (answering) noteSettling(answering, saving);
			}
			editor.destroy();
		};
	});

	// Change-driven autosave: each edit restarts a short idle timer; a longer
	// max-wait timer guarantees a save lands during continuous typing. Reading
	// `currentSig()` inside the effect subscribes it to every input the draft
	// depends on (editor.doc is reactive).
	let idle_timer: ReturnType<typeof setTimeout> | undefined;
	let max_wait_timer: ReturnType<typeof setTimeout> | undefined;
	let last_seen_sig = currentSig();
	function saveSoon(): void {
		clearTimeout(idle_timer);
		clearTimeout(max_wait_timer);
		idle_timer = undefined;
		max_wait_timer = undefined;
		if (sent || sending || handedOff || !fromIdentity) return;
		void saver.tick();
	}
	$effect(() => {
		const sig = currentSig();
		if (sig === last_seen_sig) return;
		last_seen_sig = sig;
		clearTimeout(idle_timer);
		idle_timer = setTimeout(saveSoon, SAVE_IDLE_MS);
		if (!max_wait_timer)
			max_wait_timer = setTimeout(saveSoon, SAVE_MAX_WAIT_MS);
	});
	// A save that failed (offline, server hiccup) keeps its signature unsaved —
	// retry on a slow cadence so it isn't stuck until the next keystroke.
	$effect(() => {
		const retry = setInterval(() => {
			if (sent || sending || handedOff || !fromIdentity) return;
			void saver.tick();
		}, 15000);
		return () => clearInterval(retry);
	});

	function flushDraft(): void {
		if (sent || sending || handedOff) return;
		void saver.flush();
	}
	/** Every way out of the modal (Escape, backdrop, ✕) lands here. Unmounting
	 *  saves the draft. */
	function close(): void {
		clearTimeout(idle_timer);
		clearTimeout(max_wait_timer);
		onClose();
	}

	/** Set when the draft leaves this composer some other way than a send: it
	 *  was discarded, or handed to the modal. No more saves from here. */
	let handedOff = false;

	/** Everything needed to pick this message up again somewhere else. */
	function snapshotInit(): ComposeInit {
		return {
			kind: init.kind,
			to: toAddresses(to),
			cc: toAddresses(cc),
			bcc: toAddresses(bcc),
			subject,
			bodyDoc: withQuoteDoc($state.snapshot(currentDoc()), quote),
			identity_id: fromIdentity ? String(fromIdentity.id) : init.identity_id,
			in_reply_to: init.in_reply_to,
			references: init.references,
			thread_id: init.thread_id,
			draft_id: saver.draftId,
			draft_org: (draftMailbox ?? fromMailbox).org_id,
			attachments: attachments
				.filter((a) => a.r2_key)
				.map(({ filename, size, mime_type, r2_key }) => ({ filename, size, mime_type, r2_key })),
			unsaved: !saver.isSaved(currentSig()),
		};
	}

	/** Throw the message away: delete its draft and close. */
	export function discard(): void {
		handedOff = true;
		clearTimeout(idle_timer);
		clearTimeout(max_wait_timer);
		const known = saver.draftId;
		if (known) dismissDraft(known);
		void saver.discardAfterSend().then(() => {
			const id = saver.draftId;
			if (id) dismissDraft(id);
		});
		onClose();
	}

	/** Move the message into the full compose dialog, for when it gets long. The
	 *  draft is saved first, so the dialog edits the same row. */
	async function popOut(): Promise<void> {
		if (!composer) return;
		if (attachments.some((a) => a.uploading)) {
			toast("Wait for attachments to finish uploading.");
			return;
		}
		clearTimeout(idle_timer);
		clearTimeout(max_wait_timer);
		await saver.flush();
		handedOff = true;
		const snapshot = snapshotInit();
		onClose();
		composer.open(snapshot, { modal: true });
	}

	// Signature preview: shown below the body, swapped when the identity
	// changes, and merged into the doc at send time without touching what's written.
	const signatureDoc = $derived.by(() => {
		// On a shared team address, your own signature wins over the team's.
		const raw =
			mailboxes.myIdentity(fromMailbox, fromIdentity ? String(fromIdentity.id) : undefined)
				?.signature_doc ?? identityRow(fromIdentity?.id)?.signature_doc;
		if (!raw) return null;
		try {
			return JSON.parse(raw) as { type: string; content?: unknown[] };
		} catch {
			return null;
		}
	});
	const signaturePreview = $derived(
		signatureDoc ? docToText(signatureDoc) : "",
	);

	function parseAddress(raw: string): Address | null {
		const trimmed = raw.trim().replace(/[,;]+$/, "");
		if (!trimmed) return null;
		const m = trimmed.match(/^(.*)<(.+@.+)>$/);
		if (m) return { name: m[1].trim() || undefined, email: m[2].trim() };
		if (/^[^@\s]+@[^@\s]+$/.test(trimmed)) return { email: trimmed };
		return null;
	}
	// Deliberately stricter than parseAddress (which also accepts intranet-style
	// `user@host`): this gates the two places we commit an address the user never
	// explicitly picked — Enter and blur — so half-typed text can't become a chip.
	function isSendableEmail(email: string): boolean {
		return /^[^\s@<>,;]+@[^\s@<>,;.]+(\.[^\s@<>,;.]+)+$/.test(email);
	}
	// Address[] (from init/draft) → chip strings for <Input multiple>. We store the
	// bare email as the chip and stash the name in `nameByEmail` for send time.
	function initChips(list?: Address[]): string[] {
		return (list ?? []).map((a) => a.email).filter((e): e is string => !!e);
	}
	// Chip strings → deduped, named Address[] for the draft/send payloads.
	function toAddresses(chips: string[]): Address[] {
		const out: Address[] = [];
		const seen = new Set<string>();
		for (const chip of chips) {
			const a = parseAddress(chip);
			if (!a?.email) continue;
			const key = a.email.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ email: a.email, name: a.name ?? nameByEmail.get(key) });
		}
		return out;
	}

	// <Input onfilter> — one-shot contact search feeding the autocomplete panel.
	// Ranks known correspondents first (send_count), drops anyone already added
	// across To/Cc/Bcc, and records each name so the chip's email can be re-named
	// at send. label === the email so the picked chip is the address itself.
	//
	// An empty query (the field just focused, or the panel refreshing after a
	// pick) suggests five people instead of "No results": a blend of who you
	// write to MOST (top send_count) and who you wrote to LATEST
	// (last_interacted_at) — see suggestRecipients — so the usual names are
	// Enter/Enter/Enter away.
	//
	// When the query is itself a complete address, it leads the list: the <Input>
	// parks its highlight on the first row, so writing to someone who isn't a
	// contact yet is the same Enter-to-commit flow as writing to someone who is.
	type ContactHit = { email?: string; name?: string; send_count?: number };
	const SUGGESTIONS = 5;
	/** A search (`term`) answers with scored `hits`; a plain ordered list with
	 *  `items`. Read whichever came back. */
	function contactDocs(res: { hits?: Array<{ document?: unknown }>; items?: unknown[] }): ContactHit[] {
		if (res.hits) return res.hits.map((h) => h.document as ContactHit);
		return (res.items ?? []) as ContactHit[];
	}

	/** Two lists, blended by rank: the all-time top recipients and the most
	 *  recent ones each contribute their position (1..5; absent = 6), lowest
	 *  sum wins, and a tie goes to the more recent. Someone you mail weekly and
	 *  mailed yesterday tops both lists; a one-off from this morning and an old
	 *  regular still both make the cut. Only contacts you've actually written to
	 *  count — a sender you've never replied to isn't a recipient suggestion. */
	async function suggestRecipients(usable: (c: ContactHit) => boolean): Promise<ContactHit[]> {
		const list = (field: "send_count" | "last_interacted_at") =>
			db
				.list("contact", { limit: SUGGESTIONS * 3, order: [{ field, direction: "DESC" }] })
				.load()
				.then((res) =>
					contactDocs(res)
						.filter((c) => usable(c) && (c.send_count ?? 0) > 0)
						.slice(0, SUGGESTIONS),
				)
				.catch((err): ContactHit[] => {
					console.warn("[compose] recipient suggestions failed:", err);
					return [];
				});
		const [top, recent] = await Promise.all([list("send_count"), list("last_interacted_at")]);
		const score = new Map<string, { c: ContactHit; sum: number; recent: number }>();
		const absent = SUGGESTIONS + 1;
		for (const c of [...top, ...recent]) {
			const key = c.email!.toLowerCase();
			if (score.has(key)) continue;
			const t = top.findIndex((x) => x.email!.toLowerCase() === key);
			const r = recent.findIndex((x) => x.email!.toLowerCase() === key);
			const tr = t < 0 ? absent : t + 1;
			const rr = r < 0 ? absent : r + 1;
			score.set(key, { c, sum: tr + rr, recent: rr });
		}
		const blended = [...score.values()]
			.sort((a, b) => a.sum - b.sum || a.recent - b.recent)
			.slice(0, SUGGESTIONS)
			.map((s) => s.c);
		if (blended.length) return blended;
		// Nothing sent yet (a fresh account): fall back to whoever you've heard
		// from most recently rather than an empty panel.
		return db
			.list("contact", {
				limit: SUGGESTIONS * 2,
				order: [{ field: "last_interacted_at", direction: "DESC" }],
			})
			.load()
			.then((res) =>
				contactDocs(res)
					.filter(usable)
					.slice(0, SUGGESTIONS),
			)
			.catch((err): ContactHit[] => {
					console.warn("[compose] recipient suggestions failed:", err);
					return [];
				});
	}
	async function contactOptions(query: string): Promise<InputOption[]> {
		const term = query.trim();
		const chosen = new Set(
			[...to, ...cc, ...bcc].map((c) =>
				(parseAddress(c)?.email ?? c).toLowerCase(),
			),
		);
		const typed = parseAddress(term);
		const typedEmail =
			typed?.email &&
			isSendableEmail(typed.email) &&
			!chosen.has(typed.email.toLowerCase())
				? typed.email
				: null;
		if (typedEmail && typed?.name)
			nameByEmail.set(typedEmail.toLowerCase(), typed.name);

		const usable = (c: ContactHit) =>
			!!c.email && !chosen.has(c.email.toLowerCase());
		const toOption = (c: ContactHit): InputOption => {
			const email = c.email!.toLowerCase();
			if (c.name) nameByEmail.set(email, c.name);
			return { value: email, label: email, description: c.name };
		};

		if (!term) return (await suggestRecipients(usable)).map(toOption);

		const res = await db.list("contact", { term, limit: 8 }).load();
		const contacts = contactDocs(res)
			.filter(usable)
			.sort((a, b) => (b.send_count ?? 0) - (a.send_count ?? 0))
			.map(toOption);

		if (!typedEmail) return contacts.slice(0, 6);
		// The typed address may also be a known contact — show it once, at the top,
		// keeping the contact's name (the panel keys rows by `value`, so a duplicate
		// would collide).
		const key = typedEmail.toLowerCase();
		const known = contacts.find((c) => c.value === key);
		return [
			{
				value: key,
				label: typedEmail,
				description: known?.description ?? nameByEmail.get(key),
			},
			...contacts.filter((c) => c.value !== key).slice(0, 5),
		];
	}

	// --- committing a typed (unpicked) address ---
	// The <Input> only turns text into a chip when you pick a suggestion (or type a
	// comma); Enter always takes the highlighted suggestion, and its filter is
	// debounced, so the panel can be a keystroke behind what you actually typed.
	// Left alone, a complete address you typed and never "picked" is silently
	// dropped at send. So compose commits it itself, on Enter and on blur.
	type Field = "to" | "cc" | "bcc";
	function chipsOf(field: Field): string[] {
		return field === "to" ? to : field === "cc" ? cc : bcc;
	}
	function setChips(field: Field, next: string[]): void {
		if (field === "to") to = next;
		else if (field === "cc") cc = next;
		else bcc = next;
	}
	/** The recipient field an event came from, or null if it came from anywhere else. */
	function recipientField(target: EventTarget | null): Field | null {
		const id = (target as HTMLElement | null)?.id;
		for (const f of ["to", "cc", "bcc"] as const) if (id === `${uid}-${f}`) return f;
		return null;
	}
	/** The <Input> only asks `onfilter` for options on an `input` event, so an
	 *  empty field shows nothing. Merely arriving in it (the composer opening, Tab)
	 *  leaves it that way: a list popping open over Subject and the body before
	 *  you've asked for anything is in the way. Clicking into the empty field, or
	 *  ↓ in it, asks: a synthetic input runs the empty query, which answers with
	 *  the usual recipients. */
	function suggestIfEmpty(target: EventTarget | null): void {
		if (!recipientField(target)) return;
		const el = target as HTMLInputElement;
		if (el.value === "") el.dispatchEvent(new Event("input", { bubbles: true }));
	}
	/** Mirror each recipient field's draft text into `drafts` (the events bubble
	 *  up to `.compose`; the subject input isn't a recipient field, so it's ignored). */
	function onFieldInput(e: Event): void {
		const field = recipientField(e.target);
		if (field) drafts[field] = (e.target as HTMLInputElement).value;
	}
	/** Re-read a field's draft text from the DOM. Picking a suggestion clears the
	 *  <Input>'s text without firing `input`, so typing alone doesn't keep `drafts`
	 *  honest — chip changes have to resync it, after Svelte has flushed the clear. */
	function syncDraft(field: Field): void {
		void tick().then(() => {
			drafts[field] = fieldEl(field)?.value ?? "";
		});
	}
	/** Commit the field's uncommitted text as a chip if it's a real address.
	 *  Returns whether it did — Enter uses that to decide who owns the keystroke. */
	function commitTypedAddress(field: Field): boolean {
		const el = fieldEl(field);
		const addr = parseAddress(el?.value ?? "");
		if (!addr?.email || !isSendableEmail(addr.email)) return false;
		const key = addr.email.toLowerCase();
		if (addr.name) nameByEmail.set(key, addr.name);
		const chips = chipsOf(field);
		if (
			!chips.some((c) => (parseAddress(c)?.email ?? c).toLowerCase() === key)
		) {
			setChips(field, [...chips, addr.email]);
		}
		// The draft text lives in the <Input>'s own state, which we can't reach — so
		// clear it the way the user would, by emptying the field and letting the
		// component's `oninput` handler see it (this also refreshes its panel).
		if (el) {
			el.value = "";
			el.dispatchEvent(new Event("input", { bubbles: true }));
		}
		return true;
	}

	function cycleIdentity(): void {
		const list = identities.items as Identity[];
		if (list.length < 2) return;
		const idx = list.findIndex((i) => String(i.id) === identityId);
		identityId = String(list[(idx + 1) % list.length].id);
	}

	// --- templates (saved replies) ---
	// Your own, plus the team's when writing from a team address. Most-used first.
	const templateLists = mailboxes.all.map((mb) => ({
		mb,
		list: mb.db.list("template", {
			order: [{ field: "use_count", direction: "DESC" }],
			limit: 100,
		}),
	}));
	onDestroy(() => {
		for (const { list } of templateLists) list.destroy();
	});
	const templates = $derived(
		templateLists
			.filter(({ mb }) => mb === mailboxes.personal || mb === fromMailbox)
			.flatMap(({ mb, list }) => (list.items as Template[]).map((t) => ({ t, mb }))),
	);

	/** Who "I" am in a template: your name on this address, else the address's. */
	function myName(): string {
		const id = fromIdentity ? String(fromIdentity.id) : undefined;
		if (fromMailbox.kind === "team") {
			return (
				mailboxes.myIdentity(fromMailbox, id)?.name ??
				mailboxes.members(fromMailbox).find((m) => m.id === mailboxes.me)?.name ??
				""
			);
		}
		return identityRow(id)?.name ?? "";
	}

	function insertTemplate(t: Template, mb: Mailbox): void {
		let doc: unknown;
		try {
			doc = JSON.parse(t.body_doc);
		} catch {
			toast("That template couldn’t be read.");
			return;
		}
		const first = toAddresses(to)[0];
		const filled = fillTemplate(doc, templateVars(first, { name: myName() }));
		// An empty reply takes the template whole; otherwise it goes in at the cursor.
		const empty = !docToText($state.snapshot(editor.doc)).trim();
		editor.exec((state, dispatch) => {
			const node = state.schema.nodeFromJSON(filled);
			const { from, to: end } = empty
				? { from: 0, to: state.doc.content.size }
				: state.selection;
			dispatch?.(state.tr.replaceWith(from, end, node.content).scrollIntoView());
			return true;
		});
		editor.focus();
		// The server counts it (most-used templates float to the top).
		void mb.db.update("template", String(t.id), { use_count: 0 } as never).catch(() => {});
	}

	// --- AI draft: Claude writes the reply; anything typed first is its brief ---
	let drafting = $state(false);
	// svelte-ignore state_referenced_locally
	const canDraft = !!init.thread_id && init.kind !== "forward";
	async function draftWithAI(): Promise<void> {
		if (!init.thread_id || drafting) return;
		drafting = true;
		const notes = docToText($state.snapshot(editor.doc)).trim();
		try {
			const mb = mailboxes.forThread(init.thread_id);
			const res = await mb.fetch("/api/threads/draft-reply", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ thread_id: init.thread_id, notes }),
			});
			const body = (await res.json().catch(() => ({}))) as { text?: string; message?: string };
			if (!res.ok || !body.text) throw new Error(body.message || "Couldn’t draft a reply.");
			const doc = textToDoc(body.text);
			// One transaction: Ctrl+Z brings back what you had typed.
			editor.exec((state, dispatch) => {
				const node = state.schema.nodeFromJSON(doc);
				dispatch?.(state.tr.replaceWith(0, state.doc.content.size, node.content));
				return true;
			});
			editor.focus("end");
		} catch (err) {
			toast((err as Error).message);
		} finally {
			drafting = false;
		}
	}

	async function saveAsTemplate(): Promise<void> {
		const doc = $state.snapshot(editor.doc);
		const text = docToText(doc).trim();
		if (!text) {
			toast("Write the reply first, then save it as a template.");
			return;
		}
		const name =
			subject.trim().replace(/^((re|fwd?):\s*)+/i, "") || text.split("\n")[0].slice(0, 60);
		const mb = fromMailbox;
		try {
			await mb.db.create("template", {
				name,
				body_doc: JSON.stringify(doc),
				body_text: text.slice(0, 20_000),
			} as never);
			toast(
				mb.kind === "team"
					? `Saved “${name}” to ${mb.name}’s templates.`
					: `Saved “${name}” as a template.`,
			);
		} catch (err) {
			toast((err as Error).message || "Couldn’t save the template.");
		}
	}

	// --- attachments ---
	function totalBytes(): number {
		return attachments.reduce((n, a) => n + a.size, 0);
	}
	async function addFiles(files: FileList | File[]): Promise<void> {
		for (const file of Array.from(files)) {
			if (totalBytes() + file.size > MAX_TOTAL_BYTES) {
				toast("Attachments exceed the 25 MB limit.");
				continue;
			}
			const id = crypto.randomUUID();
			attachments = [
				...attachments,
				{
					id,
					filename: file.name,
					size: file.size,
					mime_type: file.type || "application/octet-stream",
					r2_key: "",
					uploading: true,
					file,
				},
			];
			await upload(id, file, fromMailbox);
		}
	}
	async function upload(id: string, file: File, mb: Mailbox): Promise<void> {
		try {
			const form = new FormData();
			form.set("file", file);
			const res = await mb.fetch("/api/attachments/upload", { method: "POST", body: form });
			if (!res.ok) {
				const b = (await res.json().catch(() => ({}))) as { message?: string };
				throw new Error(b.message || "Upload failed");
			}
			const j = (await res.json()) as { r2_key: string };
			attachments = attachments.map((a) =>
				a.id === id ? { ...a, r2_key: j.r2_key, uploading: false } : a,
			);
		} catch (e) {
			attachments = attachments.filter((a) => a.id !== id);
			toast(`${file.name} wasn’t attached. ${(e as Error).message}`);
		}
	}
	// A mailbox only sends files stored in it. When From moves to another
	// mailbox's address, files picked here are uploaded again to that one. A file
	// that came with a draft or a forward can't follow: say so now, not at Send.
	$effect(() => {
		const mb = identityMailbox.get(identityId);
		if (mb) untrack(() => moveFiles(mb));
	});
	function moveFiles(mb: Mailbox): void {
		const strays = attachments.filter((a) => a.r2_key && !a.r2_key.startsWith(`${mb.org_id}/`));
		if (!strays.length) return;
		const again = new Set(strays.filter((a) => a.file).map((a) => a.id));
		attachments = attachments.map((a) =>
			again.has(a.id) ? { ...a, r2_key: "", uploading: true } : a,
		);
		for (const a of strays) if (a.file) void upload(a.id, a.file, mb);
		const stuck = strays.filter((a) => !a.file).map((a) => a.filename);
		if (stuck.length) {
			toast(`Attach ${stuck.join(", ")} again to send from ${fromIdentity?.email ?? mb.name}.`);
		}
	}
	function onFilePicked(e: Event): void {
		const input = e.target as HTMLInputElement;
		if (input.files?.length) void addFiles(input.files);
		input.value = "";
	}
	function onDrop(e: DragEvent): void {
		e.preventDefault();
		if (e.dataTransfer?.files?.length) void addFiles(e.dataTransfer.files);
	}
	function removeAttachment(id: string): void {
		attachments = attachments.filter((a) => a.id !== id);
	}
	function fmtSize(n: number): string {
		return n < 1024
			? `${n} B`
			: n < 1024 * 1024
				? `${Math.round(n / 1024)} KB`
				: `${(n / 1024 / 1024).toFixed(1)} MB`;
	}

	/** Send now, or with `send_at` hold it in the outbox until then. */
	async function send(send_at?: number): Promise<void> {
		scheduling = false;
		// Picking a time is deliberate enough to stand in for "Send anyway".
		if (newSinceOpen && !sendAnyway && !send_at) {
			sendAnyway = true;
			return;
		}
		// A recipient can still be sitting in a field as text — typed, complete, and
		// never picked (clicking Send from a disabled state fires no blur). Commit
		// those first so the message goes to who it looks like it's going to.
		for (const f of ["to", "cc", "bcc"] as Field[]) commitTypedAddress(f);
		const toList = toAddresses(to);
		const ccList = showCc ? toAddresses(cc) : [];
		const bccList = showBcc ? toAddresses(bcc) : [];
		if (!toList.length) {
			toast("Add at least one recipient.");
			return;
		}
		if (!fromIdentity) {
			toast("No identity to send from. Connect an account first.");
			return;
		}
		if (attachments.some((a) => a.uploading)) {
			toast("Wait for attachments to finish uploading.");
			return;
		}
		// Files are stored in the mailbox they were attached in, and a mailbox only
		// sends its own. Changing From to another mailbox's address strands them.
		const mb = fromMailbox;
		if (attachments.some((a) => a.r2_key && !a.r2_key.startsWith(`${mb.org_id}/`))) {
			toast(`Remove and re-attach the files to send them from ${fromIdentity.email}.`);
			return;
		}
		sending = true;
		try {
			// The signature comes from the full identity rows — don't send without it.
			await identity_rows_ready;
			// Merge the identity's signature into the doc at send (WYSIWYG-neutral).
			const doc = mergeSignatureDoc(withQuoteDoc(editor.doc, quote), signatureDoc);
			const res = await mb.fetch("/api/send", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					identity_id: fromIdentity.id,
					to: toList,
					cc: ccList,
					bcc: bccList,
					subject,
					doc,
					in_reply_to: init.in_reply_to,
					references: init.references,
					thread_id: init.thread_id,
					// What an undone send reopens with: the doc as written, so the
					// signature isn't merged in a second time.
					draft_doc: withQuoteDoc($state.snapshot(editor.doc), quote),
					send_at,
					attachments: attachments
						.filter((a) => a.r2_key)
						.map((a) => ({
							r2_key: a.r2_key,
							filename: a.filename,
							mime_type: a.mime_type,
							size: a.size,
						})),
				}),
			});
			if (!res.ok) {
				const err = (await res.json().catch(() => ({}))) as {
					message?: string;
				};
				throw new Error(err.message || `Send failed (${res.status})`);
			}
			const { message_id } = (await res.json().catch(() => ({}))) as {
				message_id?: string;
			};
			// The sent message supersedes the draft — stop autosaving and drop it,
			// waiting for any in-flight save first so it can't re-create an orphan.
			sent = true;
			// Its row lingers until the delete syncs; the reader must not reopen it.
			const known = saver.draftId;
			if (known) dismissDraft(known);
			void saver.discardAfterSend().then(() => {
				const id = saver.draftId;
				if (id) dismissDraft(id);
			});
			rememberIdentity(String(fromIdentity.id));

			// A REAL undo button for the whole undo window (the server holds the
			// message in the outbox until it expires). The toast lives exactly as
			// long as undo is possible, so its presence == "you can still stop it".
			const undoSeconds = await undoWindowSeconds();
			if (message_id) {
				// Everything needed to put the message back in front of the user if
				// they take it back — the editor and these fields die with this component.
				const reopen: ComposeInit = {
					kind: init.kind,
					to: toList,
					cc: ccList,
					bcc: bccList,
					subject,
					bodyDoc: withQuoteDoc($state.snapshot(editor.doc), quote),
					identity_id: String(fromIdentity.id),
					in_reply_to: init.in_reply_to,
					references: init.references,
					thread_id: init.thread_id,
					draft_id: message_id,
					draft_org: mb.org_id,
					attachments: attachments
						.filter((a) => a.r2_key)
						.map(({ filename, size, mime_type, r2_key }) => ({ filename, size, mime_type, r2_key })),
				};
				armUndoSend(undoSeconds, () => void undoSend(mb, message_id, reopen));
				// A scheduled send can be taken back until it goes; the toast's Undo
				// is just the quickest way to do it.
				toast(send_at ? `Scheduled for ${fmtSendTime(send_at)}.` : "Sent.", {
					duration: Math.max(undoSeconds, send_at ? 6 : 0) * 1000,
					action: {
						label: "Undo",
						onclick: () => takeUndoSend()?.(),
					},
				});
			} else {
				toast(send_at ? `Scheduled for ${fmtSendTime(send_at)}.` : "Sent.");
			}
			onClose();
		} catch (e) {
			toast((e as Error).message);
		} finally {
			sending = false;
		}
	}

	function openSchedule(anchor?: HTMLElement): void {
		// The clock toggles its popover.
		if (scheduling && anchor) {
			scheduling = false;
			return;
		}
		scheduleAnchor = anchor;
		// The same checks Send makes, so a time isn't picked for a message that
		// can't go: send() says what's missing.
		for (const f of ["to", "cc", "bcc"] as Field[]) commitTypedAddress(f);
		if (!canSend) {
			if (!sending) void send();
			return;
		}
		scheduling = true;
	}

	async function undoWindowSeconds(): Promise<number> {
		try {
			const e = db.entity("settings", "main");
			await e.load();
			const s = e.loaded
				? (e.value as { undo_send_seconds?: number }).undo_send_seconds
				: undefined;
			return Math.max(1, s ?? 10);
		} catch {
			return 10;
		}
	}

	async function undoSend(mb: Mailbox, message_id: string, reopen: ComposeInit): Promise<void> {
		try {
			const res = await mb.fetch(
				`/api/send/${encodeURIComponent(message_id)}/undo`,
				{
					method: "POST",
				},
			);
			const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
			if (res.ok && body.ok) {
				// Back in front of the user, exactly as it was — they took it back to
				// change something. (It is also in Drafts, which this now edits.)
				if (composer) composer.open(reopen);
				else toast("Send undone — the message is back in Drafts.");
			} else {
				toast("Too late to undo — the message already left the outbox.");
			}
		} catch {
			toast("Could not reach the outbox to undo.");
		}
	}

	// Ctrl/Cmd+Enter sends. The rich-text editor binds Mod-Enter to "insert a line"
	// on its own contenteditable, so a bubble-phase handler would run only AFTER
	// the newline is already in. Catch it in the CAPTURE phase — before the editor
	// (a descendant) ever sees the key — and stop propagation so the message sends
	// without a stray blank line. Handled here, not in onKeydown, for that reason.
	function onKeydownCapture(e: KeyboardEvent): void {
		if (e.key === "ArrowDown" && !e.ctrlKey && !e.metaKey && !e.altKey) suggestIfEmpty(e.target);
		if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
			e.preventDefault();
			e.stopPropagation();
			// Ctrl+Shift+Enter: choose when instead.
			if (e.shiftKey) openSchedule();
			else void send();
			return;
		}
		// Enter in a recipient field: a complete typed address wins over the
		// highlighted suggestion (which, mid-debounce, may still be matching the
		// previous keystroke). Claim it in the capture phase so the <Input> never
		// gets to swap in a suggestion. If the user has arrowed off the first row
		// they've chosen a suggestion deliberately — leave that Enter to the Input.
		if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.altKey) {
			const field = recipientField(e.target);
			if (!field) return;
			const active = (e.target as HTMLElement).getAttribute(
				"aria-activedescendant",
			);
			if (active && !active.endsWith("-option-0")) return;
			if (commitTypedAddress(field)) {
				e.preventDefault();
				e.stopPropagation();
			}
		}
	}

	function onKeydown(e: KeyboardEvent): void {
		const mod = e.ctrlKey || e.metaKey;
		if (mod && e.shiftKey && e.key.toLowerCase() === "a") {
			e.preventDefault();
			fileInput?.click();
		} else if (mod && e.shiftKey && e.key.toLowerCase() === "c") {
			e.preventDefault();
			showCc = true;
		} else if (mod && e.shiftKey && e.key.toLowerCase() === "b") {
			e.preventDefault();
			showBcc = true;
		} else if (mod && e.key.toLowerCase() === "j") {
			e.preventDefault();
			cycleIdentity();
		}
		// Inline, Escape steps out of the composer (the draft stays, and so does
		// the thread) — and must not reach the page, where it would close the reader.
		// In the modal it is deliberately NOT handled here — the Modal owns it, so
		// pressing Escape closes only the compose dialog, never the mail behind it.
		else if (inline && e.key === "Escape") {
			e.stopPropagation();
			// An open editor menu (slash, block settings) takes this Escape itself.
			const menu = document.querySelector(
				"body > .slash-menu, body > .menu-wrap, body > .floating, body > .settings",
			);
			if (menu) return;
			e.preventDefault();
			(document.activeElement as HTMLElement | null)?.blur();
		}
		// Ctrl/Cmd+Enter (send) lives in onKeydownCapture so the editor can't
		// insert a newline before we act.
	}
	// --- inline header: a reply's recipients folded into one line ---
	function chipName(chip: string): string {
		const a = parseAddress(chip);
		const email = (a?.email ?? chip).toLowerCase();
		return a?.name ?? nameByEmail.get(email) ?? a?.email ?? chip;
	}
	const recipientSummary = $derived(
		[
			to.map(chipName).join(", "),
			showCc && cc.length ? `cc ${cc.map(chipName).join(", ")}` : "",
			showBcc && bcc.length ? `bcc ${bcc.map(chipName).join(", ")}` : "",
		]
			.filter(Boolean)
			.join(" · "),
	);
</script>

<!-- One recipient row (To / Cc / Bcc). `isTo` renders the always-present To row
     with its Cc/Bcc convenience toggles; Cc and Bcc reuse this inside <Expand>. -->
<!-- A suggestion row inside <Input>'s autocomplete panel: avatar + name + the
     email (which is also the chip value once picked). `opt.label` is the email,
     `opt.description` the display name. -->
{#snippet contactOption(opt: InputOption)}
	<span class="ac-opt">
		<Avatar
			name={opt.description || opt.label}
			src={verifiedAvatarUrl(opt.label)}
			size="0"
		/>
		<span class="ac-text">
			{#if opt.description}<span class="ac-name">{opt.description}</span>{/if}
			<span class="ac-email">{opt.label}</span>
		</span>
	</span>
{/snippet}

<!-- The header rows: From, To, Cc, Bcc, Subject. Every row is the same quiet
     shape: a muted label column and a borderless field, separated by hairlines —
     one form, not different controls. From is a text button (a chevron marks it
     as switchable only when there is something to switch to). -->
{#snippet fields()}
	<div class="fields">
		<div class="row">
			<span class="rowlabel" id="{uid}-from-label">From</span>
			{#if (identities.items as Identity[]).length > 1}
				<!-- A real dropdown (Button's `menu` Popover sits on the popover layer,
				     above the modal). Ctrl+J still cycles without opening it. -->
				<span class="identity-wrap">
					<Button
						size="1"
						transparent
						show_chevron
						tooltip="Switch identity (Ctrl+J)"
						aria-labelledby="{uid}-from-label"
						popover_placement="bottom-start"
						popover_close_on_inside_click
					>
						{fromIdentity?.email ?? "No identity"}
						{#snippet menu()}
							<List>
								{#each identities.items as Identity[] as i (i.id)}
									<ListItem
										active={String(i.id) === identityId}
										onclick={() => (identityId = String(i.id))}
									>
										<span class="identity-opt">
											<span>{i.email}</span>
											{#if identityMailbox.get(String(i.id))?.kind === "team"}<span
													class="identity-name"
													>{identityMailbox.get(String(i.id))?.name}</span
												>{:else if identityRow(i.id)?.name}<span class="identity-name"
													>{identityRow(i.id)?.name}</span
												>{/if}
										</span>
									</ListItem>
								{/each}
							</List>
						{/snippet}
					</Button>
				</span>
			{:else}
				<span class="identity" aria-labelledby="{uid}-from-label">
					{fromIdentity?.email ?? "No identity"}
				</span>
			{/if}
		</div>

		<!-- To is always visible; Cc/Bcc slide open (delightstack <Expand>) when
		     toggled instead of snapping in. Each is a delightstack <Input> in
		     chips + autocomplete mode: it owns chip add/remove, the suggestion
		     panel, and keyboard nav; `contactOptions` feeds it and `contactOption`
		     renders each row with an avatar. -->
		<div class="row">
			<label for="{uid}-to">To</label>
			<div class="field">
				<!-- onblur: leaving the field commits a complete address you typed but
				     never picked, so it can't be lost on the way to Subject or Send.
				     (Clicking a suggestion doesn't blur the field — the panel swallows
				     the pointerdown — so this can't race with a pick.) -->
				<Input
					id="{uid}-to"
					multiple
					bind:value={to}
					onfilter={contactOptions}
					option={contactOption}
					onblur={() => commitTypedAddress("to")}
					onchange={() => syncDraft("to")}
					placeholder="recipient@example.com"
				/>
			</div>
			<!-- Convenience toggles (also Ctrl+Shift+C / Ctrl+Shift+B): kept out of
			     the Tab sequence so Tab flows To → Subject → body directly. -->
			{#if !showCc || !showBcc}
				<span class="toggles">
					{#if !showCc}<button
							type="button"
							class="toggle"
							tabindex={-1}
							onclick={() => (showCc = true)}>Cc</button
						>{/if}
					{#if !showBcc}<button
							type="button"
							class="toggle"
							tabindex={-1}
							onclick={() => (showBcc = true)}>Bcc</button
						>{/if}
				</span>
			{/if}
		</div>
		<Expand show={showCc}>
			<div class="row">
				<label for="{uid}-cc">Cc</label>
				<div class="field">
					<Input
						id="{uid}-cc"
						multiple
						bind:value={cc}
						onfilter={contactOptions}
						option={contactOption}
						onblur={() => commitTypedAddress("cc")}
						onchange={() => syncDraft("cc")}
						placeholder="Add people to copy"
					/>
				</div>
			</div>
		</Expand>
		<Expand show={showBcc}>
			<div class="row">
				<label for="{uid}-bcc">Bcc</label>
				<div class="field">
					<Input
						id="{uid}-bcc"
						multiple
						bind:value={bcc}
						onfilter={contactOptions}
						option={contactOption}
						onblur={() => commitTypedAddress("bcc")}
						onchange={() => syncDraft("bcc")}
						placeholder="Add people to copy privately"
					/>
				</div>
			</div>
		</Expand>

		{#if showSubject}
			<div class="row">
				<label for="{uid}-subject">Subject</label>
				<input
					id="{uid}-subject"
					class="subject"
					bind:value={subject}
					placeholder="Subject"
				/>
			</div>
		{/if}
	</div>
{/snippet}

<!-- Draft with AI, templates, attach: the tools beside Send. -->
{#snippet tools()}
	{#if canDraft}
		<Button
			icon
			transparent
			loading={drafting}
			onclick={draftWithAI}
			tooltip="Draft with AI — what you’ve typed becomes its brief"
			aria-label="Draft with AI"
		>
			<Icon name="sparkles" size={18} />
		</Button>
	{/if}
	<Button
		icon
		transparent
		tooltip="Templates"
		aria-label="Templates"
		popover_placement={inline ? "top-start" : "bottom-end"}
		popover_close_on_inside_click
	>
		<Icon name="file" size={18} />
		{#snippet menu()}
			<List>
				{#each templates as { t, mb } (`${mb.org_id}:${t.id}`)}
					<ListItem onclick={() => insertTemplate(t, mb)}>
						<span class="identity-opt">
							<span>{t.name}</span>
							{#if mb.kind === "team"}<span class="identity-name">{mb.name}</span>{/if}
						</span>
					</ListItem>
				{/each}
				<ListItem onclick={saveAsTemplate}>
					<span class="identity-opt"><span>Save this reply as a template</span></span>
				</ListItem>
			</List>
		{/snippet}
	</Button>
	<Button
		icon
		transparent
		onclick={() => fileInput?.click()}
		tooltip="Attach (Ctrl+Shift+A)"
		aria-label="Attach files"
	>
		<Icon name="paperclip" size={18} />
	</Button>
{/snippet}

{#snippet sendButton()}
	<Button
		accent
		size="0"
		disabled={!canSend}
		loading={sending}
		onclick={() => send()}
		tooltip="Send (Ctrl+Enter)"
	>
		{sending ? "Sending…" : newSinceOpen && sendAnyway ? "Send anyway" : "Send"}
	</Button>
	<Button
		icon
		transparent
		disabled={!canSend}
		onclick={(e: MouseEvent) => openSchedule(e.currentTarget as HTMLElement)}
		tooltip="Schedule send (Ctrl+Shift+Enter)"
		aria-label="Schedule send"
	>
		<Icon name="clock" size={18} />
	</Button>
	{#if scheduling}
		<ScheduleSendMenu
			anchor={scheduleAnchor}
			placement={inline ? "top-start" : "bottom-end"}
			onPick={(at) => void send(at)}
			onClose={() => (scheduling = false)} />
	{/if}
{/snippet}

<!-- The composer itself: header rows, the body, attachments, and (inline) its
     own action row. The modal puts the actions in its title bar instead. -->
{#snippet content()}
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="compose"
		class:inline
		bind:this={overlayEl}
		onkeydowncapture={onKeydownCapture}
		onkeydown={onKeydown}
		oninput={onFieldInput}
		onpointerup={(e) => suggestIfEmpty(e.target)}
		ondragover={(e) => e.preventDefault()}
		ondrop={onDrop}
	>
		<input bind:this={fileInput} type="file" multiple hidden onchange={onFilePicked} />
		{#if inline}
			<Expand show={!fieldsOpen}>
				<button
					type="button"
					class="summary"
					onclick={() => {
						fieldsOpen = true;
						void tick().then(() => fieldEl("to")?.focus());
					}}
					{@attach ripple({ opacity: 0.08 })}
				>
					<span class="rowlabel">To</span>
					<span class="summary-text">{recipientSummary || "Add recipients"}</span>
				</button>
			</Expand>
			<Expand show={fieldsOpen}>{@render fields()}</Expand>
		{:else}
			{@render fields()}
		{/if}

		<Expand show={alsoReplying.length > 0 || newSinceOpen}>
			<!-- Shown only while it matters: someone else is answering too, or the
			     conversation got a new message after you started. -->
			<div class="collision" role="status">
				{#if newSinceOpen}
					A new message arrived in this conversation while you were writing.
					{sendAnyway ? "Send again to send anyway." : ""}
				{:else}
					{alsoReplying.map((p) => p.user_name).join(", ")}
					{alsoReplying.length > 1 ? "are" : "is"} replying to this too.
				{/if}
			</div>
		</Expand>

		<div class="body">
			<EditorView {editor} />
			{#if signaturePreview}
				<div class="signature" aria-label="Signature">
					<div class="sig-marker">--</div>
					<pre>{signaturePreview}</pre>
				</div>
			{/if}
			{#if quote}
				<button
					class="quote-toggle"
					onclick={() => (quoteOpen = !quoteOpen)}
					aria-expanded={quoteOpen}
					aria-label={quoteOpen ? "Hide quoted text" : "Show quoted text"}
					title={quoteOpen ? "Hide quoted text" : "Show quoted text"}
					>•••</button
				>
				<Expand show={quoteOpen}>
					<div class="quoted">{@html quoteHtml}</div>
				</Expand>
			{/if}
		</div>

		{#if attachments.length}
			<div class="attachments">
				{#each attachments as a (a.id)}
					<span class="att-chip" class:uploading={a.uploading}>
						<Icon name="paperclip" size={13} />
						{a.filename} <span class="att-size">{fmtSize(a.size)}</span>
						{#if a.uploading}<span class="att-status">uploading…</span>{/if}
						<button
							onclick={() => removeAttachment(a.id)}
							aria-label="Remove attachment"
							><Icon name="x" size={13} /></button
						>
					</span>
				{/each}
			</div>
		{/if}

		{#if inline}
			<footer>
				{@render sendButton()}
				{@render tools()}
				<span class="grow"></span>
				{#if composer}
					<Button
						icon
						transparent
						onclick={popOut}
						tooltip="Open in a window"
						aria-label="Open in a window"
					>
						<Icon name="maximize" size={17} />
					</Button>
				{/if}
				<Button icon transparent onclick={discard} tooltip="Discard" aria-label="Discard draft">
					<Icon name="trash" size={17} />
				</Button>
			</footer>
		{/if}
	</div>
{/snippet}

{#if inline}
	{@render content()}
{:else}
	<!-- `.compose-host` scopes the no-animation CSS override to this modal only, so
	     the dialog and its backdrop appear instantly (snappy) instead of animating. -->
	<div class="compose-host">
		<Modal
			bind:open
			onclose={close}
			class="compose-modal"
			{title}
			width="640px"
		>
			{@render content()}

			<!-- Actions live in the title bar; the shortcuts are on their tooltips
			     (Esc-to-close needs no signpost). No footer. -->
			{#snippet header_end()}
				<div class="actions">
					{@render tools()}
					{@render sendButton()}
				</div>
			{/snippet}
		</Modal>
	</div>
{/if}

<style>
	.collision {
		padding: var(--space-2) var(--space-3);
		font-size: var(--font-size-0);
		color: var(--color-warning-text, oklch(0.55 0.14 60));
		background: oklch(from var(--color-warning, oklch(0.8 0.15 85)) l c h / 0.12);
	}
	/* Fast, not absent: replace the Modal's built-in transitions (inline
	   `animation`, which a stylesheet `!important` beats) with a 120ms
	   fade + settle. Instant-but-easing reads as QUICK; a zero-frame appear
	   reads as a glitch. */
	:global(.compose-host .modal) {
		animation: dm-compose-in 120ms var(--ease-out, ease) !important;
	}
	:global(.compose-host .modal-bg) {
		animation: dm-fade-in 120ms var(--ease-out, ease) !important;
	}
	@keyframes -global-dm-compose-in {
		from {
			opacity: 0;
			transform: scale(0.985);
		}
		to {
			opacity: 1;
			transform: scale(1);
		}
	}
	@keyframes -global-dm-fade-in {
		from {
			opacity: 0;
		}
		to {
			opacity: 1;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		:global(.compose-host .modal),
		:global(.compose-host .modal-bg) {
			animation: none !important;
		}
	}

	/* The editor's block menus — the slash "/" menu, the "+" add-block menu, the
	   selection toolbar and the per-block settings popover — portal themselves to
	   <body> (to escape the editor's overflow) with a hardcoded low z-index (40–60).
	   Out there they share the root stacking context with this modal's panel, which
	   sits at --layer-modal + 1 (401), so the menus open *behind* the dialog and are
	   invisible. Lift them onto delightstack's --layer-popover (500) — the layer
	   meant to sit above modals. Scoped to direct <body> children so it only touches
	   the portalled editor menus, never same-named elements nested in the app (e.g.
	   the settings page's own `.settings`); !important beats the editor's own
	   Svelte-scoped `.slash-menu` rule, which has higher specificity. */
	:global(body > .slash-menu),
	:global(body > .menu-wrap),
	:global(body > .floating),
	:global(body > .settings),
	:global(body > .mobile-bar) {
		z-index: var(--layer-popover, 500) !important;
	}

	:global(.compose-host .modal .body > header) {
		/* Ensure "Send" button equidistant from modal body */
		margin-right: -1.25rem;
	}

	.compose {
		display: flex;
		flex-direction: column;
	}
	/* --- inline: a card at the end of the conversation ---
	   Same column and type as the mail above it. The Send button sits in the
	   card's bottom-left corner with an even inset, so the card's radius is the
	   button's plus that inset (concentric corners). */
	.compose.inline {
		--_inset: var(--space-2);
		--_radius: calc(var(--radius-lg, 10px) + var(--_inset));
		padding: 0 var(--space-4);
		background: var(--color-bg-0);
		border: 1px solid var(--color-border);
		border-radius: var(--_radius);
		box-shadow: 0 1px 2px color-mix(in oklab, black 6%, transparent);
		transition: border-color 250ms;
		@supports (corner-shape: squircle) {
			corner-shape: squircle;
			border-radius: calc(var(--_radius) * 2);
		}
		&:focus-within {
			border-color: oklch(from var(--color-primary) l c h / 0.55);
			transition: none;
		}
		.body {
			min-height: 120px;
			padding-top: var(--space-3);
		}
		.fields {
			padding-top: var(--space-1);
		}
		/* The last header row needs no rule under it: the body follows. */
		.fields > .row:last-child {
			border-bottom: none;
		}
		.collision {
			margin-inline: calc(-1 * var(--space-4));
		}
		.attachments {
			border-top: none;
		}
		footer {
			display: flex;
			align-items: center;
			gap: 2px;
			/* Even inset from the card's bottom and left edges around Send. */
			margin: 0 calc(var(--_inset) - var(--space-4)) var(--_inset);
			padding-top: var(--space-1);
		}
		footer :global(.button.accent) {
			margin-right: var(--space-1);
		}
		.grow {
			flex: 1;
		}
	}
	/* A reply's header, folded: "To Alice, Bob" — click to open the rows. */
	.summary {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		width: calc(100% + 2 * var(--space-2));
		min-height: 40px;
		margin: var(--space-1) calc(-1 * var(--space-2)) 0;
		padding: 0 var(--space-2);
		border: none;
		border-radius: var(--radius-md);
		background: none;
		color: inherit;
		font: inherit;
		font-size: var(--font-size-1);
		text-align: left;
		cursor: pointer;
		position: relative;
		overflow: hidden;
		transition: background-color 300ms;
		&:hover {
			background: oklch(from var(--color-text) l c h / 0.05);
			transition: none;
		}
		&:focus-visible {
			outline: 2px solid var(--color-primary);
			outline-offset: -2px;
		}
		.rowlabel {
			line-height: inherit;
			align-self: center;
		}
	}
	.summary-text {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* --- header: one quiet form. Label column + borderless field per row, a
	   hairline between rows, the same type size everywhere. --- */
	.fields {
		padding: 0 0 var(--space-1);
	}
	.row {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		min-height: 40px;
		border-bottom: 1px solid var(--dm-hairline);
	}
	.row label,
	.row .rowlabel {
		width: 56px;
		flex-shrink: 0;
		color: var(--color-text-disabled);
		font-size: var(--font-size-0);
		/* Labels sit on the first line so a chip row that wraps keeps them at top. */
		align-self: flex-start;
		line-height: 40px;
	}
	.field {
		flex: 1;
		min-width: 0;
	}
	/* The recipient <Input> draws its own boxed field chrome; here it is one row
	   of a form, so strip the box (border, radius, height) and let its chips and
	   suggestion panel sit inline with the other rows. Its private tokens are
	   the supported way in — no reaching into its markup. */
	.field :global(.input) {
		--_border: transparent;
		--_border-hover: transparent;
		--_border-focus: transparent;
		--_radius: 0;
		--_field-height: 40px;
		--_bg: transparent;
		--control-pad-x: 0px;
		/* Same size as From and Subject — the field's own default was a step larger. */
		--_font: var(--font-size-1);
	}
	/* The suggestion panel opens on focus. With nothing typed and no one to
	   suggest (a new account), it was an empty "No results" box covering
	   Subject. Only show the panel when there's something in it, or a query. */
	.field:has(:global(input:placeholder-shown)) :global(.dropdown:has(> .status)) {
		display: none;
	}
	/* Single identity: plain text, nothing to click. */
	.identity {
		font-size: var(--font-size-1);
	}
	/* Several: the Button's text sits flush with the other fields (its own
	   padding is pulled back so the email lines up with To/Subject). */
	.identity-wrap {
		margin-left: calc(-1 * var(--control-pad-x, 0.75em));
	}
	.identity-wrap :global(.button) {
		font-size: var(--font-size-1);
		font-weight: normal;
		/* Body text, not the accent a plain transparent Button paints itself with
		   (it sets its own --color-text/-active; inherit hands back the page tokens). */
		--color-text: inherit;
		--color-text-active: inherit;
	}
	/* The Button's own chevron has no intrinsic size at size="0". */
	.identity-wrap :global(.chevron) {
		width: 1em;
		height: 1em;
		opacity: 0.6;
	}
	.identity-opt {
		display: flex;
		flex-direction: column;
		line-height: 1.25;
		text-align: left;
	}
	.identity-name {
		color: var(--color-text-disabled);
		font-size: var(--font-size-0);
	}
	.subject {
		width: 100%;
		border: none;
		background: transparent;
		color: inherit;
		outline: none;
		padding: 0;
		font: inherit;
		font-size: var(--font-size-1);
		line-height: 40px;
	}
	.subject::placeholder {
		color: var(--color-text-disabled);
	}
	.toggle {
		border: none;
		background: transparent;
		color: var(--color-text-disabled);
		font: inherit;
		font-size: var(--font-size-0);
		padding: 4px 6px;
		border-radius: var(--radius-sm);
		cursor: pointer;
		transition:
			color 120ms var(--ease-out, ease),
			background-color 120ms var(--ease-out, ease);
		&:hover {
			color: var(--color-text);
			background: var(--color-bg-3);
		}
	}
	/* A suggestion row rendered into <Input>'s panel via the `option` snippet.
	   The row's <button> centers its content (native button default), so the
	   snippet must claim the full width and pin its text left itself. */
	.ac-opt {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		width: 100%;
		text-align: left;
	}
	.ac-text {
		display: flex;
		flex-direction: column;
		line-height: 1.25;
		min-width: 0;
	}
	.ac-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.ac-email {
		color: var(--color-text-disabled);
		font-size: var(--font-size-00);
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* Favicon treatment (neutral backdrop + contain) for avatars in the panel. */
	.ac-opt :global(.avatar img) {
		background: var(--color-bg-3);
		object-fit: contain;
		padding: 2px;
		box-sizing: border-box;
	}
	.toggles {
		display: flex;
		gap: 2px;
		align-self: flex-start;
		padding-top: 6px;
	}
	.body {
		flex: 1;
		padding: var(--space-4) 0 var(--space-2);
		min-height: 220px;
	}
	/* The signature previews what will be sent, so it is set like the body
	   text it follows — only its colour says "not editable here". */
	.signature {
		margin-top: var(--space-4);
		color: var(--color-text-disabled);
		font-size: var(--font-size-1);
		line-height: 1.6;
	}
	.sig-marker {
		font-family: var(--font-mono);
	}
	.signature pre {
		margin: 0;
		white-space: pre-wrap;
		font: inherit;
	}
	.quote-toggle {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		margin-top: var(--space-3);
		inline-size: 32px;
		block-size: 18px;
		padding: 0;
		border: none;
		border-radius: 999px;
		font: 700 11px/1 var(--font-sans, system-ui);
		letter-spacing: 1px;
		color: var(--color-text-disabled);
		background: oklch(from currentColor l c h / 0.14);
		cursor: pointer;
		transition:
			color 0.15s,
			background-color 0.15s;
		&:hover,
		&[aria-expanded="true"] {
			color: var(--color-text);
			background: oklch(from currentColor l c h / 0.12);
		}
		&:focus-visible {
			outline: 2px solid var(--color-primary, currentColor);
			outline-offset: 2px;
		}
	}
	.quoted {
		padding-top: var(--space-3);
		color: var(--color-text-disabled);
		line-height: 1.6;
		& :global(blockquote) {
			margin: 0;
			padding-left: var(--space-3);
			border-left: 2px solid oklch(from currentColor l c h / 0.35);
		}
		& :global(p) {
			margin: 0;
			min-block-size: 1lh;
		}
	}
	.attachments {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		padding: var(--space-2) 0 0;
		border-top: 1px solid var(--color-border);
		margin-top: var(--space-2);
	}
	.att-chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		background: var(--color-bg-2);
		border-radius: var(--radius-md);
		padding: 3px 8px;
		font-size: var(--font-size-00);
	}
	.att-chip.uploading {
		opacity: 0.6;
	}
	.att-size,
	.att-status {
		color: var(--color-text-disabled);
	}
	.att-chip button {
		display: inline-flex;
		align-items: center;
		background: none;
		border: none;
		padding: 0;
		color: var(--color-text-disabled);
		cursor: pointer;
	}
	.att-chip button:hover {
		color: var(--color-error);
	}

	/* Title-bar actions (header_end): Attach + Send. */
	.actions {
		display: flex;
		align-items: center;
		gap: var(--space-1);
	}

	/* The email body starts blank — hide the editor's "Heading / Bullet list …"
	   quick-start chips that otherwise appear under the empty-doc placeholder. */
	.body :global(.quick-chips) {
		display: none;
	}
	@media (max-width: 767px) {
		/* Compose fills the screen on a phone. The delightstack Modal already
		   turns into a full-width bottom sheet (title bar stuck at the bottom,
		   in thumb reach) — we only stretch it to full height so a long email
		   never composes through a letterbox. The .body carries inline width/
		   max-height from the width prop, hence the !important. */
		:global(.compose-host .modal .body) {
			width: 100vw !important;
			max-width: 100vw !important;
			min-height: 100dvh;
			max-height: 100dvh !important;
			border-radius: 0 !important;
			padding-top: env(safe-area-inset-top);
			padding-bottom: env(safe-area-inset-bottom);
		}
		/* iOS zooms any focused input under 16px — recipients, subject, editor. */
		:global(.compose-host input),
		.subject,
		.body {
			font-size: 16px;
		}
	}
</style>
