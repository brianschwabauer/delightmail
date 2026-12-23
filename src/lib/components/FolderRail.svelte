<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { List, ListItem } from '@delightstack/components';
	import Icon, { type IconName } from './Icon.svelte';
	import PasskeyPrompt from './PasskeyPrompt.svelte';
	import type { AuthClient } from '@delightstack/auth/client';
	import { useScope } from '#lib/mail/scope.svelte.ts';
	import { useFocus } from '#lib/mail/focus.svelte.ts';
	import { useKeyboard } from '#lib/keyboard/keyboard.svelte.ts';
	import { accountColor, accountDetails } from '#lib/mail/account-color.ts';
	import { useMailboxes } from '#lib/mail/mailboxes.svelte.ts';
	import { canAdmin } from '#lib/teams.ts';
	import { asSeenBy } from '#lib/mail/team-state.ts';
	import type { Thread } from '#lib/schema.ts';

	interface Props {
		view: string;
		auth: AuthClient;
		/** Called when the user picks anything in the rail — the mobile layout
		 *  hosts the rail in a drawer and closes it on selection (no-op on desktop). */
		onNavigate?: () => void;
	}
	const { view, auth, onNavigate }: Props = $props();

	const scope = useScope();
	const focus = useFocus();
	const kb = useKeyboard();

	/** Sign out, first telling the service worker to drop this device's cached
	 * private mail so it can't be served to the next user who signs in. */
	async function signOut() {
		try {
			const reg = await navigator.serviceWorker?.ready;
			reg?.active?.postMessage({ type: 'clear-caches' });
		} catch {
			/* SW not controlling this page — nothing cached to clear */
		}
		await auth.signOut();
		window.location.href = '/signin';
	}

	const ALL_FOLDERS: Array<{ id: string; label: string; icon: IconName }> = [
		{ id: 'inbox', label: 'Inbox', icon: 'inbox' },
		{ id: 'notifications', label: 'Notifications', icon: 'bell' },
		{ id: 'pitches', label: 'Pitches', icon: 'megaphone' },
		{ id: 'filtered', label: 'AI Filtered', icon: 'sparkles' },
		{ id: 'starred', label: 'Starred', icon: 'star' },
		{ id: 'snoozed', label: 'Snoozed', icon: 'clock' },
		{ id: 'outbox', label: 'Outbox', icon: 'outbox' },
		{ id: 'scheduled', label: 'Scheduled', icon: 'send' },
		{ id: 'archive', label: 'Archive', icon: 'archive' },
		{ id: 'sent', label: 'Sent', icon: 'send' },
		{ id: 'drafts', label: 'Drafts', icon: 'pencil' },
		{ id: 'spam', label: 'Spam', icon: 'ban' },
		{ id: 'trash', label: 'Trash', icon: 'trash' },
	];
	// The long tail stays behind "View more" until asked for — reveal is one-way
	// (a refresh re-hides; no "view less" clutter). Deep-linking straight into a
	// hidden folder reveals the group so the active row is actually visible.
	const HIDDEN_BY_DEFAULT = new Set(['sent', 'drafts', 'spam', 'trash']);
	let showAll = $state(HIDDEN_BY_DEFAULT.has(view));
	const FOLDERS = $derived(
		(showAll ? ALL_FOLDERS : ALL_FOLDERS.filter((f) => !HIDDEN_BY_DEFAULT.has(f.id))).filter(
			// Outbox and Scheduled are there while something is waiting in them.
			(f) =>
				f.id === view ||
				((f.id !== 'scheduled' || anyScheduled) && (f.id !== 'outbox' || unsentCount > 0)),
		),
	);
	$effect(() => {
		if (HIDDEN_BY_DEFAULT.has(view)) untrack(() => (showAll = true));
	});

	const mailboxes = useMailboxes();

	// Live account lists drive the per-account scope switcher — every mailbox's,
	// so team accounts sit beside the user's own.
	const accountLists = mailboxes.all.map((mb) => ({
		mb,
		accounts: mb.db.list('account', { limit: 20 }),
		// Every address the user sends/receives as — thread rows use it to leave the
		// user out of the participant label (a row should name the other people).
		identities: mb.db.list('identity', { limit: 50 }),
		// Unread inbox count (live). Kept cheap — a where-filtered search.
		inboxUnread: mb.db.list('thread', { where: { folder: { eq: 'inbox' } }, limit: 200 }),
		scheduled: mb.db.list('thread', { where: { scheduled_at: { gt: 0 } }, limit: 1 }),
		unsent: mb.db.list('thread', { where: { outbox_at: { gt: 0 } }, limit: 100 }),
	}));
	const unsentCount = $derived(accountLists.reduce((n, l) => n + l.unsent.items.length, 0));
	const anyScheduled = $derived(accountLists.some((l) => l.scheduled.items.length > 0));

	// In a team, unread is per member (see team-state.ts).
	const unreadCount = $derived(
		accountLists.reduce(
			(n, l) =>
				n +
				l.inboxUnread.items.filter(
					(t) =>
						mailboxes.inMyInbox(l.mb, t as Thread) &&
						asSeenBy(t as Thread, l.mb.kind === 'team', mailboxes.me).unread_count > 0,
				).length,
			0,
		),
	);

	/** Per team: how many inbox conversations are mine, and how many nobody has. */
	const queueCounts = $derived(
		Object.fromEntries(
			accountLists
				.filter((l) => l.mb.kind === 'team')
				.map((l) => {
					const inbox = l.inboxUnread.items as Thread[];
					return [
						l.mb.org_id,
						{
							mine: inbox.filter((t) => t.assignee_id === mailboxes.me).length,
							unassigned: inbox.filter((t) => !t.assignee_id).length,
						},
					];
				}),
		) as Record<string, { mine: number; unassigned: number }>,
	);

	// Feed the live account lists into the scope switcher so Ctrl+1..9 maps to them.
	$effect(() => {
		const rows = accountLists.flatMap(({ mb, accounts }) => {
			mailboxes.noteAccounts(mb, accounts.items.map((a) => String(a.id)));
			return accounts.items.map((a) => ({
				id: String(a.id),
				label: (a.display_name || a.email) as string,
				kind: a.kind as string | undefined,
				color: accountColor(String(a.id), a.color),
				org_id: mb.org_id,
			}));
		});
		const details = accountDetails(rows);
		scope.accounts = rows.map(({ kind: _kind, ...a }) => ({ ...a, detail: details.get(a.id) }));
		const all_accounts = accountLists.flatMap((l) => l.accounts.items);
		// A cf_domain account's `email` holds the bare domain (see schema), so every
		// address at it is the user's; other kinds hold a single address.
		scope.selfDomains = all_accounts
			.filter((a) => a.kind === 'cf_domain')
			.map((a) => String(a.email ?? ''))
			.filter(Boolean);
		scope.selfEmails = [
			...all_accounts.filter((a) => a.kind !== 'cf_domain').map((a) => String(a.email ?? '')),
			...accountLists.flatMap((l) => l.identities.items.map((i) => String(i.email ?? ''))),
		].filter(Boolean);
	});

	/** The user's own accounts, then each team's under its name. */
	const accountGroups = $derived(
		mailboxes.all.map((mb) => ({
			mb,
			accounts: scope.accounts.filter((a) => a.org_id === mb.org_id),
		})),
	);

	// --- keyboard folder navigation (yazi's leftmost / "parent" column) ---
	// Arrowing through the rail opens each folder as it lands, so the highlighted
	// folder IS the open folder — the ListItem `active` state is the only cue, and
	// there's no separate focus outline to reconcile. Moves loop past either end.
	let hi = $state(0);
	// Keep the cursor synced to whatever folder is actually open (route changes,
	// entering the pane, `g i`, a click, …).
	$effect(() => {
		const i = FOLDERS.findIndex((f) => f.id === view);
		if (i >= 0) untrack(() => (hi = i));
	});
	function moveHi(delta: number) {
		const n = FOLDERS.length;
		hi = (((hi + delta) % n) + n) % n; // wrap past the first/last folder
		void goto(`/mail/${FOLDERS[hi].id}`);
	}
	function jumpHi(index: number) {
		hi = Math.min(FOLDERS.length - 1, Math.max(0, index));
		void goto(`/mail/${FOLDERS[hi].id}`);
	}
	function openFolder(id: string) {
		void goto(`/mail/${id}`);
		focus.set('list');
	}

	const inFolders = () => focus.is('folders');
	onMount(() => {
		kb.pushContext('folders');
		const off = kb.registerAll([
			{ keys: 'j', description: 'Next folder', group: 'Folders', context: 'folders', when: inFolders, handler: () => moveHi(1) },
			{ keys: 'k', description: 'Previous folder', group: 'Folders', context: 'folders', when: inFolders, handler: () => moveHi(-1) },
			{ keys: 'ArrowDown', description: 'Next folder', group: 'Folders', context: 'folders', when: inFolders, handler: () => moveHi(1) },
			{ keys: 'ArrowUp', description: 'Previous folder', group: 'Folders', context: 'folders', when: inFolders, handler: () => moveHi(-1) },
			{ keys: 'Home', description: 'First folder', group: 'Folders', context: 'folders', when: inFolders, handler: () => jumpHi(0) },
			{ keys: 'End', description: 'Last folder', group: 'Folders', context: 'folders', when: inFolders, handler: () => jumpHi(FOLDERS.length - 1) },
			{ keys: 'l', description: 'Open folder → list', group: 'Folders', context: 'folders', when: inFolders, handler: () => openFolder(FOLDERS[hi].id) },
			{ keys: 'ArrowRight', description: 'Open folder → list', group: 'Folders', context: 'folders', when: inFolders, handler: () => openFolder(FOLDERS[hi].id) },
			{ keys: 'Enter', description: 'Open folder → list', group: 'Folders', context: 'folders', when: inFolders, handler: () => openFolder(FOLDERS[hi].id) },
		]);
		return () => {
			off();
			kb.popContext('folders');
		};
	});
</script>

<!-- A team's queue views. The count is inbox conversations, so it shrinks as
     the team archives. -->
{#snippet teamRow(value: string, icon: IconName, label: string, count: number | undefined)}
	<ListItem
		active={scope.current === value}
		onclick={() => {
			scope.set(value);
			onNavigate?.();
		}}>
		<span class="glyph"><Icon name={icon} size={17} /></span>
		<span class="label">{label}</span>
		{#if count}<span class="tally">{count}</span>{/if}
	</ListItem>
{/snippet}

{#snippet accountRow(a: (typeof scope.accounts)[number])}
	<ListItem
		active={scope.current === a.id}
		onclick={() => {
			scope.set(a.id);
			onNavigate?.();
		}}>
		<span class="dot" style:background={a.color}></span>
		<span class="label">{a.label}</span>
		{#if a.detail}<span class="detail">{a.detail}</span>{/if}
	</ListItem>
{/snippet}

<nav
	class="rail quiet-scroll"
	class:focused={focus.is('folders')}
	aria-label="Folders"
	onmousedowncapture={() => focus.set('folders')}>
	<div class="brand">
		<span class="brand-mark" aria-hidden="true"><Icon name="send" size={15} /></span>
		DelightMail
	</div>

	<List type="button" dense class="rail-list">
		{#each FOLDERS as f (f.id)}
			<ListItem
				href="/mail/{f.id}"
				active={view === f.id}
				onclick={() => {
					focus.set('list');
					onNavigate?.();
				}}>
				<span class="glyph"><Icon name={f.icon} size={17} /></span>
				<span class="label">{f.label}</span>
				{#if f.id === 'inbox' && unreadCount > 0}
					<span class="count">{unreadCount}</span>
				{:else if f.id === 'outbox' && unsentCount > 0}
					<span class="count unsent">{unsentCount}</span>
				{/if}
			</ListItem>
		{/each}
		{#if !showAll}
			<ListItem class="quiet" onclick={() => (showAll = true)}>
				<span class="glyph"><Icon name="chevron-down" size={17} /></span>
				<span class="label">View more</span>
			</ListItem>
		{/if}
	</List>

	<div class="section">Accounts</div>
	<List type="button" dense class="rail-list">
		<ListItem
			active={scope.current === 'all'}
			onclick={() => {
				scope.set('all');
				onNavigate?.();
			}}>
			<span class="dot all" aria-hidden="true"></span>
			<span class="label">All accounts</span>
		</ListItem>
		{#each accountGroups[0]?.accounts ?? [] as a (a.id)}
			{@render accountRow(a)}
		{/each}
	</List>

	{#each accountGroups.slice(1) as group (group.mb.org_id)}
		<div class="section">{group.mb.name}</div>
		{@const org = group.mb.org_id}
		<List type="button" dense class="rail-list">
			{#if group.accounts.length}
				{@render teamRow(`org:${org}`, 'users', 'Everything', undefined)}
				{@render teamRow(`org:${org}:mine`, 'user', 'Assigned to me', queueCounts[org]?.mine)}
				{@render teamRow(`org:${org}:unassigned`, 'circle-dashed', 'Unassigned', queueCounts[org]?.unassigned)}
			{/if}
			{#if group.accounts.length > 1}
				{#each group.accounts as a (a.id)}
					{@render accountRow(a)}
				{/each}
			{/if}
			{#if !group.accounts.length && canAdmin(group.mb.permission)}
				<ListItem
					href="/settings/teams/{encodeURIComponent(group.mb.org_id)}"
					class="quiet"
					onclick={() => onNavigate?.()}>
					<span class="glyph"><Icon name="plus" size={17} /></span>
					<span class="label">Connect an account</span>
				</ListItem>
			{/if}
		</List>
	{/each}

	<div class="spacer"></div>
	<div class="foot">
		<PasskeyPrompt {auth} />
		<List type="button" dense class="rail-list">
			<ListItem href="/settings/accounts" class="quiet" onclick={() => onNavigate?.()}>
				<span class="glyph"><Icon name="settings" size={17} /></span><span class="label">Settings</span>
			</ListItem>
			<ListItem class="quiet" onclick={signOut}>
				<span class="glyph"><Icon name="log-out" size={17} /></span><span class="label">Sign out</span>
			</ListItem>
		</List>
	</div>
</nav>

<style>
	.rail {
		position: relative;
		display: flex;
		flex-direction: column;
		gap: 1px;
		padding: var(--space-2);
		padding-bottom: var(--rail-pad-bottom, var(--space-2));
		/* A whisper of brand in the rail so the three panes stop being gray
		   triplets — the list stays neutral, the reader stays paper. */
		--rail-bg: color-mix(in oklab, var(--color-primary) 6%, var(--color-bg-2));
		background: var(--rail-bg);
		border-right: 1px solid var(--color-border);
		overflow-y: auto;
	}
	.rail.focused {
		--rail-bg: var(--dm-focus-tint);
	}
	.rail.focused::before {
		content: '';
		position: absolute;
		inset: 0 0 auto 0;
		height: 2px;
		background: var(--color-primary);
	}
	.brand {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		font-weight: var(--font-weight-bold, 800);
		letter-spacing: -0.02em;
		padding: var(--space-2) var(--space-2) var(--space-3);
		font-size: var(--font-size-2);
	}
	.brand-mark {
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: var(--radius-md);
		color: var(--color-primary);
		background: var(--dm-accent-soft);
	}
	/* The rail's folder/account/footer lists are delightstack <List>s. Tighten
	   their spacing to the rail and lay each row's content out as an icon + label
	   (+ optional count) row. Children live in this component's scope, so these
	   class rules reach into the ListItem slots; the ListItem chrome (hover,
	   active, ripple) is styled globally below. */
	:global(.rail-list) {
		font-size: var(--font-size-0);
	}
	:global(.rail-list .list-item) {
		min-height: 0;
	}
	/* No hairline between rows: the rail is a short, scannable list and the
	   lines only added noise. */
	:global(.rail-list .list-item::after) {
		content: none;
	}
	:global(.rail-list .list-item > a),
	:global(.rail-list .list-item > button) {
		gap: var(--space-2);
		padding: 7px var(--space-2);
		border-radius: var(--radius-md);
		/* Native <button> defaults to text-align:center, which the flex-filled
		   label inherits — force left so accounts + Sign out read left-aligned. */
		justify-content: flex-start;
		text-align: left;
	}
	/* Active row: lean on delightstack's own ListItem `active` highlight (a soft
	   neutral fill); we only add a little weight so the open folder reads clearly.
	   No competing background of our own (that was the "two backgrounds" look). */
	:global(.rail-list .list-item.active > a),
	:global(.rail-list .list-item.active > button) {
		font-weight: var(--font-weight-semibold, 600);
	}
	:global(.rail-list .list-item.quiet) {
		color: var(--color-text-disabled);
	}
	.glyph {
		display: grid;
		place-items: center;
		width: 1.25em;
		color: var(--color-text-muted, var(--color-text-disabled));
		flex-shrink: 0;
	}
	:global(.rail-list .list-item.active) .glyph {
		color: inherit;
	}
	.label {
		flex: 1;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.detail {
		flex-shrink: 0;
		font-size: var(--font-size-00);
		font-variant-numeric: tabular-nums;
		color: var(--color-text-disabled);
		background: var(--color-bg-3);
		padding: 0 6px;
		border-radius: var(--radius-cap, 99px);
	}
	.tally {
		font-variant-numeric: tabular-nums;
		font-size: var(--font-size-00);
		color: var(--color-text-disabled);
	}
	.count {
		font-variant-numeric: tabular-nums;
		font-size: var(--font-size-00);
		font-weight: var(--font-weight-semibold, 600);
		color: var(--color-primary);
		background: var(--dm-accent-soft);
		padding: 0 7px;
		border-radius: var(--radius-cap, 99px);
	}
	.count.unsent {
		color: var(--color-error);
		background: oklch(from var(--color-error) l c h / 0.14);
	}
	.section {
		margin-top: var(--space-3);
		padding: 0 var(--space-2) 4px;
		font-size: var(--font-size-00);
		text-transform: uppercase;
		letter-spacing: 0.08em;
		color: var(--color-text-disabled);
	}
	.dot {
		width: 9px;
		height: 9px;
		border-radius: 50%;
		flex-shrink: 0;
	}
	.dot.all {
		background: linear-gradient(135deg, var(--dm-account-a), var(--dm-account-b));
	}
	.spacer {
		flex: 1;
		min-height: var(--space-4);
	}
	/* Settings stays in reach on a short window: the folders scroll away under it. */
	.foot {
		position: sticky;
		z-index: 1;
		bottom: 0;
		/* Its own box around the list's margins, which the rows would show through. */
		display: flow-root;
		background: var(--rail-bg);
		&::before,
		&::after {
			content: '';
			position: absolute;
			inset-inline: 0;
			pointer-events: none;
		}
		/* Rows fade out just above it, and don't show again in the padding below. */
		&::before {
			bottom: 100%;
			height: var(--space-4);
			background: linear-gradient(
				to top,
				oklch(from var(--rail-bg) l c h / 1) 0%,
				oklch(from var(--rail-bg) l c h / 0.98) 8.3%,
				oklch(from var(--rail-bg) l c h / 0.926) 16.7%,
				oklch(from var(--rail-bg) l c h / 0.844) 25%,
				oklch(from var(--rail-bg) l c h / 0.741) 33.3%,
				oklch(from var(--rail-bg) l c h / 0.624) 41.7%,
				oklch(from var(--rail-bg) l c h / 0.5) 50%,
				oklch(from var(--rail-bg) l c h / 0.376) 58.3%,
				oklch(from var(--rail-bg) l c h / 0.259) 66.7%,
				oklch(from var(--rail-bg) l c h / 0.156) 75%,
				oklch(from var(--rail-bg) l c h / 0.074) 83.3%,
				oklch(from var(--rail-bg) l c h / 0.02) 91.7%,
				oklch(from var(--rail-bg) l c h / 0) 100%
			);
		}
		&::after {
			/* Overlaps by a pixel, or a hairline shows between the two. */
			top: calc(100% - 1px);
			height: calc(var(--rail-pad-bottom, var(--space-2)) + 1px);
			background: var(--rail-bg);
		}
		/* A phone on its side has no height to spare for it. */
		@media (max-height: 480px) {
			position: static;
		}
	}
</style>
