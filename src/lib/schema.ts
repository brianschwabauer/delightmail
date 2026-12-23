/**
 * DelightMail data model — the single source of truth for every mail table.
 *
 * Imported by BOTH workers: the SvelteKit app worker (typed CRUD + the
 * DatabaseClient mirror) and the server worker (MailboxServer extends
 * DatabaseServer<typeof tables>).
 *
 * DSL notes (verified against @delightstack/database):
 * - Auto `id` (string PK) + `created_at`/`updated_at` (epoch-ms numbers).
 * - `.searchable()` puts a field in the search index → it is both fuzzy-searchable
 *   AND usable in a `where` filter, and is mirrored to clients. Keep the set
 * small. Enums/booleans/arrays/FKs support `.searchable()` but NOT
 *   `.indexable()`; `.indexable()` (strings/numbers) only adds a SQLite index for
 *   server-side `exec()` lookups.
 * - `.sortable()` implies searchable and enables `order`.
 * - Opaque values (ids, keys, MIME types, domains) use `.keyword()`: indexed whole
 *   as an exact-match enum, never split into words. Database v3 refuses
 *   `.searchable()` on fields named `*_id`/`*_ids`.
 * - `.carried()` syncs a field the UI renders but nobody searches, with no index
 *   rows. `.searchable().serverOnly()` indexes a field without syncing it.
 * - Only text fields write search-index rows (one per word per row). Enums,
 *   booleans, numbers, keywords and FKs are filters, answered from the table's
 *   own columns, so they cost almost nothing in the index. They do scan the table
 *   on the server unless an SQLite index covers them: see each table's `indexes`.
 * - Date-like sortable fields are epoch-ms numbers so cursor pagination is scalar.
 * - Arbitrary-key maps → arrays of typed pairs; opaque editor JSON → JSON string.
 */
import { Database } from '@delightstack/database';

/** The field-builder passed to a `Database.table` callback (not exported by name). */
type Builder = Parameters<Parameters<typeof Database.table>[1]>[0];

const FOLDERS = [
	{ value: 'inbox', label: 'Inbox' },
	{ value: 'archive', label: 'Archive' },
	{ value: 'trash', label: 'Trash' },
	{ value: 'spam', label: 'Spam' },
	{ value: 'sent', label: 'Sent' },
	{ value: 'drafts', label: 'Drafts' },
	{ value: 'snoozed', label: 'Snoozed' },
	// A message waiting for its scheduled send time, and a new conversation that
	// is nothing but one. A scheduled reply leaves its conversation where it is.
	{ value: 'scheduled', label: 'Scheduled' },
	{ value: 'quarantine', label: 'AI Filtered' },
	{ value: 'notifications', label: 'Notifications' },
	{ value: 'pitches', label: 'Pitches' },
];

const CATEGORIES = [
	{ value: 'primary', label: 'Primary' },
	{ value: 'updates', label: 'Updates' },
	{ value: 'promotions', label: 'Promotions' },
	{ value: 'social', label: 'Social' },
	{ value: 'newsletters', label: 'Newsletters' },
	{ value: 'receipts', label: 'Receipts' },
	{ value: 'forums', label: 'Forums' },
	{ value: 'notifications', label: 'Notifications' },
	{ value: 'pitches', label: 'Pitches' },
];

/** A `{name,email}` address pair used across from/to/cc/participants. */
const addressShape = (s: Builder) => ({
	name: s.string().optional(),
	email: s.string().optional(),
});

// ---------------------------------------------------------------------------
// account — a connected mail source
// ---------------------------------------------------------------------------
export const accountTable = Database.table('account', (s) => ({
	id: s.primaryKey(),
	// kind, status, color, display_name and status_detail reach the client: the
	// sidebar, Settings and the status bar render them from the synced rows.
	// The two enums are searchable (filters, no index rows), the rest carried.
	kind: s
		.enum([
			{ value: 'gmail', label: 'Gmail' },
			{ value: 'imap', label: 'IMAP' },
			{ value: 'cf_domain', label: 'Custom Domain' },
		])
		.searchable(),
	// Not `.email()` — for cf_domain accounts this holds the bare domain.
	email: s.string().label('Email').searchable(),
	display_name: s.string().label('Display name').carried().optional(),
	color: s.string().label('Color').carried().optional(),
	status: s
		.enum([
			{ value: 'connecting', label: 'Connecting' },
			{ value: 'backfilling', label: 'Backfilling' },
			{ value: 'live', label: 'Live' },
			{ value: 'error', label: 'Error' },
			{ value: 'paused', label: 'Paused' },
		])
		.searchable()
		.default('connecting'),
	status_detail: s.string().carried().optional(),
	config: s
		.object({
			imap_host: s.string().optional(),
			imap_port: s.number().optional(),
			imap_secure: s.boolean().optional(),
			smtp_host: s.string().optional(),
			smtp_port: s.number().optional(),
			smtp_secure: s.boolean().optional(),
			username: s.string().optional(),
			gmail_address: s.string().optional(),
			domain: s.string().optional(),
			forward_to: s.string().optional(),
		})
		.optional(),
	sync_cursor_info: s
		.object({
			history_id: s.string().optional(),
			last_poll_at: s.number().optional(),
			backfill_percent: s.number().optional(),
		})
		.optional(),
}));

// ---------------------------------------------------------------------------
// identity — an address the user can send as
// ---------------------------------------------------------------------------
export const identityTable = Database.table('identity', (s) => ({
	id: s.primaryKey(),
	account_id: s
		.foreignKey({ type: 'string', table: 'account', column: 'id' })
		.onDelete('CASCADE'),
	email: s.string().email().searchable(),
	name: s.string().optional(),
	signature_doc: s.string().optional(),
	is_default: s.boolean().default(false),
	auto_created: s.boolean().default(false),
}));

// ---------------------------------------------------------------------------
// thread — conversation (the unit the list UI renders)
// ---------------------------------------------------------------------------
export const threadTable = Database.table('thread', (s) => ({
	id: s.primaryKey(),
	subject: s.string().searchable(),
	// Re:/Fwd:/[list]-stripped, lowercased subject — the threading match key.
	subject_normalized: s.string().optional(),
	// carried: the thread list renders it from the synced (sparse) doc. Not indexed:
	// it is the opening of the latest message, whose words message.text_excerpt
	// already indexes, and it changes on every new message.
	snippet: s.string().carried().optional(),
	participants: s.array(s.object(addressShape(s))).optional(),
	participant_text: s.string().searchable().optional(),
	// Ids are exact-match keywords: full text would split each into fragments.
	account_ids: s.array(s.string()).keyword().optional(),
	// sortable/searchable: these drive the LIST UI (unread dot, count pill,
	// paperclip) and search operators (is:unread, has:attachment) — a field
	// must be in the search index to appear in sparse docs or be filterable.
	message_count: s.number().sortable().default(0),
	unread_count: s.number().sortable().default(0),
	starred: s.boolean().searchable().default(false),
	has_attachments: s.boolean().searchable().default(false),
	folder: s.enum(FOLDERS).searchable().default('inbox'),
	label_ids: s.array(s.string()).keyword().optional(),
	category: s.enum(CATEGORIES).searchable().optional(),
	last_message_at: s.number().sortable().default(0),
	snoozed_until: s.number().sortable().optional(),
	// When the earliest scheduled send in this conversation goes out (epoch ms);
	// 0 or unset = nothing scheduled. Drives the Scheduled view and the list tag.
	scheduled_at: s.number().sortable().optional(),
	// When the oldest send here that hasn't gone through was made (epoch ms); 0 or
	// unset = nothing stuck. Drives the Outbox view and the list tag.
	outbox_at: s.number().sortable().optional(),
	gmail_thread_ids: s
		.array(s.object({ account_id: s.string(), thread_id: s.string() }))
		.optional(),
	// --- team (shared inbox) state; unused in a personal mailbox ---
	// The member the conversation is assigned to (auth user id). Keyword: the
	// Mine / Unassigned views filter on it.
	assignee_id: s.string().keyword().optional(),
	// Members who have read the latest inbound mail (auth user ids); new inbound
	// mail resets it to []. In a team a conversation is unread for a member when
	// unread_count > 0 and they aren't listed — reading adds them and never
	// touches unread_count (see teamUnread in #lib/mail/team-state.ts).
	read_by: s.array(s.string()).keyword().optional(),
	// Who has an unsent draft in this conversation (auth user ids). A reply draft
	// lives in the thread it answers, so this is what the Drafts view lists
	// (each member sees their own) and what puts "Draft" on a list row.
	draft_by: s.array(s.string()).keyword().optional(),
}), {
	indexes: [
		// Folder views (server-side lists): WHERE folder = ? ORDER BY last_message_at DESC.
		{ columns: ['folder', { column: 'last_message_at', direction: 'DESC' }] },
		// Ingest's subject threading: WHERE subject_normalized = ? ORDER BY last_message_at DESC.
		{ columns: ['subject_normalized', { column: 'last_message_at', direction: 'DESC' }] },
	],
});

// ---------------------------------------------------------------------------
// message — one email
// ---------------------------------------------------------------------------
export const messageTable = Database.table('message', (s) => ({
	id: s.primaryKey(),
	thread_id: s
		.foreignKey({ type: 'string', table: 'thread', column: 'id' })
		.onDelete('CASCADE')
		.searchable(),
	account_id: s
		.foreignKey({ type: 'string', table: 'account', column: 'id' })
		.onDelete('CASCADE'),
	identity_email: s.string().optional(),
	// Indexed for idempotency lookups but NOT globally unique: the same message
	// delivered to two connected accounts is two rows (dedupe is per-account by
	// design) — ingest scopes the idempotency check by account_id.
	rfc822_message_id: s.string().indexable(),
	in_reply_to: s.string().optional(),
	references: s.array(s.string()).optional(),
	provider_ids: s
		.object({
			gmail_id: s.string().optional(),
			gmail_thread_id: s.string().optional(),
			imap_uid: s.number().optional(),
			imap_folder: s.string().optional(),
			uidvalidity: s.number().optional(),
		})
		.optional(),
	from: s.object(addressShape(s)).optional(),
	from_text: s.string().searchable().optional(),
	to: s.array(s.object(addressShape(s))).optional(),
	cc: s.array(s.object(addressShape(s))).optional(),
	bcc: s.array(s.object(addressShape(s))).optional(),
	reply_to: s.array(s.object(addressShape(s))).optional(),
	subject: s.string().searchable().optional(),
	// First ~4KB of extracted plain text (quoted reply chains stripped) — the ONLY body
	// content in SQLite. Server-only: body search asks the server, so the excerpt
	// stays off every device (bodies themselves download separately).
	text_excerpt: s.string().searchable().serverOnly().optional(),
	// The excerpt's first 160 characters, synced for the reader's collapsed-message
	// line. Set at ingest; older rows are backfilled by MailboxServer.migrationTick.
	preview: s.string().carried().optional(),
	body_keys: s
		.object({
			raw: s.string().optional(),
			html: s.string().optional(),
			text: s.string().optional(),
		})
		.optional(),
	date: s.number().sortable().default(0),
	is_read: s.boolean().searchable().default(false),
	is_starred: s.boolean().searchable().default(false),
	is_draft: s.boolean().searchable().default(false),
	is_outbound: s.boolean().default(false),
	folder: s.enum(FOLDERS).searchable().default('inbox'),
	draft_doc: s.string().optional(),
	headers_subset: s
		.object({
			list_unsubscribe: s.string().optional(),
			list_unsubscribe_post: s.string().optional(),
			list_id: s.string().optional(),
			delivered_to: s.string().optional(),
			auto_submitted: s.string().optional(),
			precedence: s.string().optional(),
			spf: s.string().optional(),
			dkim: s.string().optional(),
			dmarc: s.string().optional(),
		})
		.optional(),
	attachment_count: s.number().default(0),
	size_bytes: s.number().default(0),
	send_status: s
		.enum([
			{ value: 'queued', label: 'Queued' },
			// Held in the outbox until a time the sender picked; `date` is that time.
			{ value: 'scheduled', label: 'Scheduled' },
			{ value: 'sending', label: 'Sending' },
			{ value: 'sent', label: 'Sent' },
			{ value: 'failed', label: 'Failed' },
		])
		.carried()
		.optional(),
	// Why the last attempt to send this failed; empty once it goes through. With
	// status 'sending' it is being retried, with 'failed' it has given up.
	send_error: s.string().carried().optional(),
	// Which team member sent an outbound message (a shared address has many
	// senders). Carried: the reader shows it from the synced doc.
	sent_by: s
		.object({ id: s.string().optional(), name: s.string().optional() })
		.carried()
		.optional(),
}), {
	indexes: [
		// The open thread (reader, ingest, actions) and ON DELETE CASCADE from thread.
		{ columns: ['thread_id', 'date'] },
		// Triage and push: WHERE folder = 'inbox' ORDER BY date DESC.
		{ columns: ['folder', { column: 'date', direction: 'DESC' }] },
	],
});
// Gmail-id lookups read inside the provider_ids JSON column; their expression
// indexes are created by MailboxServer (the table `indexes` take columns only).

// ---------------------------------------------------------------------------
// attachment
// ---------------------------------------------------------------------------
export const attachmentTable = Database.table('attachment', (s) => ({
	id: s.primaryKey(),
	message_id: s
		.foreignKey({ type: 'string', table: 'message', column: 'id' })
		.onDelete('CASCADE')
		.searchable(),
	filename: s.string().searchable().optional(),
	// searchable/sortable so the reading pane's attachment chips (icon by mime,
	// human size) render straight from the local index — instant and offline.
	mime_type: s.string().keyword().optional(),
	size_bytes: s.number().sortable().default(0),
	r2_key: s.string().optional(),
	content_id: s.string().optional(),
	image_id: s.string().optional(),
}), {
	// The reader's chips and ON DELETE CASCADE from message.
	indexes: [{ columns: ['message_id'] }],
});

// ---------------------------------------------------------------------------
// label — user labels, unified across accounts
// ---------------------------------------------------------------------------
export const labelTable = Database.table('label', (s) => ({
	id: s.primaryKey(),
	name: s.string().searchable(),
	color: s.string().optional(),
	provider_map: s
		.array(s.object({ account_id: s.string(), provider_id: s.string() }))
		.optional(),
	position: s.number().default(0),
}));

// ---------------------------------------------------------------------------
// contact — autocomplete + the "never auto-trash known correspondents" guard
// ---------------------------------------------------------------------------
export const contactTable = Database.table('contact', (s) => ({
	id: s.primaryKey(),
	// unique() already indexes it; indexable() would add a second, identical index.
	email: s.string().email().searchable().unique(),
	name: s.string().searchable().optional(),
	// sortable: the compose autocomplete's empty-query suggestions rank by it.
	send_count: s.number().sortable().default(0),
	receive_count: s.number().default(0),
	last_interacted_at: s.number().sortable().default(0),
	is_known_correspondent: s.boolean().default(false),
}));

// ---------------------------------------------------------------------------
// sender_rule — deterministic rules evaluated BEFORE AI at ingest
// ---------------------------------------------------------------------------
export const senderRuleTable = Database.table('sender_rule', (s) => ({
	id: s.primaryKey(),
	matcher: s.object({
		from_domain: s.string().optional(),
		from_address: s.string().optional(),
		list_id: s.string().optional(),
		// Subject pattern: plain text matches as a substring, `*` is a wildcard
		// over the whole subject. Case-insensitive. ANDed with the sender fields.
		subject: s.string().optional(),
	}),
	action: s.enum([
		{ value: 'inbox', label: 'Keep in Inbox' },
		{ value: 'notifications', label: 'Notifications' },
		{ value: 'pitches', label: 'Pitches' },
		{ value: 'archive', label: 'Archive' },
		{ value: 'trash', label: 'Trash' },
		{ value: 'spam', label: 'Spam' },
		{ value: 'label', label: 'Label' },
	]),
	label_id: s.string().optional(),
	source: s
		.enum([
			{ value: 'user', label: 'User' },
			{ value: 'ai_confirmed', label: 'AI confirmed' },
		])
		.default('user'),
	hit_count: s.number().default(0),
}));

// ---------------------------------------------------------------------------
// ai_review — audit log of every AI decision
// ---------------------------------------------------------------------------
export const aiReviewTable = Database.table('ai_review', (s) => ({
	id: s.primaryKey(),
	// searchable: the reading pane's triage receipt looks verdicts up by message.
	message_id: s
		.foreignKey({ type: 'string', table: 'message', column: 'id' })
		.onDelete('CASCADE')
		.searchable(),
	model: s.string().optional(),
	verdict: s.object({
		category: s.string().optional(),
		importance: s.number().optional(),
		action: s.string().optional(),
		unsubscribe_recommended: s.boolean().optional(),
		summary: s.string().optional(),
		confidence: s.number().optional(),
	}),
	action_taken: s.string().optional(),
	overridden: s.boolean().default(false),
	latency_ms: s.number().optional(),
	tokens: s.number().optional(),
	input_tokens: s.number().optional(),
	output_tokens: s.number().optional(),
	cost_usd: s.number().optional(),
}), {
	// Triage's "no review yet" anti-join and ON DELETE CASCADE from message.
	indexes: [{ columns: ['message_id'] }],
});

// ---------------------------------------------------------------------------
// unsubscribe_task — unsubscribe pipeline state
// ---------------------------------------------------------------------------
export const unsubscribeTaskTable = Database.table('unsubscribe_task', (s) => ({
	id: s.primaryKey(),
	message_id: s.string().optional(),
	// keyword: matched whole (where: { sender_domain }), never searched as words.
	sender_domain: s.string().keyword(),
	method: s.enum([
		{ value: 'http_oneclick', label: 'One-click (HTTP)' },
		{ value: 'mailto', label: 'Email' },
		{ value: 'link_manual', label: 'Manual link' },
	]),
	target: s.string().optional(),
	status: s
		.enum([
			{ value: 'suggested', label: 'Suggested' },
			{ value: 'approved', label: 'Approved' },
			{ value: 'done', label: 'Done' },
			{ value: 'failed', label: 'Failed' },
		])
		.searchable()
		.default('suggested'),
	completed_at: s.number().optional(),
}));

// ---------------------------------------------------------------------------
// push_subscription — web-push targets
// ---------------------------------------------------------------------------
export const pushSubscriptionTable = Database.table('push_subscription', (s) => ({
	id: s.primaryKey(),
	endpoint: s.string().unique(),
	keys: s.object({ p256dh: s.string(), auth: s.string() }),
	device_label: s.string().optional(),
	failed_count: s.number().default(0),
	// In a team mailbox, the member whose device this is (pushes are per member).
	user_id: s.string().keyword().optional(),
}));

// ---------------------------------------------------------------------------
// settings — per-user app configuration (singleton row, id = 'main')
// ---------------------------------------------------------------------------
export const settingsTable = Database.table('settings', (s) => ({
	id: s.primaryKey(),
	triage_prompt: s.string().optional(),
	triage_enabled: s.boolean().default(false),
	triage_mode: s
		.enum([
			{ value: 'label_only', label: 'Label only' },
			{ value: 'quarantine', label: 'Quarantine' },
			{ value: 'full_auto', label: 'Full auto' },
		])
		.default('quarantine'),
	undo_send_seconds: s.number().default(10),
	keyboard_overrides: s.string().optional(),
	density: s
		.enum([
			{ value: 'comfortable', label: 'Comfortable' },
			{ value: 'compact', label: 'Compact' },
		])
		.default('comfortable'),
	theme: s
		.enum([
			{ value: 'system', label: 'System' },
			{ value: 'light', label: 'Light' },
			{ value: 'dark', label: 'Dark' },
		])
		.default('system'),
	auto_unsubscribe: s.boolean().default(false),
	push_mode: s
		.enum([
			{ value: 'off', label: 'Off' },
			{ value: 'mentions', label: 'Directed at me' },
			{ value: 'important', label: 'Important only' },
			{ value: 'all', label: 'All new mail' },
		])
		.default('important'),
	// Local-time window during which pushes are suppressed, "HH:MM-HH:MM".
	quiet_hours: s.string().optional(),
	// IANA timezone (e.g. "America/Los_Angeles") the quiet-hours window is
	// evaluated in. Auto-persisted by the client so travel/DST stay correct;
	// absent → UTC.
	timezone: s.string().optional(),
	// Play a subtle synthesized tick on archive/trash actions.
	sounds: s.boolean().default(false),
	// Days before mail filed in Notifications / Pitches moves to trash. Unset =
	// the default (30 / 90), 0 = never. Optional on purpose: the library adds a
	// new number column as NOT NULL DEFAULT 0 whatever the schema default says,
	// which would turn every existing mailbox's retention off.
	notifications_retention_days: s.number().optional(),
	pitches_retention_days: s.number().optional(),
}));

// ---------------------------------------------------------------------------
// outbox — durable send queue; survives offline composes
// ---------------------------------------------------------------------------
export const outboxTable = Database.table('outbox', (s) => ({
	id: s.primaryKey(),
	message_id: s.string(),
	identity_id: s.string(),
	not_before: s.number().default(0),
	attempts: s.number().default(0),
	last_error: s.string().optional(),
}));

// ---------------------------------------------------------------------------
// thread_event — a team conversation's timeline: internal comments (only
// members see them; they never leave the app) and activity such as
// assignments and archives. Shown between the messages, by time.
// ---------------------------------------------------------------------------
export const THREAD_EVENT_KINDS = [
	{ value: 'comment', label: 'Comment' },
	{ value: 'assigned', label: 'Assigned' },
	{ value: 'unassigned', label: 'Unassigned' },
	{ value: 'archived', label: 'Archived' },
	{ value: 'reopened', label: 'Moved to inbox' },
	{ value: 'snoozed', label: 'Snoozed' },
	{ value: 'trashed', label: 'Trashed' },
	{ value: 'spam', label: 'Marked spam' },
];

export const threadEventTable = Database.table('thread_event', (s) => ({
	id: s.primaryKey(),
	// Cascade: a conversation deleted forever takes its timeline with it.
	thread_id: s
		.foreignKey({ type: 'string', table: 'thread', column: 'id' })
		.onDelete('CASCADE')
		.searchable(),
	kind: s.enum(THREAD_EVENT_KINDS).searchable(),
	// Who did it (auth user id + name at the time). Set by the server, never the client.
	actor_id: s.string().keyword().optional(),
	actor_name: s.string().carried().optional(),
	// A comment's text. Plain text; `@Name` mentions are resolved into `mentions`.
	body: s.string().carried().optional(),
	// Members a comment mentions (auth user ids) — drives their notification.
	mentions: s.array(s.string()).keyword().optional(),
	// The member an assignment names.
	target_id: s.string().keyword().optional(),
	target_name: s.string().carried().optional(),
	// When it happened (epoch ms). Sortable: the timeline orders by it.
	at: s.number().sortable().default(0),
}), {
	indexes: [{ columns: ['thread_id', 'at'] }],
});

// ---------------------------------------------------------------------------
// member_pref — one team member's own settings in that team (team mailboxes
// only; the row id is the member's auth user id). Each member writes only
// their own row.
// ---------------------------------------------------------------------------
export const MEMBER_INBOX_MODES = [
	{ value: 'all', label: 'Everything' },
	{ value: 'mine_unassigned', label: 'Mine and unassigned' },
	{ value: 'mine', label: 'Only mine' },
];

export const memberPrefTable = Database.table('member_pref', (s) => ({
	id: s.primaryKey(),
	user_id: s.string().keyword(),
	// Which of the team's conversations join this member's own inbox (and push).
	// The team's own views in the rail always show everything.
	inbox: s.enum(MEMBER_INBOX_MODES).searchable().default('all'),
	// Per shared address: the From name and signature this member sends with.
	identities: s
		.array(
			s.object({
				identity_id: s.string(),
				name: s.string().optional(),
				signature_doc: s.string().optional(),
			}),
		)
		.carried()
		.optional(),
}));

// ---------------------------------------------------------------------------
// template — a saved reply. Personal templates live in the personal mailbox,
// a team's in the team's (shared by its members). `{{first_name}}` and friends
// are filled in when inserted (see #lib/mail/templates.ts).
// ---------------------------------------------------------------------------
export const templateTable = Database.table('template', (s) => ({
	id: s.primaryKey(),
	name: s.string().searchable(),
	// The body as an editor document (JSON). Carried: compose inserts it locally.
	body_doc: s.string().carried(),
	// Plain text of the body, for search and the picker's preview.
	body_text: s.string().searchable().optional(),
	created_by: s.string().keyword().optional(),
	use_count: s.number().sortable().optional(),
}));

export const tables = {
	account: accountTable,
	identity: identityTable,
	thread: threadTable,
	message: messageTable,
	attachment: attachmentTable,
	label: labelTable,
	contact: contactTable,
	sender_rule: senderRuleTable,
	ai_review: aiReviewTable,
	unsubscribe_task: unsubscribeTaskTable,
	push_subscription: pushSubscriptionTable,
	settings: settingsTable,
	outbox: outboxTable,
	thread_event: threadEventTable,
	member_pref: memberPrefTable,
	template: templateTable,
};

export type Tables = typeof tables;
export type Account = Database.Entity<typeof accountTable>;
export type Identity = Database.Entity<typeof identityTable>;
export type Thread = Database.Entity<typeof threadTable>;
export type Message = Database.Entity<typeof messageTable>;
export type Attachment = Database.Entity<typeof attachmentTable>;
export type Label = Database.Entity<typeof labelTable>;
export type Contact = Database.Entity<typeof contactTable>;
export type SenderRule = Database.Entity<typeof senderRuleTable>;
export type AiReview = Database.Entity<typeof aiReviewTable>;
export type UnsubscribeTask = Database.Entity<typeof unsubscribeTaskTable>;
export type PushSubscription = Database.Entity<typeof pushSubscriptionTable>;
export type Settings = Database.Entity<typeof settingsTable>;
export type Outbox = Database.Entity<typeof outboxTable>;
export type ThreadEvent = Database.Entity<typeof threadEventTable>;
export type MemberPref = Database.Entity<typeof memberPrefTable>;
export type Template = Database.Entity<typeof templateTable>;

/** Address pair used throughout the mail domain. */
export interface Address {
	name?: string;
	email?: string;
}
