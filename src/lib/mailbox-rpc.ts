/**
 * The RPC surface of the MailboxServer Durable Object, as seen by the app
 * worker. MailboxServer (server/src/mailbox-server.ts) implements this on top
 * of DatabaseServer; the app worker's `locals.db` is typed as this so custom
 * mail endpoints get real typing without importing worker-only code
 * (`cloudflare:workers`).
 *
 * This is a hand-maintained subset — grow it as the server gains methods.
 */
import type { Tables, Message, Thread, Address } from './schema';
import type { Database } from '@delightstack/database';

export interface IngestBatchItem {
	rfc822_message_id: string;
	account_id: string;
	raw_r2_key?: string;
	parsed?: unknown;
}

export interface ThreadAction {
	thread_ids: string[];
	action:
		| 'archive'
		| 'trash'
		| 'delete'
		| 'spam'
		| 'read'
		| 'unread'
		| 'star'
		| 'unstar'
		| 'move'
		| 'label'
		| 'snooze'
		| 'discard';
	folder?: string;
	label_id?: string;
	/** Epoch-ms wake time for `snooze`. */
	snooze_until?: number;
}

/** What an operator search asks for. A message has to match all of it. */
export interface MessageSearch {
	/** Words that must all appear in the subject, sender or text. */
	term?: string;
	from?: string;
	/** Matches To and Cc. */
	to?: string;
	subject?: string;
	/** Epoch ms: at or after. */
	after?: number;
	/** Epoch ms: earlier than. */
	before?: number;
	folder?: string;
	unread?: boolean;
	starred?: boolean;
}

/** A file on a draft or a send, already uploaded to R2. */
export interface StoredAttachment {
	filename: string;
	mime_type: string;
	size: number;
	r2_key: string;
}

/** A draft an action threw away: what `/api/drafts` needs to save it again. */
export interface DiscardedDraft {
	thread_id: string;
	identity_id: string;
	to: Address[];
	cc: Address[];
	bcc: Address[];
	subject: string;
	/** The editor doc (parsed). */
	doc: unknown;
	in_reply_to?: string;
	references: string[];
	attachments: StoredAttachment[];
	/** It was a scheduled send. It comes back as a draft, not on its schedule. */
	scheduled: boolean;
}

/** A send taken back: what to reopen the composer with. */
export interface UndoneSend {
	to: Address[];
	cc: Address[];
	bcc: Address[];
	subject: string;
	/** The editor doc as written (JSON), without the signature. */
	draft_doc: string;
	identity_email?: string;
	in_reply_to?: string;
	references: string[];
	attachments: StoredAttachment[];
}

/**
 * The team member behind a request (session user). Passed to the mailbox when it
 * acts on a team's shared mail, so it can record who did what and keep each
 * member's read state; personal mailboxes never get one.
 */
export interface TeamActor {
	id: string;
	name: string;
}

/**
 * The subset of DatabaseServer + mail methods the app calls over RPC. `locals.db`
 * is a Durable Object stub, so EVERY method resolves asynchronously — even the
 * ones DatabaseServer implements synchronously.
 */
export interface TriageUsage {
	days: number;
	configured: boolean;
	rows: Array<{
		model: string;
		decisions: number;
		moved: number;
		input_tokens: number;
		output_tokens: number;
		cost_usd: number;
	}>;
}

export interface RuleSuggestion {
	matcher: { from_address: string; subject?: string };
	from_name?: string;
	count: number;
	/** Where the user has been putting this mail by hand. */
	folder: 'archive' | 'trash';
	samples: string[];
}

export interface MailboxRpc {
	// --- generic DatabaseServer surface (subset used by the app) ---
	get<K extends keyof Tables & string>(
		entity_type: K,
		id: string | number,
	): Promise<Database.Entity<Tables[K]>>;
	list<K extends keyof Tables & string>(
		entity_type: K,
		query: Record<string, unknown>,
	): Promise<{ docs: Array<Database.Entity<Tables[K]>>; cursor?: string }>;
	create<K extends keyof Tables & string>(
		entity_type: K,
		data: Record<string, unknown>,
	): Promise<Database.Entity<Tables[K]>>;
	update<K extends keyof Tables & string>(
		entity_type: K,
		id: string | number,
		data: Record<string, unknown>,
	): Promise<Database.Entity<Tables[K]>>;
	delete(entity_type: keyof Tables & string, id: string | number): Promise<void>;
	getMeta(): Promise<Record<string, unknown>>;
	setMeta(data: Record<string, unknown>): Promise<void>;

	// --- mail-specific RPC (implemented in MailboxServer) ---
	/** Idempotent bulk ingest keyed on rfc822_message_id. */
	ingestMessages(batch: unknown[]): Promise<{ ingested: number; skipped: number }>;
	/** Apply an optimistic action to threads and enqueue provider write-back. */
	applyThreadAction(
		action: ThreadAction,
		actor?: string,
		member?: TeamActor,
	): Promise<{ affected: string[]; discarded: DiscardedDraft[]; deleted: string[] }>;
	/** Conversations with a message matching every condition, newest first. */
	searchMessages(query: MessageSearch): Promise<{ thread_ids: string[] }>;
	/** Draft a reply to a conversation with Claude (plain text). */
	draftReply(input: {
		thread_id: string;
		writer: string;
		notes?: string;
		team?: string;
	}): Promise<{ ok: true; text: string; cost_usd: number } | { ok: false; error: string }>;
	/** Push to specific team members' devices (a mention, an assignment). */
	notifyMembers(
		user_ids: string[],
		payload: { title: string; body?: string; thread_id?: string },
	): Promise<void>;
	/** Assign team threads to a member (null unassigns). */
	assignThreads(
		thread_ids: string[],
		assignee: TeamActor | null,
		member: TeamActor,
	): Promise<{ affected: string[] }>;
	/** Queue an outbound message for the undo-send pipeline. */
	enqueueSend(
		message: Partial<Message>,
		identity_id: string,
		member?: TeamActor,
	): Promise<{ message_id: string }>;
	/** Cancel a queued send within the undo window, or a scheduled one before it goes. */
	undoSend(message_id: string, author?: TeamActor): Promise<{ ok: boolean; reopen?: UndoneSend }>;
	/** Move a scheduled send to `send_at` (now or earlier sends it right away). */
	rescheduleSend(message_id: string, send_at: number): Promise<{ ok: boolean }>;
	/** Send a message that failed (or is waiting to be retried) again, now. */
	retrySend(message_id: string): Promise<{ ok: boolean }>;
	/** Create or update an autosaved draft. A reply draft (`thread_id`) is saved
	 *  into the conversation it answers; anything else gets a thread of its own. */
	saveDraft(input: {
		draft_id?: string;
		identity_id: string;
		to: Address[];
		cc?: Address[];
		bcc?: Address[];
		subject: string;
		doc: string;
		/** The draft's whole attachment list; left out, it keeps the ones it has. */
		attachments?: StoredAttachment[];
		thread_id?: string;
		in_reply_to?: string;
		references?: string[];
		/** Whoever is writing it (always set by the app). */
		author?: TeamActor;
		/** Set in a team mailbox: recorded on the draft so teammates can tell whose it is. */
		member?: TeamActor;
	}): Promise<{ draft_id: string; thread_id: string }>;
	/** Delete a draft message. */
	deleteDraft(draft_id: string): Promise<{ ok: boolean }>;
	/** Give drafts saved before `draft_by` existed to this (personal) mailbox's owner. */
	claimDrafts(user_id: string): Promise<{ claimed: number }>;
	/** Fetch the newest threads for a folder (server-side, used by SSR/tests). */
	listThreads(folder: string, limit?: number): Promise<Thread[]>;
	/** Run the triage test harness against N recent messages without acting. */
	triageTest(prompt: string, count: number): Promise<unknown[]>;
	/** Per-model triage decisions, tokens and cost over the last `days`. */
	triageUsage(days?: number): Promise<TriageUsage>;
	/** Rules learned from what the user archives/trashes by hand. */
	ruleSuggestions(): Promise<RuleSuggestion[]>;
	/** Ensure the singleton settings row exists and return it. */
	ensureSettings(): Promise<unknown>;
}
