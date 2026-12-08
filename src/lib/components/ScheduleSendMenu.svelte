<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { Button, Calendar, Input, Popover } from '@delightstack/components';
	import { portal } from '@delightstack/components/actions';
	import Icon from './Icon.svelte';
	import { fmtWake } from '#lib/mail/snooze.ts';
	import {
		scheduleOptions,
		nextBusinessMorning,
		businessMorningLabel,
		fmtSendTime,
		type ScheduleOption,
	} from '#lib/mail/schedule-send.ts';

	interface Props {
		onPick: (at: number) => void;
		onClose: () => void;
		/** The button it was opened from: the menu hangs off it as a popover.
		 *  Without one (the keyboard shortcut) it opens centered. */
		anchor?: HTMLElement;
		/** Which side of the anchor it opens on (it flips when there's no room). */
		placement?: 'top-start' | 'top-end' | 'bottom-start' | 'bottom-end';
	}
	const { onPick, onClose, anchor, placement = 'bottom-end' }: Props = $props();

	// As a popover, a click outside closes it (the popover clears `opened`).
	let opened = $state(true);
	$effect(() => {
		if (!opened) onClose();
	});

	// Computed once per open: the menu is short-lived, so the times can't drift.
	const now = new Date();
	const default_at = nextBusinessMorning(now);
	const options: ScheduleOption[] = scheduleOptions(now);
	// A preset landing on the default's exact time (late at night "Later today"
	// and "Tomorrow morning" both mean 8:00 tomorrow) isn't listed twice. Its
	// key still works, so muscle memory never misfires.
	const shown = options.filter((o) => o.at !== default_at);

	// --- pick a date & time ---
	let custom = $state(false);
	let day = $state(new Date(default_at));
	let time = $state('08:00');
	const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	const custom_at = $derived.by(() => {
		const [h, m] = time.split(':').map(Number);
		if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
		const d = new Date(day);
		d.setHours(h, m, 0, 0);
		return d.getTime();
	});
	const custom_ok = $derived(custom_at !== null && custom_at > Date.now() + 60_000);
	let panelEl = $state<HTMLElement>();

	async function openCustom() {
		custom = true;
		await tick();
		panelEl?.querySelector<HTMLElement>('input[type="time"]')?.focus();
	}
	function pickCustom() {
		if (custom_ok && custom_at !== null) onPick(custom_at);
	}

	function handleKey(e: KeyboardEvent) {
		if (e.ctrlKey || e.metaKey || e.altKey) return;
		if (e.key === 'Escape') {
			e.preventDefault();
			e.stopImmediatePropagation();
			if (custom) custom = false;
			else onClose();
			return;
		}
		// The date and time fields take their own keys; Enter schedules.
		if (custom) {
			if (e.key === 'Enter' && !(e.target as HTMLElement | null)?.closest?.('button')) {
				e.preventDefault();
				e.stopImmediatePropagation();
				pickCustom();
			}
			return;
		}
		e.preventDefault();
		e.stopImmediatePropagation();
		if (e.key === 'Enter') return onPick(default_at);
		if (e.key === '5') return void openCustom();
		const opt = options.find((o) => o.key === e.key);
		if (opt) onPick(opt.at);
		// Anything else: the menu owns the keyboard while open — nothing reaches
		// the editor underneath.
	}

	onMount(() => {
		const before = document.activeElement as HTMLElement | null;
		// Capture phase, ahead of the composer's and the layout's own handlers.
		window.addEventListener('keydown', handleKey, { capture: true });
		return () => {
			window.removeEventListener('keydown', handleKey, { capture: true });
			if (before?.isConnected) before.focus();
		};
	});
</script>

{#if anchor}
	<Popover
		ref_element={anchor}
		bind:opened
		{placement}
		arrow={false}
		close_on_escape_key={false}
		disable_initial_focus
		radius="var(--radius-lg, 12px)"
		class="menu-pop">
		{@render panel()}
	</Popover>
{:else}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div class="backdrop" use:portal={'body'} onclick={onClose}>
		{@render panel()}
	</div>
{/if}

{#snippet panel()}
	<!-- svelte-ignore a11y_click_events_have_key_events -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		class="panel"
		class:anchored={!!anchor}
		role={custom ? 'dialog' : 'menu'}
		tabindex="-1"
		aria-label="Schedule send"
		bind:this={panelEl}
		onclick={(e) => e.stopPropagation()}>
		<header>
			{#if custom}
				<button class="back" onclick={() => (custom = false)} aria-label="Back">
					<Icon name="chevron-left" size={15} />
				</button>
			{:else}
				<Icon name="clock" size={15} />
			{/if}
			<span class="title">Schedule send</span>
			<kbd class="esc">Esc</kbd>
		</header>
		{#if !custom}
			<button class="row" role="menuitem" onclick={() => onPick(default_at)}>
				<kbd>↵</kbd>
				<span class="label">{businessMorningLabel(default_at, now)}</span>
				<span class="wake">{fmtWake(default_at, now)}</span>
			</button>
			{#each shown as o (o.key)}
				<button class="row" role="menuitem" onclick={() => onPick(o.at)}>
					<kbd>{o.key}</kbd>
					<span class="label">{o.label}</span>
					<span class="wake">{fmtWake(o.at, now)}</span>
				</button>
			{/each}
			<button class="row" role="menuitem" onclick={openCustom}>
				<kbd>5</kbd>
				<span class="label">Pick date & time…</span>
				<span class="wake"><Icon name="calendar" size={14} /></span>
			</button>
		{:else}
			<div class="custom">
				<Calendar
					dense
					value={day}
					min={today}
					onselect={({ value }) => {
						if (value instanceof Date) day = value;
					}} />
				<div class="when">
					<Input type="time" label="Time" bind:value={time} dense />
					<Button accent size="0" disabled={!custom_ok} onclick={pickCustom}>Schedule</Button>
				</div>
				<p class="summary" class:bad={!custom_ok}>
					{custom_ok && custom_at !== null ? fmtSendTime(custom_at, now) : 'Pick a time in the future'}
				</p>
			</div>
		{/if}
	</div>
{/snippet}

<style>
	/* Like the snooze chord menu: no entrance animation — it appears fully
	   formed and vanishes the instant a choice resolves it. Above the compose
	   modal (it opens from there) and its popovers, below toasts. */
	.backdrop {
		position: fixed;
		inset: 0;
		/* Above popovers too: a recipient field's suggestions stay open under it. */
		z-index: calc(var(--layer-popover, 500) + 50);
		display: grid;
		place-items: center;
		background: color-mix(in oklab, black 25%, transparent);
	}
	.panel {
		--radius: var(--radius-lg, 12px);
		--inset: var(--space-2);
		min-width: 320px;
		max-width: calc(100vw - 32px);
		padding: var(--inset);
		border: 1px solid var(--color-border);
		border-radius: var(--radius);
		background: var(--color-bg-1);
		box-shadow: var(--shadow-xl, 0 8px 32px rgb(0 0 0 / 0.35));
	}
	@supports (corner-shape: squircle) {
		.panel {
			corner-shape: squircle;
			border-radius: calc(var(--radius) * 2);
		}
	}
	/* As a popover the popover is the surface (same radius, so the rows stay
	   concentric with it); the panel only lays out what's inside. */
	.panel.anchored {
		max-width: none;
		border: none;
		background: none;
		box-shadow: none;
	}
	:global(.popover.menu-pop > .content) {
		padding: 0;
	}
	header {
		display: flex;
		align-items: center;
		gap: var(--space-2);
		padding: var(--space-1) var(--space-2) var(--space-2);
		color: var(--color-text-muted, var(--color-text-disabled));
		font-size: var(--font-size-0);
	}
	.title {
		flex: 1;
		font-weight: var(--font-weight-medium, 500);
	}
	.back {
		display: grid;
		place-items: center;
		margin: -4px;
		padding: 4px;
		border: none;
		border-radius: var(--radius-sm, 4px);
		background: none;
		color: inherit;
		cursor: pointer;
		&:hover {
			background: var(--color-bg-2);
		}
	}
	.row {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		width: 100%;
		padding: 7px var(--space-2);
		border: none;
		border-radius: calc(var(--radius) - var(--inset));
		background: none;
		color: var(--color-text);
		font: inherit;
		font-size: var(--font-size-0);
		text-align: left;
		cursor: pointer;
		transition: background-color 250ms;
		&:hover {
			background: var(--color-bg-2);
			transition: none;
		}
		.label {
			flex: 1;
		}
	}
	.wake {
		display: inline-flex;
		color: var(--color-text-disabled);
		font-size: var(--font-size-00);
		font-variant-numeric: tabular-nums;
	}
	kbd {
		display: inline-grid;
		place-items: center;
		min-width: 20px;
		height: 20px;
		padding: 0 5px;
		font-family: var(--font-mono);
		font-size: 0.78em;
		background: var(--color-bg-2);
		border: 1px solid var(--color-border);
		border-radius: var(--radius-sm, 4px);
	}
	.esc {
		opacity: 0.7;
	}
	.custom {
		display: grid;
		gap: var(--space-2);
		padding: 0 var(--space-1) var(--space-1);
	}
	.when {
		display: flex;
		align-items: end;
		gap: var(--space-2);
		& > :global(:first-child) {
			flex: 1;
		}
	}
	.summary {
		margin: 0;
		color: var(--color-text-muted, var(--color-text-disabled));
		font-size: var(--font-size-00);
		font-variant-numeric: tabular-nums;
		&.bad {
			color: var(--color-error);
		}
	}
</style>
