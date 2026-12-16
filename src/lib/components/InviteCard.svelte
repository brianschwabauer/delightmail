<script lang="ts" module>
	/** Parsed invites by attachment id: an attachment never changes. */
	const parsed = new Map<string, Promise<IcsEvent | null>>();
</script>

<script lang="ts">
	import { Button, ButtonGroup, toast } from '@delightstack/components';
	import Icon from './Icon.svelte';
	import { withOrg } from '#lib/mail/org-url.ts';
	import { useMailboxes } from '#lib/mail/mailboxes.svelte.ts';
	import { useScope } from '#lib/mail/scope.svelte.ts';
	import { resolveReplyIdentity, type IdentityLike } from '#lib/mail/identity.ts';
	import { textToDoc } from '#lib/mail/compose.ts';
	import {
		parseIcs,
		buildIcsReply,
		REPLY_PREFIX,
		type IcsEvent,
		type PartStat,
	} from '#lib/mail/ics.ts';
	import type { Identity, Message } from '#lib/schema.ts';

	/**
	 * A calendar invite attached to a message, shown as the event it describes
	 * (when, where, who's asking) with Yes / Maybe / No. Answering sends the
	 * standard calendar reply to the organizer, so their calendar records it.
	 */
	interface Props {
		attachmentId: string;
		/** The team mailbox holding it, if not the personal one. */
		org?: string;
		message: Message;
		/** The answer already sent from this conversation, if any. */
		answered: PartStat | null;
	}
	const { attachmentId, org, message, answered }: Props = $props();

	const mailboxes = useMailboxes();
	const scope = useScope();

	let event = $state<IcsEvent | null | undefined>(undefined);
	$effect(() => {
		const id = attachmentId;
		let promise = parsed.get(id);
		if (!promise) {
			promise = fetch(withOrg(`/api/attachments/${encodeURIComponent(id)}`, org))
				.then((r) => (r.ok ? r.text() : ''))
				.then((text) => (text ? parseIcs(text) : null))
				.catch(() => null);
			parsed.set(id, promise);
		}
		let current = true;
		void promise.then((e) => current && (event = e));
		return () => {
			current = false;
		};
	});

	const mine = $derived(new Set(scope.selfEmails.map((e) => e.toLowerCase())));
	const isMine = (email?: string) => !!email && mine.has(email.toLowerCase());
	/** Only a real invitation, to you, from someone else, can be answered. */
	const canAnswer = $derived(
		!!event &&
			!event.canceled &&
			(event.method === 'REQUEST' || !event.method) &&
			!!event.organizer &&
			!isMine(event.organizer.email) &&
			!message.is_outbound,
	);
	let sent = $state<PartStat | null>(null);
	const answer = $derived(sent ?? answered);
	let busy = $state(false);

	const LABEL: Record<PartStat, string> = { ACCEPTED: 'Yes', TENTATIVE: 'Maybe', DECLINED: 'No' };
	const VERB: Record<PartStat, string> = {
		ACCEPTED: 'accepted',
		TENTATIVE: 'tentatively accepted',
		DECLINED: 'declined',
	};

	const when = $derived.by(() => {
		if (!event) return '';
		const { start, all_day } = event;
		// An all-day event's end is the day after its last day.
		const end = event.end && all_day ? event.end - 86_400_000 : event.end;
		const fmt = new Intl.DateTimeFormat(
			undefined,
			all_day
				? { weekday: 'short', month: 'short', day: 'numeric' }
				: { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
		);
		return end && end > start ? fmt.formatRange(start, end) : fmt.format(start);
	});
	const month = $derived(event ? new Date(event.start).toLocaleDateString(undefined, { month: 'short' }) : '');
	const day = $derived(event ? new Date(event.start).getDate() : '');
	const locationUrl = $derived(event?.location && /^https?:\/\/\S+$/.test(event.location) ? event.location : null);

	async function respond(partstat: PartStat) {
		if (!event?.organizer || busy) return;
		busy = true;
		const mb = mailboxes.forThread(String(message.thread_id));
		try {
			// The whole row (the list's copy lacks addresses and Message-ID) and the
			// mailbox's identities, to answer from the address the invite went to.
			const full = mb.db.entity('message', String(message.id));
			await full.load();
			const m = (full.loaded ? full.value : message) as Message;
			const res = (await mb.db
				.list('identity', { limit: 50, sparse: false } as never)
				.load()) as unknown as { hits?: Array<{ document?: Identity }> };
			const rows = (res.hits ?? []).flatMap(({ document: i }) => (i?.email ? [i] : []));
			const identities: IdentityLike[] = rows.map((i) => ({
				id: String(i.id),
				email: i.email,
				account_id: String(i.account_id),
				is_default: i.is_default,
			}));
			const invited = event.attendees.find((a) => identities.some((i) => i.email.toLowerCase() === a.email.toLowerCase()));
			const identity =
				(invited && identities.find((i) => i.email.toLowerCase() === invited.email.toLowerCase())) ??
				resolveReplyIdentity(identities, {
					received_as: m.identity_email ?? m.headers_subset?.delivered_to ?? undefined,
					recipients: [...((m.to as Array<{ email?: string | null }>) ?? []), ...((m.cc as Array<{ email?: string | null }>) ?? [])].flatMap(
						(a) => (a.email ? [{ email: a.email }] : []),
					),
					account_id: m.account_id ? String(m.account_id) : undefined,
				});
			if (!identity) throw new Error('No address to answer from.');
			const name = rows.find((i) => String(i.id) === identity.id)?.name ?? invited?.name ?? undefined;

			const ics = buildIcsReply(event, { email: identity.email, name }, partstat);
			const form = new FormData();
			form.set('file', new File([ics], 'invite.ics', { type: 'text/calendar' }));
			const up = await mb.fetch('/api/attachments/upload', { method: 'POST', body: form });
			if (!up.ok) throw new Error('Could not attach the reply.');
			const { r2_key } = (await up.json()) as { r2_key: string };

			const who = name || identity.email;
			const send = await mb.fetch('/api/send', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					identity_id: identity.id,
					to: [{ email: event.organizer.email, name: event.organizer.name }],
					subject: `${REPLY_PREFIX[partstat]}: ${event.summary}`,
					doc: textToDoc(`${who} has ${VERB[partstat]} this invitation.`),
					in_reply_to: m.rfc822_message_id || undefined,
					references: [...(m.references ?? []), m.rfc822_message_id].filter(
						(r): r is string => typeof r === 'string' && r.length > 0,
					),
					thread_id: String(message.thread_id),
					attachments: [
						{ r2_key, filename: 'invite.ics', mime_type: 'text/calendar; method=REPLY', size: ics.length },
					],
				}),
			});
			if (!send.ok) {
				const err = (await send.json().catch(() => ({}))) as { message?: string };
				throw new Error(err.message || 'Could not send your answer.');
			}
			const { message_id } = (await send.json()) as { message_id?: string };
			const previous = sent;
			sent = partstat;
			toast(`Told ${event.organizer.name || event.organizer.email}: ${LABEL[partstat]}`, {
				action: message_id
					? { label: 'Undo', onclick: () => void undo(mb, message_id, previous) }
					: undefined,
			});
		} catch (e) {
			toast((e as Error).message);
		} finally {
			busy = false;
		}
	}

	/** Take the answer back while it's still in the undo window. */
	async function undo(mb: ReturnType<typeof mailboxes.forThread>, message_id: string, previous: PartStat | null) {
		const res = await mb.fetch(`/api/send/${encodeURIComponent(message_id)}/undo`, { method: 'POST' });
		const body = (await res.json().catch(() => ({}))) as { ok?: boolean };
		if (!body.ok) {
			toast('Too late: your answer has been sent.');
			return;
		}
		// Undo turns a send back into a draft; an answer has nothing to edit.
		await mb.fetch(`/api/drafts/${encodeURIComponent(message_id)}`, { method: 'DELETE' }).catch(() => {});
		sent = previous;
	}
</script>

<!-- A REPLY is someone's answer, not an event to show: its file chip is enough. -->
{#if event && event.method !== 'REPLY'}
	<div class="invite" class:canceled={event.canceled}>
		<div class="tile" aria-hidden="true">
			<span class="mon">{month}</span>
			<span class="day">{day}</span>
		</div>
		<div class="info">
			<div class="title">
				{event.summary}
				{#if event.canceled}<span class="tag">Canceled</span>{/if}
			</div>
			<div class="line">
				{when}{#if event.repeats}<span class="repeats"><Icon name="repeat" size={12} />Repeats</span>{/if}
			</div>
			{#if event.location}
				<div class="line">
					{#if locationUrl}<a href={locationUrl} target="_blank" rel="noopener noreferrer">{event.location}</a>{:else}{event.location}{/if}
				</div>
			{/if}
			{#if event.organizer && !isMine(event.organizer.email)}
				<div class="line muted">From {event.organizer.name || event.organizer.email}</div>
			{/if}
			{#if canAnswer}
				<div class="rsvp">
					<span class="ask">Going?</span>
					<ButtonGroup outline>
						{#each ['ACCEPTED', 'TENTATIVE', 'DECLINED'] as const as stat (stat)}
							<Button
								size="0"
								active={answer === stat}
								aria-pressed={answer === stat}
								disabled={busy}
								onclick={() => respond(stat)}>{LABEL[stat]}</Button>
						{/each}
					</ButtonGroup>
				</div>
			{/if}
		</div>
	</div>
{/if}

<style>
	.invite {
		--_pad: var(--space-3);
		--_tile-radius: var(--radius-md, 8px);
		display: flex;
		gap: var(--space-3);
		margin-top: var(--space-3);
		padding: var(--_pad);
		border: 1px solid var(--color-border);
		/* Concentric with the date tile inside it. */
		border-radius: calc(var(--_tile-radius) + var(--_pad));
		background: var(--color-bg-2);
		max-width: 52ch;
	}
	@supports (corner-shape: squircle) {
		.invite {
			corner-shape: squircle;
			border-radius: calc(2 * (var(--_tile-radius) + var(--_pad)));
		}
		.tile {
			corner-shape: squircle;
			border-radius: calc(2 * var(--_tile-radius));
		}
	}
	.tile {
		flex-shrink: 0;
		display: grid;
		grid-template-rows: auto 1fr;
		width: 52px;
		height: 56px;
		border-radius: var(--_tile-radius);
		overflow: hidden;
		background: var(--color-bg-1);
		border: 1px solid var(--color-border);
		text-align: center;
	}
	.mon {
		padding: 2px 0;
		font-size: 11px;
		font-weight: var(--font-weight-semibold, 600);
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--color-on-primary, white);
		background: var(--color-error, oklch(0.6 0.2 25));
	}
	.day {
		display: grid;
		place-items: center;
		font-size: var(--font-size-3);
		font-weight: var(--font-weight-semibold, 600);
		font-variant-numeric: tabular-nums;
		line-height: 1;
	}
	.info {
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.title {
		font-weight: var(--font-weight-semibold, 600);
		overflow-wrap: anywhere;
	}
	.canceled .title {
		text-decoration: line-through;
		text-decoration-color: var(--color-text-disabled);
	}
	.tag {
		margin-left: var(--space-1);
		padding: 1px 6px;
		border-radius: var(--radius-cap, 99px);
		font-size: var(--font-size-00);
		font-weight: var(--font-weight-medium, 500);
		color: var(--color-error, oklch(0.6 0.2 25));
		background: oklch(from var(--color-error, oklch(0.6 0.2 25)) l c h / 0.12);
		text-decoration: none;
		display: inline-block;
	}
	.line {
		font-size: var(--font-size-0);
		overflow-wrap: anywhere;
		white-space: pre-line;
	}
	.muted {
		color: var(--color-text-muted, var(--color-text-disabled));
	}
	.repeats {
		display: inline-flex;
		align-items: center;
		gap: 3px;
		margin-left: var(--space-2);
		color: var(--color-text-muted, var(--color-text-disabled));
	}
	.rsvp {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: var(--space-2);
		margin-top: var(--space-2);
	}
	.ask {
		font-size: var(--font-size-0);
		color: var(--color-text-muted, var(--color-text-disabled));
	}
</style>
