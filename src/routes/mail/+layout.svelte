<script lang="ts">
	import { page, updated } from '$app/state';
	import { goto } from '$app/navigation';
	import { onMount, setContext, untrack } from 'svelte';
	import { toast } from '@delightstack/components';
	import Icon from '#lib/components/Icon.svelte';
	import FolderRail from '#lib/components/FolderRail.svelte';
	import StatusBar from '#lib/components/StatusBar.svelte';
	import KeyboardHelp from '#lib/components/KeyboardHelp.svelte';
	import ChordHint from '#lib/components/ChordHint.svelte';
	import CommandPalette from '#lib/components/CommandPalette.svelte';
	import SetupWizard from '#lib/components/SetupWizard.svelte';
	import type { ComposeInit } from '#lib/components/Compose.svelte';
	import { provideKeyboard } from '#lib/keyboard/keyboard.svelte.ts';
	import { provideActions } from '#lib/mail/actions-client.svelte.ts';
	import { provideScope } from '#lib/mail/scope.svelte.ts';
	import { provideFocus } from '#lib/mail/focus.svelte.ts';
	import { provideMailboxes } from '#lib/mail/mailboxes.svelte.ts';
	import type { ThreadEvent } from '#lib/schema.ts';
	import { shareSubscription } from '#lib/push-client.ts';
	import { takeUndoSend } from '#lib/mail/undo-send.ts';
	import { textToDoc } from '#lib/mail/compose.ts';
	import { startBodyDownloader } from '#lib/mail/body-downloader.ts';

	const { data, children } = $props();
	const { auth, db, ws } = $derived(data);

	const view = $derived(page.params.view ?? 'inbox');

	// No accounts ⇒ no mail can ever arrive, so the folder views would show an
	// indefinite "All clear" that reads as a bug. Show onboarding instead until the
	// org has a mailbox connected.
	//
	// While the client's local index is still loading it has no opinion, and taking its
	// empty result at face value would render "no accounts" on the first frame for
	// everyone — the wizard flashing over the mail UI on every cold load. Trust the
	// server's answer (resolved during SSR) until the index actually answers.
	const accounts = db.list('account', { limit: 1 });
	let skippedSetup = $state(false);
	// A member of a team already has mail to read, even with no account of their own.
	// svelte-ignore state_referenced_locally
	const mailboxes = provideMailboxes(data.mailboxes, data.auth.id ?? '');
	const hasAccounts = $derived(
		mailboxes.teams.length > 0 ||
			(accounts.status === 'loading' ? (data.has_accounts ?? true) : accounts.items.length > 0),
	);
	const needsSetup = $derived(!hasAccounts && !skippedSetup);

	// --- team pings: a teammate @mentions you or hands you a conversation ---
	// Watched live in every team mailbox; anything from before this page opened is
	// old news (the timeline still shows it).
	const pingsSince = Date.now();
	const pingLists = mailboxes.teams.map((mb) => ({
		mb,
		mentions: mb.db.list('thread_event', {
			where: { mentions: { contains_any: [mailboxes.me] } },
			order: [{ field: 'at', direction: 'DESC' }],
			limit: 5,
		}),
		assigned: mb.db.list('thread_event', {
			where: { target_id: { in: [mailboxes.me] } },
			order: [{ field: 'at', direction: 'DESC' }],
			limit: 5,
		}),
	}));
	const pinged = new Set<string>();
	$effect(() => {
		for (const { mb, mentions, assigned } of pingLists) {
			const rows = [...mentions.items, ...assigned.items] as ThreadEvent[];
			for (const e of rows) {
				const id = String(e.id);
				if (pinged.has(id) || (e.at ?? 0) < pingsSince || e.actor_id === mailboxes.me) continue;
				pinged.add(id);
				const who = e.actor_name || 'A teammate';
				const text =
					e.kind === 'comment'
						? `${who} mentioned you: ${(e.body ?? '').slice(0, 80)}`
						: e.kind === 'assigned'
							? `${who} assigned you a conversation in ${mb.name}`
							: '';
				if (!text) continue;
				untrack(() =>
					toast(text, {
						action: {
							label: 'Open',
							onclick: () => openThread(mb.org_id, String(e.thread_id)),
						},
					}),
				);
			}
		}
	});
	/** Show a conversation from anywhere in the mail UI (the list page listens). */
	function openThread(org_id: string, thread_id: string) {
		const go = () =>
			window.dispatchEvent(new CustomEvent('dm:open-thread', { detail: { org_id, thread_id } }));
		if (page.params.view) go();
		else void goto('/mail/inbox').then(go);
	}

	const kb = provideKeyboard();
	const actions = provideActions(mailboxes);
	const scope = provideScope();
	// svelte-ignore state_referenced_locally
	scope.me = data.auth.id ?? '';
	const focus = provideFocus();
	let helpOpen = $state(false);
	let paletteOpen = $state(false);
	let composeInit = $state<ComposeInit | null>(null);

	// Compose pulls in the whole rich-text editor (ProseMirror — the single
	// largest chunk in the app). Load it on first open — preloaded during idle
	// below, so by the time a human presses `c` it's almost always warm.
	const importCompose = () => import('#lib/components/Compose.svelte').then((m) => m.default);
	let ComposeComponent = $state<Awaited<ReturnType<typeof importCompose>> | null>(null);
	async function loadCompose() {
		if (!ComposeComponent) ComposeComponent = await importCompose();
	}

	// Mobile: the folder rail lives in a slide-in drawer (opened by the list
	// header's ☰). On desktop the drawer state is inert — the rail is a fixed column.
	let drawerOpen = $state(false);
	setContext('mail:drawer', { open: () => (drawerOpen = true) });
	// Close on any pick: folder navigation or account-scope change. (The rail's
	// onNavigate callback can't cover the folder links — delightstack's href
	// ListItems don't forward onclick — so watch the outcomes instead.)
	$effect(() => {
		void view;
		void scope.current;
		untrack(() => (drawerOpen = false));
	});

	// While any modal overlay is up it owns the keyboard: its own focused DOM
	// handlers run, and the global binding engine is held back so list/global
	// shortcuts (e.g. the list's Escape, Ctrl+K, scope keys) can't leak beneath it.
	const overlayOpen = $derived(helpOpen || paletteOpen || composeInit != null);

	// A new version is deployed. Offer the reload; and if the tab is in the
	// background with nothing in flight, just take it — the user comes back to
	// the new version without having to do anything. In flight means any
	// composer (the dialog, a reply in the reader, a new message), or a search
	// or selection the mail page reports: a reload would throw those away.
	let pageBusy: (() => boolean) | null = null;
	setContext('mail:busy', (busy: () => boolean) => {
		pageBusy = busy;
		return () => {
			if (pageBusy === busy) pageBusy = null;
		};
	});
	$effect(() => {
		if (!updated.current) return;
		untrack(() => {
			toast('A new version of DelightMail is ready.', {
				id: 'app-update',
				persistent: true,
				action: { label: 'Reload', onclick: () => location.reload() },
			});
		});
		const reloadWhenHidden = () => {
			if (document.visibilityState !== 'hidden') return;
			if (composeInit != null || document.querySelector('.compose') || pageBusy?.()) return;
			location.reload();
		};
		document.addEventListener('visibilitychange', reloadWhenHidden);
		return () => document.removeEventListener('visibilitychange', reloadWhenHidden);
	});

	// The mail page writes where you read: a reply in the conversation, a new
	// message in the reading pane. It registers itself here while it's mounted;
	// whatever it can't place (a phone's new message, any other page) gets the dialog.
	let inlineCompose: ((init: ComposeInit) => boolean) | null = null;
	function openCompose(init: ComposeInit = {}, opts: { modal?: boolean } = {}) {
		if (!opts.modal && inlineCompose?.(init)) return;
		composeInit = init;
		void loadCompose();
	}
	setContext('mail:compose', {
		open: openCompose,
		setInline: (handler: ((init: ComposeInit) => boolean) | null) => (inlineCompose = handler),
		/** What the dialog is editing, so the reader doesn't edit the same draft too. */
		editing: () =>
			composeInit ? { thread_id: composeInit.thread_id, draft_id: composeInit.draft_id } : null,
	});

	// mailto: / share-target land on /compose which redirects here with ?compose=1
	// (+ to/subject/body). Open the overlay and strip the params from the URL.
	function composeFromUrl() {
		const p = page.url.searchParams;
		if (p.get('compose') !== '1') return;
		const list = (key: string) => {
			const value = p.get(key);
			if (!value) return undefined;
			const out = value.split(/[,;]/).map((e) => ({ email: e.trim() })).filter((a) => a.email);
			return out.length ? out : undefined;
		};
		const body = p.get('body');
		openCompose({
			to: list('to'),
			cc: list('cc'),
			bcc: list('bcc'),
			subject: p.get('subject') ?? undefined,
			bodyDoc: body ? textToDoc(body) : undefined,
		});
		const url = new URL(location.href);
		for (const k of ['compose', 'to', 'cc', 'bcc', 'subject', 'body']) url.searchParams.delete(k);
		history.replaceState(history.state, '', url);
	}

	// Apply user key overrides (settings.keyboard_overrides) once settings load.
	async function applyKeyboardOverrides() {
		try {
			const e = db.entity('settings', 'main');
			await e.load();
			const raw = (e.loaded ? (e.value as { keyboard_overrides?: string }).keyboard_overrides : '') ?? '';
			if (raw) kb.setOverrides(JSON.parse(raw) as Record<string, string>);
		} catch {
			/* keep defaults */
		}
	}

	onMount(() => {
		const stopPresence = mailboxes.startPresence();
		// Devices with push on also get team mail, mentions and assignments.
		void shareSubscription(mailboxes.teams.map((mb) => mb.fetch)).catch(() => {});
		composeFromUrl();
		void applyKeyboardOverrides();
		// Drafts saved before they named their writer: the Drafts view lists your
		// own, so give the personal mailbox's unclaimed ones to you. Once per device.
		try {
			if (!localStorage.getItem('dm-drafts-claimed')) {
				void mailboxes.personal
					.fetch('/api/drafts/claim', { method: 'POST' })
					.then((r) => {
						if (r.ok) localStorage.setItem('dm-drafts-claimed', '1');
					})
					.catch(() => {});
			}
		} catch {
			/* storage blocked — nothing to remember it with; skip */
		}
		// Losing a send silently is the one thing a mail client must never do: say
		// so when one is stuck, and where it is.
		const offSend = mailboxes.all.map((mb) =>
			mb.ws.on('send:status', (msg) => {
				const e = msg as unknown as { status?: string | number; error?: string };
				if (e.status !== 'failed' && e.status !== 'retrying') return;
				toast(
					e.status === 'failed'
						? `Your message wasn’t sent. ${e.error ?? ''}`
						: 'Your message hasn’t gone out yet. Trying again.',
					{
						duration: 15_000,
						action: { label: 'Open Outbox', onclick: () => void goto('/mail/outbox') },
					},
				);
			}),
		);
		// Keep recent mail on the device so opening it is a local read — team mail too.
		const downloaders = mailboxes.all.map((mb) => {
			const bodies = startBodyDownloader(mb.db, mb.org);
			const off = mb.ws.on('mail:new', (msg) => {
				const id = (msg as { message_id?: string }).message_id;
				if (id) bodies.add(String(id));
			});
			return () => {
				off();
				bodies.stop();
			};
		});
		// Warm the compose (editor) chunk once the main thread is idle.
		const idle =
			'requestIdleCallback' in window
				? window.requestIdleCallback(() => void loadCompose())
				: setTimeout(() => void loadCompose(), 2000);
		const onKey = (e: KeyboardEvent) => {
			// Help closes on Esc; every other key is swallowed while it's open.
			if (helpOpen) {
				if (e.key === 'Escape') {
					helpOpen = false;
					e.preventDefault();
				}
				return;
			}
			// Compose / palette own the keyboard via their own focused handlers.
			if (paletteOpen || composeInit) return;
			// The mobile folder drawer closes on Escape before anything beneath it.
			if (drawerOpen && e.key === 'Escape') {
				drawerOpen = false;
				e.preventDefault();
				return;
			}
			kb.handle(e);
		};
		window.addEventListener('keydown', onKey);
		// A pending chord (the which-key hint) has no timeout — it waits for the
		// next key, or for a click anywhere, which abandons it.
		const onPointer = () => kb.cancelChord();
		window.addEventListener('pointerdown', onPointer, true);

		const free = () => !overlayOpen;
		const off = kb.registerAll([
			{ keys: '?', description: 'Keyboard help', group: 'Global', context: 'global', when: free, handler: () => (helpOpen = !helpOpen) },
			// Ctrl/Cmd+K is owned by the delightstack CommandPalette itself (it binds
			// a global listener and toggles `paletteOpen`); we only list it for the help
			// overlay + command palette registry — no handler, so it can't double-fire.
			{ keys: 'Ctrl+k', description: 'Command palette', group: 'Global', context: 'global', when: () => false, handler: () => {} },
			{
				keys: 'Ctrl+z',
				description: 'Undo last action (or the send you just made)',
				group: 'Global',
				context: 'global',
				when: free,
				// A send still inside its undo window is the most recent, most costly
				// thing to take back, so it wins over the thread-action stack.
				handler: () => {
					const undoSend = takeUndoSend();
					if (undoSend) undoSend();
					else actions.undo();
				},
			},
			{ keys: 'n', description: 'Compose', group: 'Global', context: 'global', when: free, handler: () => openCompose() },
			{ keys: 'c', description: 'Compose', group: 'Global', context: 'global', when: free, handler: () => openCompose() },
			{ keys: 'g i', description: 'Go to Inbox', group: 'Go to', context: 'global', when: free, handler: () => goto('/mail/inbox') },
			{ keys: 'g f', description: 'Go to AI Filtered', group: 'Go to', context: 'global', when: free, handler: () => goto('/mail/filtered') },
			{ keys: 'g n', description: 'Go to Notifications', group: 'Go to', context: 'global', when: free, handler: () => goto('/mail/notifications') },
			{ keys: 'g p', description: 'Go to Pitches', group: 'Go to', context: 'global', when: free, handler: () => goto('/mail/pitches') },
			{ keys: 'g s', description: 'Go to Starred', group: 'Go to', context: 'global', when: free, handler: () => goto('/mail/starred') },
			{ keys: 'g t', description: 'Go to Sent', group: 'Go to', context: 'global', when: free, handler: () => goto('/mail/sent') },
			{ keys: 'g d', description: 'Go to Drafts', group: 'Go to', context: 'global', when: free, handler: () => goto('/mail/drafts') },
			{ keys: 'g a', description: 'Go to Archive', group: 'Go to', context: 'global', when: free, handler: () => goto('/mail/archive') },
			// Account scope: Ctrl+1 = All, Ctrl+2..9 = accounts in order.
			...Array.from({ length: 9 }, (_, i) => ({
				keys: `Ctrl+${i + 1}`,
				description: i === 0 ? 'Scope: all accounts' : `Scope: account ${i}`,
				group: 'Scope',
				context: 'global',
				global: true,
				when: free,
				handler: () => scope.setByIndex(i),
			})),
		]);

		return () => {
			window.removeEventListener('keydown', onKey);
			window.removeEventListener('pointerdown', onPointer, true);
			off();
			stopPresence();
			for (const list of pingLists) {
				list.mentions.destroy();
				list.assigned.destroy();
			}
			for (const off of offSend) off?.();
			for (const stop of downloaders) stop();
			if ('requestIdleCallback' in window) window.cancelIdleCallback(idle as number);
			else clearTimeout(idle as ReturnType<typeof setTimeout>);
		};
	});
</script>

<div class="app">
	<div class="rail-host" class:open={drawerOpen}>
		<!-- svelte-ignore a11y_click_events_have_key_events -->
		<!-- svelte-ignore a11y_no_static_element_interactions -->
		<div class="drawer-backdrop" onclick={() => (drawerOpen = false)}></div>
		<FolderRail {view} {auth} onNavigate={() => (drawerOpen = false)} />
	</div>
	<main class="content">
		{#if needsSetup}
			<SetupWizard onSkip={() => (skippedSetup = true)} />
		{:else}
			{@render children()}
		{/if}
	</main>
</div>
<button class="fab" onclick={() => openCompose()} aria-label="Compose">
	<Icon name="pencil" size={22} />
</button>
<StatusBar {auth} {ws} />
<ChordHint {kb} />
<KeyboardHelp {kb} open={helpOpen} onClose={() => (helpOpen = false)} />
<CommandPalette bind:open={paletteOpen} />
{#if composeInit && ComposeComponent}
	<ComposeComponent {db} init={composeInit} onClose={() => (composeInit = null)} />
{/if}

<style>
	/* Toasts sit clear of what's fixed at the bottom: the status bar, or on phones
	   the compose button and the reader's action bar. */
	:global(:root:has(.app > .content)) {
		--toast-offset-bottom: 28px;
	}
	.app {
		display: grid;
		grid-template-columns: 220px minmax(0, 1fr);
		height: calc(100dvh - 28px);
	}
	/* Desktop: the host is invisible — the rail participates in the grid directly. */
	.rail-host {
		display: contents;
	}
	.drawer-backdrop {
		display: none;
	}
	.content {
		min-width: 0;
		min-height: 0;
		overflow: hidden;
		display: flex;
	}
	/* Compose FAB — the touch entry point for `n`/`c`. Desktop keeps the keyboard. */
	.fab {
		display: none;
	}
	@media (max-width: 767px) {
		:global(:root:has(.app > .content)) {
			--toast-offset-bottom: calc(56px + var(--space-4) + env(safe-area-inset-bottom));
		}
		.app {
			grid-template-columns: 1fr;
			/* The status bar is hidden on mobile — reclaim its 28px. */
			height: 100dvh;
		}
		/* The rail becomes a left drawer: fixed, off-canvas, slid in by .open.
		   `visibility` keeps it out of the tab order while closed but still lets
		   the transform transition play both ways. */
		.rail-host {
			display: block;
			position: fixed;
			inset: 0;
			z-index: 400;
			visibility: hidden;
			transition: visibility 0s 200ms;
		}
		.rail-host.open {
			visibility: visible;
			transition: visibility 0s;
		}
		.drawer-backdrop {
			display: block;
			position: absolute;
			inset: 0;
			background: color-mix(in oklab, black 40%, transparent);
			opacity: 0;
			transition: opacity 200ms var(--ease-out, ease);
		}
		.rail-host.open .drawer-backdrop {
			opacity: 1;
		}
		.rail-host :global(.rail) {
			position: absolute;
			inset: 0 auto 0 0;
			width: min(80vw, 300px);
			border-right: none;
			box-shadow: var(--shadow-4, 0 8px 32px rgba(0, 0, 0, 0.35));
			padding-top: calc(var(--space-2) + env(safe-area-inset-top));
			--rail-pad-bottom: calc(var(--space-2) + env(safe-area-inset-bottom));
			padding-left: calc(var(--space-2) + env(safe-area-inset-left));
			transform: translateX(-100%);
			transition: transform 200ms var(--ease-out, ease);
		}
		.rail-host.open :global(.rail) {
			transform: translateX(0);
		}
		.fab {
			display: grid;
			place-items: center;
			position: fixed;
			right: calc(var(--space-4) + env(safe-area-inset-right));
			bottom: calc(var(--space-4) + env(safe-area-inset-bottom));
			z-index: 90;
			width: 56px;
			height: 56px;
			border: none;
			border-radius: var(--radius-lg, 16px);
			background: var(--color-primary);
			color: var(--color-primary-contrast, #fff);
			box-shadow: var(--shadow-3, 0 4px 16px rgba(0, 0, 0, 0.3));
			cursor: pointer;
		}
		.fab:active {
			transform: scale(0.94);
		}
	}
</style>
