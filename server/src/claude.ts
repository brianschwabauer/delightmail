/**
 * One structured-output call to the Claude Messages API. A plain fetch rather
 * than the SDK: triage needs exactly one request shape, and the job engine
 * already owns retries and backoff.
 */

export const TRIAGE_MODEL = 'claude-haiku-5-5';
export const ESCALATION_MODEL = 'claude-sonnet-5-5';
/** Reply drafting: one click, read by a person who'll send it — quality first. */
export const DRAFT_MODEL = 'claude-opus-5-5';

/** USD per million tokens. Cache writes (5-minute TTL) bill at 1.25× input. */
const PRICES: Record<string, { input: number; output: number; cache_read: number }> = {
	'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01 },
	'claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1 },
	'claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2 },
};

export interface ClaudeUsage {
	input_tokens: number;
	output_tokens: number;
	cache_creation_input_tokens: number;
	cache_read_input_tokens: number;
}

export type ClaudeResult =
	| { ok: true; value: unknown; usage: ClaudeUsage; cost_usd: number }
	| {
			ok: false;
			/** Worth retrying later (rate limit, overload, outage, bad key). */
			retryable: boolean;
			error: string;
			usage?: ClaudeUsage;
			cost_usd?: number;
	  };

export function costOf(model: string, u: ClaudeUsage): number {
	const p = PRICES[model];
	if (!p) return 0;
	return (
		(u.input_tokens * p.input +
			u.cache_creation_input_tokens * p.input * 1.25 +
			u.cache_read_input_tokens * p.cache_read +
			u.output_tokens * p.output) /
		1_000_000
	);
}

export async function claudeJson(opts: {
	api_key: string;
	model: string;
	system: string;
	user: string;
	schema: Record<string, unknown>;
	signal?: AbortSignal;
}): Promise<ClaudeResult> {
	let res: Response;
	try {
		res = await fetch('https://api.anthropic.com/v1/messages', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-api-key': opts.api_key,
				'anthropic-version': '2023-06-01',
			},
			body: JSON.stringify({
				model: opts.model,
				// Room for adaptive thinking ahead of a ~100-token JSON answer.
				max_tokens: 2048,
				// The system prompt only changes when the policy does, so it caches
				// across a burst of arrivals.
				system: [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral' } }],
				messages: [{ role: 'user', content: opts.user }],
				output_config: {
					effort: 'low',
					format: { type: 'json_schema', schema: opts.schema },
				},
			}),
			signal: opts.signal ?? AbortSignal.timeout(60_000),
		});
	} catch (err) {
		return { ok: false, retryable: true, error: `network: ${(err as Error).message}` };
	}

	if (!res.ok) {
		const body = await res.text().catch(() => '');
		// 400s are about this request (a body the API rejects); everything else
		// — rate limits, overload, outages, a missing or revoked key — clears up
		// on its own or once the key is fixed, so the mail should wait for it.
		return {
			ok: false,
			retryable: res.status !== 400 && res.status !== 413,
			error: `HTTP ${res.status}: ${body.slice(0, 300)}`,
		};
	}

	const msg = (await res.json()) as {
		stop_reason?: string;
		content?: Array<{ type: string; text?: string }>;
		usage?: Partial<ClaudeUsage>;
	};
	const usage: ClaudeUsage = {
		input_tokens: msg.usage?.input_tokens ?? 0,
		output_tokens: msg.usage?.output_tokens ?? 0,
		cache_creation_input_tokens: msg.usage?.cache_creation_input_tokens ?? 0,
		cache_read_input_tokens: msg.usage?.cache_read_input_tokens ?? 0,
	};
	const cost_usd = costOf(opts.model, usage);

	if (msg.stop_reason === 'refusal' || msg.stop_reason === 'max_tokens') {
		return { ok: false, retryable: false, error: `stop_reason ${msg.stop_reason}`, usage, cost_usd };
	}
	const text = (msg.content ?? []).find((b) => b.type === 'text')?.text ?? '';
	try {
		return { ok: true, value: JSON.parse(text), usage, cost_usd };
	} catch {
		return { ok: false, retryable: false, error: 'unparseable JSON', usage, cost_usd };
	}
}

export type ClaudeTextResult =
	| { ok: true; text: string; model: string; usage: ClaudeUsage; cost_usd: number }
	| { ok: false; error: string };

/**
 * One plain-text answer (a reply draft). Thinking is always on for the draft
 * model, so depth is set with effort. A policy decline is retried server-side
 * on a fallback model chosen by the API (`fallbacks: "default"`), so a draft
 * about, say, a security incident doesn't just fail.
 */
export async function claudeText(opts: {
	api_key: string;
	model: string;
	system: string;
	user: string;
	effort?: 'low' | 'medium' | 'high';
	signal?: AbortSignal;
}): Promise<ClaudeTextResult> {
	let res: Response;
	try {
		res = await fetch('https://api.anthropic.com/v1/messages', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-api-key': opts.api_key,
				'anthropic-version': '2023-06-01',
				'anthropic-beta': 'server-side-fallback-2026-07-01',
			},
			body: JSON.stringify({
				model: opts.model,
				max_tokens: 16000,
				system: [{ type: 'text', text: opts.system, cache_control: { type: 'ephemeral' } }],
				messages: [{ role: 'user', content: opts.user }],
				output_config: { effort: opts.effort ?? 'medium' },
				fallbacks: 'default',
			}),
			signal: opts.signal ?? AbortSignal.timeout(120_000),
		});
	} catch (err) {
		return { ok: false, error: `Couldn’t reach Claude: ${(err as Error).message}` };
	}
	if (!res.ok) {
		const body = await res.text().catch(() => '');
		console.error(`[claude] draft failed: HTTP ${res.status}: ${body.slice(0, 300)}`);
		return {
			ok: false,
			error:
				res.status === 429 || res.status >= 500
					? 'Claude is busy right now. Try again in a moment.'
					: `Claude couldn’t write a draft (HTTP ${res.status}).`,
		};
	}
	const msg = (await res.json()) as {
		model?: string;
		stop_reason?: string;
		content?: Array<{ type: string; text?: string }>;
		usage?: Partial<ClaudeUsage>;
	};
	if (msg.stop_reason === 'refusal') {
		return { ok: false, error: 'Claude declined to draft a reply to this conversation.' };
	}
	const usage: ClaudeUsage = {
		input_tokens: msg.usage?.input_tokens ?? 0,
		output_tokens: msg.usage?.output_tokens ?? 0,
		cache_creation_input_tokens: msg.usage?.cache_creation_input_tokens ?? 0,
		cache_read_input_tokens: msg.usage?.cache_read_input_tokens ?? 0,
	};
	const text = (msg.content ?? [])
		.filter((b) => b.type === 'text')
		.map((b) => b.text ?? '')
		.join('')
		.trim();
	if (!text) return { ok: false, error: 'Claude returned an empty draft. Try again.' };
	const model = msg.model ?? opts.model;
	return { ok: true, text, model, usage, cost_usd: costOf(model, usage) };
}
