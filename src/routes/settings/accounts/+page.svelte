<script lang="ts">
	import AccountsManager from '#lib/components/AccountsManager.svelte';

	const { data } = $props();
</script>

<svelte:head><title>Accounts · Settings</title></svelte:head>

<h2>Mail accounts</h2>
<p class="muted">Connect Gmail, a custom domain, or an IMAP mailbox.</p>

<AccountsManager mailbox={data.mailboxes[0]} />

<style>
	h2 {
		font-size: var(--font-size-3);
	}
	.muted {
		color: var(--color-text-disabled);
	}
</style>
