<script lang="ts">
	import { page } from '$app/state';
	import { List, ListItem } from '@delightstack/components';
	import Icon from '#lib/components/Icon.svelte';

	const { children } = $props();

	const TABS = [
		{ id: 'accounts', label: 'Accounts' },
		{ id: 'identities', label: 'Identities' },
		{ id: 'teams', label: 'Teams' },
		{ id: 'templates', label: 'Templates' },
		{ id: 'ai', label: 'AI Triage' },
		{ id: 'subscriptions', label: 'Subscriptions' },
		{ id: 'rules', label: 'Rules' },
		{ id: 'keyboard', label: 'Keyboard' },
		{ id: 'appearance', label: 'Appearance' },
	];
	const current = $derived(page.url.pathname.split('/')[2] ?? 'accounts');

	let nav_el = $state<HTMLElement>();
	let shown_before = false;
	// On a phone the pages are a strip that scrolls sideways: keep the open one in view.
	$effect(() => {
		void current;
		const strip = nav_el?.querySelector('.settings-nav');
		const active = strip?.querySelector('.list-item.active');
		if (!strip || !active || strip.scrollWidth <= strip.clientWidth) return;
		const strip_box = strip.getBoundingClientRect();
		const box = active.getBoundingClientRect();
		const smooth = shown_before && !matchMedia('(prefers-reduced-motion: reduce)').matches;
		shown_before = true;
		strip.scrollBy({
			left: box.left + box.width / 2 - (strip_box.left + strip_box.width / 2),
			behavior: smooth ? 'smooth' : 'instant',
		});
	});
</script>

<div class="settings">
	<aside>
		<a href="/mail/inbox" class="back"><Icon name="arrow-left" size={15} /> <span>Back to mail</span></a>
		<h1>Settings</h1>
		<nav bind:this={nav_el} aria-label="Settings">
			<List type="button" dense class="settings-nav">
				{#each TABS as t (t.id)}
					<ListItem href="/settings/{t.id}" active={current === t.id}>{t.label}</ListItem>
				{/each}
			</List>
		</nav>
	</aside>
	<main>{@render children()}</main>
</div>

<style>
	.settings {
		display: grid;
		grid-template-columns: 220px minmax(0, 1fr);
		min-height: 100dvh;
	}
	aside {
		padding: var(--space-4);
		border-right: 1px solid var(--color-border);
		background: var(--color-bg-2);
	}
	.back {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		font-size: var(--font-size-0);
		color: var(--color-text-disabled);
		text-decoration: none;
	}
	.back:hover {
		color: var(--color-text);
	}
	h1 {
		font-size: var(--font-size-3);
		font-weight: var(--font-weight-semibold, 600);
		letter-spacing: -0.01em;
		margin: var(--space-3) 0 var(--space-4);
	}
	:global(.settings-nav) {
		font-size: var(--font-size-0);
	}
	:global(.settings-nav .list-item) {
		min-height: 0;
	}
	:global(.settings-nav .list-item::after) {
		content: none;
	}
	:global(.settings-nav .list-item > a) {
		padding: 7px var(--space-3);
		border-radius: var(--radius-md);
		color: var(--color-text-muted, var(--color-text));
	}
	/* Active row uses delightstack's built-in ListItem `active` highlight; we only
	   un-mute the text + add weight (no separate background of our own). */
	:global(.settings-nav .list-item.active > a) {
		color: var(--color-text);
		font-weight: var(--font-weight-semibold, 600);
	}
	main {
		padding: var(--space-6) var(--space-8);
		max-width: 760px;
	}
	/* Phones: the sidebar becomes a header, with the pages in a strip under it. */
	@media (max-width: 767px) {
		.settings {
			grid-template-columns: minmax(0, 1fr);
			grid-template-rows: auto 1fr;
		}
		aside {
			--edge-left: calc(var(--space-4) + env(safe-area-inset-left));
			--edge-right: calc(var(--space-4) + env(safe-area-inset-right));
			position: sticky;
			top: 0;
			z-index: 10;
			display: grid;
			grid-template-columns: auto minmax(0, 1fr);
			align-items: center;
			padding: calc(var(--space-2) + env(safe-area-inset-top)) 0 0;
			border-right: none;
			border-bottom: 1px solid var(--color-border);
		}
		.back {
			justify-content: center;
			width: 44px;
			height: 44px;
			/* The arrow, not its 44px target, lines up with the page below. */
			margin-left: calc(var(--edge-left) - 14px);
			& span {
				position: absolute;
				width: 1px;
				height: 1px;
				overflow: hidden;
				clip-path: inset(50%);
			}
		}
		h1 {
			margin: 0;
		}
		nav {
			grid-column: 1 / -1;
			min-width: 0;
		}
		nav :global(.settings-nav) {
			display: flex;
			overflow-x: auto;
			overscroll-behavior-x: contain;
			scrollbar-width: none;
			margin: 0;
			padding: var(--space-1) var(--edge-right) var(--space-2) var(--edge-left);
			/* The first label lines up with the page below; its highlight hangs out. */
			scroll-padding-inline: var(--space-4);
		}
		nav :global(.settings-nav .list-item) {
			flex: none;
			white-space: nowrap;
		}
		/* The library insets the first and last row of a list from its top and bottom. */
		nav :global(.settings-nav .list-item:is(:first-child, :last-child, *) > a) {
			--_hl-top: 0px;
			--_hl-bottom: 0px;
			padding: 10px var(--space-3);
		}
		main {
			padding: var(--space-4) calc(var(--space-4) + env(safe-area-inset-right))
				calc(var(--space-6) + env(safe-area-inset-bottom)) calc(var(--space-4) + env(safe-area-inset-left));
			/* A row gives way in its text, not in its buttons… */
			& :global(.button) {
				flex-shrink: 0;
			}
			/* …but a set of choices shares the width, however many there are. */
			& :global(.button-group) {
				width: 100%;
			}
			& :global(.button-group > .button) {
				flex: 1 1 auto;
				min-width: 0;
			}
			& :global(.button-group > .button > button) {
				flex: 1;
				justify-content: center;
				padding-inline: 0.25em;
				font-size: var(--font-size-0);
			}
		}
	}
</style>
