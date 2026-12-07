<script lang="ts">
	import { Button, Input, Callout } from '@delightstack/components';
	import { onMount } from 'svelte';

	const { data } = $props();
	const { auth } = $derived(data);

	// Arriving from a team invitation: the address is the invited one, and signing
	// in finishes on the invitation so joining is one more click.
	// svelte-ignore state_referenced_locally
	const invite = data.invite;
	let email = $state(data.email ?? '');
	const destination = invite ? `/invite/${encodeURIComponent(invite)}` : '/mail/inbox';
	let code = $state('');
	let stage = $state<'email' | 'code'>('email');
	let error = $state(data.error ?? '');
	let notice = $state('');
	let busy = $state(false);
	let passkeySupported = $state(false);
	// Local dev only: `POST /api/dev/signin` mints a session for OWNER_EMAIL with no
	// email round trip. The route exists only when the worker runs with DEV=true
	// (see scripts/dev.mjs); anywhere else it 404s and this button hides itself.
	let devSignin = $state(false);
	onMount(() => {
		const h = window.location.hostname;
		devSignin = h === 'localhost' || h === '127.0.0.1';
	});
	async function signInDev() {
		error = '';
		busy = true;
		try {
			const res = await fetch('/api/dev/signin', { method: 'POST' });
			if (res.status === 404) {
				devSignin = false;
				return;
			}
			if (!res.ok) throw new Error(((await res.json()) as { message?: string }).message);
			window.location.href = destination;
		} catch (err) {
			error = (err as Error).message || 'Dev sign-in failed.';
		} finally {
			busy = false;
		}
	}

	onMount(() => {
		passkeySupported = auth.passkey.isSupported();
		// Offer passkey autofill (conditional UI) if the browser supports it.
		auth.passkey.isAutofillSupported().then((ok) => {
			if (ok) {
				auth.signIn
					.passkey({ autofill: true })
					.then(() => (window.location.href = destination))
					.catch(() => {
						/* user dismissed autofill — ignore */
					});
			}
		});
	});

	async function requestLink(e: Event) {
		e.preventDefault();
		const addr = email.trim();
		if (!addr) return;
		error = '';
		notice = '';
		busy = true;
		try {
			// Covers first contact too: the server creates the account for an unknown
			// address as a side effect of this request, without issuing a session. The
			// link and code below are the only ways in — never sign the browser in here.
			if (invite) {
				// The invitation lets an invited address in on a closed instance; the
				// client helper only sends the email, so post it directly.
				const res = await fetch('/api/auth/signin/email/magic', {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ email: addr, invitation_id: invite }),
				});
				if (!res.ok) {
					throw new Error(
						((await res.json().catch(() => ({}))) as { message?: string }).message || '',
					);
				}
			} else {
				await auth.signIn.emailMagicLink({ email: addr });
			}
			stage = 'code';
			notice = `We emailed a sign-in link and code to ${addr}.`;
		} catch (err) {
			error =
				(err as { message?: string })?.message ||
				'Could not send a sign-in link. Check the email address and try again.';
		} finally {
			busy = false;
		}
	}

	async function verifyCode(e: Event) {
		e.preventDefault();
		if (!code.trim()) return;
		error = '';
		busy = true;
		try {
			await auth.signIn.emailCode({ email: email.trim(), code: code.trim() });
			window.location.href = destination;
		} catch (e) {
			error = (e as { message?: string })?.message || 'That code did not work.';
		} finally {
			busy = false;
		}
	}

	async function signInWithPasskey() {
		error = '';
		busy = true;
		try {
			await auth.signIn.passkey();
			window.location.href = destination;
		} catch (e) {
			error = (e as { message?: string })?.message || 'Passkey sign-in failed.';
		} finally {
			busy = false;
		}
	}
</script>

<svelte:head><title>Sign in · Mail</title></svelte:head>

<div class="auth-page">
	<div class="auth-card">
		<header>
			<h1 class="brand">DelightMail</h1>
			<p class="subtitle">A calm, fast, keyboard-first inbox.</p>
		</header>

		{#if error}<Callout error>{error}</Callout>{/if}
		{#if notice}<Callout>{notice}</Callout>{/if}

		{#if stage === 'email'}
			<form onsubmit={requestLink}>
				<Input
					label="Email"
					type="email"
					bind:value={email}
					required
					placeholder="you@example.com" />
				<Button type="submit" full_width disabled={busy}>
					{busy ? 'Sending…' : 'Email me a sign-in link'}
				</Button>
			</form>
		{:else}
			<form onsubmit={verifyCode}>
				<Input
					label="Sign-in code"
					bind:value={code}
					required
					placeholder="6-character code" />
				<Button type="submit" full_width disabled={busy}>
					{busy ? 'Verifying…' : 'Verify code'}
				</Button>
				<Button type="button" transparent onclick={() => (stage = 'email')}>
					Use a different email
				</Button>
			</form>
		{/if}

		{#if devSignin}
			<div class="divider"><span>local dev</span></div>
			<Button full_width transparent disabled={busy} onclick={signInDev}>
				Sign in instantly as the owner
			</Button>
		{/if}

		{#if passkeySupported}
			<div class="divider"><span>or</span></div>
			<Button full_width outline disabled={busy} onclick={signInWithPasskey}>
				Sign in with a passkey
			</Button>
		{/if}
	</div>
</div>

<style>
	/* Optically centred: a little more space below than above (≈ 40/60), since
	   a card at the true middle of an empty page reads as sitting low. */
	.auth-page {
		display: flex;
		flex-direction: column;
		align-items: center;
		min-height: 100dvh;
		padding: var(--space-5);
		&::before {
			content: '';
			flex: 2;
		}
		&::after {
			content: '';
			flex: 3;
		}
	}
	header {
		text-align: center;
		display: flex;
		flex-direction: column;
		gap: var(--space-2);
	}
	.auth-card {
		width: 100%;
		max-width: 380px;
		display: flex;
		flex-direction: column;
		gap: var(--space-4);
	}
	.brand {
		margin: 0;
		font-size: var(--font-size-5);
		font-weight: 800;
		letter-spacing: -0.03em;
		text-box: trim-both cap alphabetic;
	}
	.subtitle {
		color: var(--color-text-disabled);
		margin: 0;
	}
	form {
		display: flex;
		flex-direction: column;
		gap: var(--space-3);
	}
	.divider {
		display: flex;
		align-items: center;
		gap: var(--space-3);
		color: var(--color-text-disabled);
		font-size: var(--font-size-0);
	}
	.divider::before,
	.divider::after {
		content: '';
		flex: 1;
		height: 1px;
		background: var(--color-border);
	}
</style>
