<script lang="ts">
	import type { AuthClient } from '@delightstack/auth/client';
	import type { WebsocketClient } from '@delightstack/websocket/client';
	import { onMount, untrack } from 'svelte';
	import { Popover } from '@delightstack/components';
	import { ripple } from '@delightstack/utilities';
	import { useFocus } from '#lib/mail/focus.svelte.ts';
	import { connectionState } from '#lib/mail/connection.svelte.ts';
	import { useMailboxes } from '#lib/mail/mailboxes.svelte.ts';
	import type { Mailbox } from '#lib/clients.ts';

	interface Props {
		auth: AuthClient;
		ws: WebsocketClient;
	}
	const { ws }: Props = $props();

	const connection = connectionState(() => ws);
	const focus = useFocus();
	const PANES = ['folders', 'list', 'reading'] as const;
	const paneLabel = $derived(
		focus.is('folders') ? 'Folders' : focus.is('reading') ? 'Reading' : 'List',
	);

	// --- Account health: is every account's mail actually arriving? ---
	// Each account's sync engine reports when it last finished a sync, whether
	// Gmail push is on, and whether its job queue is moving. Given how mail has
	// gone missing before (a wedged engine looks "live"), a stale account turns
	// this red instead of failing silently.
	interface Report {
		kind: string | null;
		last_synced_at: number | null;
		push: boolean;
		push_expires_at: number | null;
		next_job_at: number | null;
	}
	type Level = 'ok' | 'quiet' | 'warn' | 'bad';
	interface Row {
		id: string;
		email: string;
		level: Level;
		text: string;
	}
	/** The backstop syncs every 10 minutes even with push broken: 25 is two missed. */
	const STALE_MS = 25 * 60_000;
	/** A job this far past due means the engine's alarm stopped firing. */
	const STALLED_MS = 5 * 60_000;
	const CHECK_EVERY_MS = 2 * 60_000;

	const mailboxes = useMailboxes();
	const lists = mailboxes.all.map((mb) => ({ mb, accounts: mb.db.list('account', { limit: 50 }) }));
	type AccountRow = (typeof lists)[number]['accounts']['items'][number];
	let reports = $state<Record<string, Report>>({});
	let now = $state(Date.now());

	async function check() {
		now = Date.now();
		const next: Record<string, Report> = {};
		await Promise.all(
			lists.flatMap(({ mb, accounts }) =>
				accounts.items
					.filter((a) => a.kind === 'gmail')
					.map((a) => report(mb, String(a.id)).then((r) => r && (next[String(a.id)] = r))),
			),
		);
		reports = next;
	}
	async function report(mb: Mailbox, id: string): Promise<Report | null> {
		try {
			const res = await mb.fetch(`/api/accounts/${encodeURIComponent(id)}/health`);
			return res.ok ? ((await res.json()) as Report) : null;
		} catch {
			return null;
		}
	}
	onMount(() => {
		void check();
		const timer = setInterval(() => document.visibilityState === 'visible' && void check(), CHECK_EVERY_MS);
		const onVisible = () => document.visibilityState === 'visible' && void check();
		document.addEventListener('visibilitychange', onVisible);
		return () => {
			clearInterval(timer);
			document.removeEventListener('visibilitychange', onVisible);
			for (const { accounts } of lists) accounts.destroy();
		};
	});
	// A newly connected account gets checked without waiting for the next round.
	const gmailIds = $derived(
		lists
			.flatMap(({ accounts }) => accounts.items.filter((a) => a.kind === 'gmail'))
			.map((a) => String(a.id))
			.join(),
	);
	$effect(() => {
		if (gmailIds) untrack(() => void check());
	});

	function ago(at: number): string {
		const min = Math.round((now - at) / 60_000);
		if (min < 1) return 'just now';
		if (min < 60) return `${min} min ago`;
		const h = Math.round(min / 60);
		return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
	}
	function judge(a: AccountRow): Row {
		const row = (level: Level, text: string): Row => ({ id: String(a.id), email: a.email ?? '', level, text });
		if (a.status === 'paused') return row('quiet', 'Paused');
		if (a.status === 'error') return row('bad', a.status_detail ? `Error: ${a.status_detail}` : 'Sync error');
		if (a.status === 'connecting' || a.status === 'backfilling') return row('quiet', 'Importing mail');
		if (a.kind !== 'gmail') return row('ok', 'Receiving');
		const r = reports[String(a.id)];
		if (!r) return row('quiet', 'Checking…');
		if (r.next_job_at && now - r.next_job_at > STALLED_MS) {
			return row('bad', `Sync stalled since ${ago(r.next_job_at)}`);
		}
		if (!r.last_synced_at) return row('quiet', 'Waiting for its first sync');
		if (now - r.last_synced_at > STALE_MS) return row('bad', `Last synced ${ago(r.last_synced_at)}`);
		if (r.push && (!r.push_expires_at || r.push_expires_at < now)) {
			return row('warn', `Synced ${ago(r.last_synced_at)} · push off, checking every 10 min`);
		}
		return row('ok', `Synced ${ago(r.last_synced_at)}`);
	}
	const RANK: Record<Level, number> = { bad: 3, warn: 2, quiet: 1, ok: 0 };
	const rows = $derived(
		lists
			.flatMap(({ accounts }) => accounts.items)
			.map(judge)
			.sort((a, b) => RANK[b.level] - RANK[a.level]),
	);
	const worst = $derived(rows[0]);
	const summary = $derived.by(() => {
		if (!worst) return '';
		if (worst.level === 'bad' || worst.level === 'warn') {
			const others = rows.filter((r) => r.level === worst.level).length - 1;
			return `${worst.email}: ${worst.text}${others > 0 ? ` (+${others})` : ''}`;
		}
		return rows.length === 1 ? worst.text : `${rows.length} accounts syncing`;
	});
	let healthEl = $state<HTMLButtonElement>();
</script>

<footer class="statusbar">
	<span class="pill" class:offline={connection.offline} class:pending={connection.label === 'Connecting…'}>
		<span class="led" aria-hidden="true"></span>{connection.label}
	</span>
	{#if worst}
		<button
			type="button"
			class="health {worst.level}"
			bind:this={healthEl}
			aria-label="Account sync: {summary}"
			{@attach ripple({ opacity: 0.1 })}>
			<span class="led" aria-hidden="true"></span>{summary}
		</button>
		<Popover ref_element={healthEl} open_on_click placement="top-start" dense arrow={false}>
			<ul class="health-list">
				{#each rows as r (r.id)}
					<li class={r.level}>
						<span class="led" aria-hidden="true"></span>
						<span class="acct">{r.email}</span>
						<span class="state">{r.text}</span>
					</li>
				{/each}
			</ul>
			<a class="manage" href="/settings/accounts">Accounts settings</a>
		</Popover>
	{/if}
	<!-- A three-cell mini-map of the yazi panes — glanceable, wordless; the
	     filled cell is where the keyboard lives right now. -->
	<span class="pane" aria-label="Focused pane: {paneLabel}" title={paneLabel}>
		{#each PANES as p (p)}
			<span class="cell" class:on={focus.is(p)}></span>
		{/each}
	</span>
	<span class="hints">
		<span class="hk"><kbd>h</kbd><kbd>j</kbd><kbd>k</kbd><kbd>l</kbd> Move</span>
		<span class="hk"><kbd>x</kbd> Select</span>
		<span class="hk"><kbd>?</kbd> Help</span>
		<span class="hk"><kbd>Ctrl</kbd><kbd>K</kbd> Commands</span>
	</span>
</footer>

<style>
	.statusbar {
		height: 28px;
		display: flex;
		align-items: center;
		gap: var(--space-3);
		padding: 0 var(--space-3);
		background: var(--color-bg-2);
		border-top: 1px solid var(--color-border);
		font-size: var(--font-size-00);
		color: var(--color-text-disabled);
	}
	.pill {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--color-success, #1a7f4b);
		font-weight: var(--font-weight-semibold, 600);
	}
	.pill.offline {
		color: var(--color-warning, #b25d09);
	}
	.pill.pending {
		color: var(--color-text-disabled);
		font-weight: normal;
	}
	.led {
		width: 7px;
		height: 7px;
		border-radius: 50%;
		background: currentColor;
		box-shadow: 0 0 0 2px color-mix(in oklab, currentColor 25%, transparent);
	}
	/* Account health: green when every account synced recently, amber when push
	   is off (mail still arrives, late), red when an account has stopped. */
	.health {
		position: relative;
		overflow: hidden;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		max-width: 46ch;
		height: 22px;
		padding: 0 var(--space-2);
		border: none;
		border-left: 1px solid var(--color-border);
		border-radius: 0;
		background: none;
		color: var(--color-text-disabled);
		font: inherit;
		white-space: nowrap;
		text-overflow: ellipsis;
		cursor: pointer;
		transition: background-color 300ms;
		&:hover {
			background: var(--color-bg-3);
			transition: none;
		}
		&:active {
			background: oklch(from var(--color-bg-3) calc(l - 0.03) c h);
		}
	}
	.ok .led {
		color: var(--color-success, #1a7f4b);
	}
	.quiet .led {
		color: var(--color-text-disabled);
	}
	.warn {
		--_c: var(--color-warning, #b25d09);
	}
	.bad {
		--_c: var(--color-error, #c0362c);
	}
	.health:is(.warn, .bad) {
		color: var(--_c);
		font-weight: var(--font-weight-semibold, 600);
	}
	:is(.warn, .bad) .led {
		color: var(--_c);
	}
	.health-list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		grid-template-columns: auto auto 1fr;
		gap: var(--space-1) var(--space-2);
		align-items: center;
		font-size: var(--font-size-0);
		li {
			display: contents;
		}
		.acct {
			font-weight: var(--font-weight-medium, 500);
		}
		.state {
			color: var(--color-text-muted, var(--color-text-disabled));
		}
		:is(.warn, .bad) .state {
			color: var(--_c);
		}
	}
	.manage {
		display: inline-block;
		margin-top: var(--space-2);
		font-size: var(--font-size-00);
		color: var(--color-primary);
	}
	.pane {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		border-left: 1px solid var(--color-border);
		padding-left: var(--space-3);
	}
	.cell {
		width: 10px;
		height: 6px;
		border-radius: 2px;
		background: color-mix(in oklab, var(--color-text-disabled) 30%, transparent);
		transition: background var(--duration-fast, 120ms) var(--ease-out, ease);
	}
	.cell.on {
		background: var(--color-primary);
	}
	.hints {
		margin-left: auto;
		display: flex;
		gap: var(--space-3);
	}
	.hk {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		white-space: nowrap;
	}
	kbd {
		font-family: var(--font-mono);
		font-size: 0.92em;
		background: var(--color-bg-1);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm);
		padding: 0 4px;
		color: var(--color-text-muted, var(--color-text-disabled));
	}
	/* Mobile has no keyboard: the whole bar is shortcut hints + pane focus, so it
	   goes away entirely and the layout reclaims its 28px (mobile). The Live/
	   Offline signal is worth keeping — it moves into the list header instead. */
	@media (max-width: 767px) {
		.statusbar {
			display: none;
		}
	}
</style>
