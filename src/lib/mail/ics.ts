/**
 * Calendar invites (iCalendar, RFC 5545): read the event out of an attached
 * .ics, and write the iTIP REPLY (RFC 5546) that answers it. Pure — unit-tested
 * in ics.test.ts.
 */

export type PartStat = 'ACCEPTED' | 'TENTATIVE' | 'DECLINED';

export interface IcsPerson {
	email: string;
	name?: string;
	partstat?: string;
}

export interface IcsEvent {
	/** REQUEST (an invite), CANCEL, PUBLISH (just information)… */
	method?: string;
	uid: string;
	summary: string;
	location?: string;
	description?: string;
	/** Epoch ms. For an all-day event, local midnight of its first day. */
	start: number;
	end?: number;
	all_day: boolean;
	organizer?: IcsPerson;
	attendees: IcsPerson[];
	sequence: number;
	repeats: boolean;
	canceled: boolean;
	/** The original property lines a reply has to echo back unchanged. */
	raw: { dtstart?: string; dtend?: string; organizer?: string; recurrence_id?: string };
}

interface Prop {
	name: string;
	params: Record<string, string>;
	value: string;
	line: string;
}

/** Lines folded with CRLF + space (or tab) are one logical line. */
function unfold(text: string): string[] {
	return text
		.replace(/\r\n/g, '\n')
		.replace(/\n[ \t]/g, '')
		.split('\n')
		.filter((l) => l.trim());
}

function parseLine(line: string): Prop | null {
	// The value starts at the first colon outside a quoted parameter.
	let quoted = false;
	let colon = -1;
	for (let i = 0; i < line.length; i++) {
		const c = line[i];
		if (c === '"') quoted = !quoted;
		else if (c === ':' && !quoted) {
			colon = i;
			break;
		}
	}
	if (colon < 0) return null;
	const [name, ...rawParams] = splitOutsideQuotes(line.slice(0, colon), ';');
	const params: Record<string, string> = {};
	for (const p of rawParams) {
		const eq = p.indexOf('=');
		if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, '');
	}
	return { name: name.toUpperCase(), params, value: line.slice(colon + 1), line };
}

function splitOutsideQuotes(text: string, sep: string): string[] {
	const out: string[] = [];
	let quoted = false;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === '"') quoted = !quoted;
		else if (text[i] === sep && !quoted) {
			out.push(text.slice(start, i));
			start = i + 1;
		}
	}
	out.push(text.slice(start));
	return out;
}

function unescapeText(value: string): string {
	return value.replace(/\\([nN,;\\])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

function escapeText(value: string): string {
	return value.replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, '\\n');
}

function person(prop: Prop): IcsPerson | null {
	const email = prop.value.replace(/^mailto:/i, '').trim();
	if (!email.includes('@')) return null;
	return { email, name: prop.params.CN || undefined, partstat: prop.params.PARTSTAT };
}

/** The UTC offset (ms) of a named zone at an instant, from Intl. */
function zoneOffset(at: number, zone: string): number {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone: zone,
		hourCycle: 'h23',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
	}).formatToParts(at);
	const n = (type: string) => Number(parts.find((p) => p.type === type)?.value);
	const wall = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
	return wall - Math.floor(at / 1000) * 1000;
}

/** An iCalendar date or date-time as epoch ms (and whether it's a whole day). */
export function parseIcsDate(value: string, tzid?: string): { at: number; all_day: boolean } | null {
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(value.trim());
	if (!m) return null;
	const [, y, mo, d, h, mi, s, z] = m;
	const fields = [Number(y), Number(mo) - 1, Number(d), Number(h ?? 0), Number(mi ?? 0), Number(s ?? 0)] as const;
	if (h === undefined) return { at: new Date(...fields).getTime(), all_day: true };
	if (z) return { at: Date.UTC(...fields), all_day: false };
	if (tzid) {
		try {
			// Wall time in the zone → UTC; the second pass settles DST edges.
			const wall = Date.UTC(...fields);
			let at = wall - zoneOffset(wall, tzid);
			at = wall - zoneOffset(at, tzid);
			return { at, all_day: false };
		} catch {
			// A zone Intl doesn't know (Outlook's Windows names): read it as local time.
		}
	}
	return { at: new Date(...fields).getTime(), all_day: false };
}

/** ISO 8601 duration (DURATION:PT1H30M) in ms. */
function durationMs(value: string): number | null {
	const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
	if (!m) return null;
	const [, sign, w, d, h, mi, s] = m;
	const ms = ((Number(w ?? 0) * 7 + Number(d ?? 0)) * 24 * 3600 + Number(h ?? 0) * 3600 + Number(mi ?? 0) * 60 + Number(s ?? 0)) * 1000;
	return sign === '-' ? -ms : ms;
}

/** The first event in an .ics file, or null if it has none worth showing. */
export function parseIcs(text: string): IcsEvent | null {
	let method: string | undefined;
	let inEvent = false;
	let depth = 0;
	let props: Prop[] | null = null;
	for (const line of unfold(text)) {
		const prop = parseLine(line);
		if (!prop) continue;
		if (prop.name === 'BEGIN') {
			if (prop.value.toUpperCase() === 'VEVENT' && !props) {
				inEvent = true;
				props = [];
			} else if (inEvent) depth++;
			continue;
		}
		if (prop.name === 'END') {
			if (inEvent && depth > 0) depth--;
			else if (inEvent && prop.value.toUpperCase() === 'VEVENT') inEvent = false;
			continue;
		}
		if (!inEvent) {
			if (prop.name === 'METHOD') method = prop.value.trim().toUpperCase();
			continue;
		}
		// Properties of a nested component (a VALARM) aren't the event's.
		if (depth === 0) props?.push(prop);
	}
	if (!props) return null;
	const get = (name: string) => props!.find((p) => p.name === name);

	const dtstart = get('DTSTART');
	const start = dtstart ? parseIcsDate(dtstart.value, dtstart.params.TZID) : null;
	if (!start) return null;
	const dtend = get('DTEND');
	let end = dtend ? parseIcsDate(dtend.value, dtend.params.TZID)?.at : undefined;
	if (end === undefined) {
		const dur = get('DURATION');
		const ms = dur ? durationMs(dur.value) : null;
		if (ms !== null) end = start.at + ms;
	}
	const organizer = get('ORGANIZER');
	const status = get('STATUS')?.value.trim().toUpperCase();
	return {
		method,
		uid: get('UID')?.value.trim() ?? '',
		summary: unescapeText(get('SUMMARY')?.value ?? '').trim() || '(no title)',
		location: unescapeText(get('LOCATION')?.value ?? '').trim() || undefined,
		description: unescapeText(get('DESCRIPTION')?.value ?? '').trim() || undefined,
		start: start.at,
		end,
		all_day: start.all_day,
		organizer: organizer ? (person(organizer) ?? undefined) : undefined,
		attendees: props.filter((p) => p.name === 'ATTENDEE').flatMap((p) => person(p) ?? []),
		sequence: Number(get('SEQUENCE')?.value ?? 0) || 0,
		repeats: !!get('RRULE') || !!get('RDATE'),
		canceled: method === 'CANCEL' || status === 'CANCELLED',
		raw: {
			dtstart: dtstart?.line,
			dtend: dtend?.line,
			organizer: organizer?.line,
			recurrence_id: get('RECURRENCE-ID')?.line,
		},
	};
}

/** Lines longer than 75 octets are folded (RFC 5545 §3.1). */
function fold(line: string): string {
	const bytes = new TextEncoder().encode(line);
	if (bytes.length <= 75) return line;
	const out: string[] = [];
	let current = '';
	let size = 0;
	for (const ch of line) {
		const n = new TextEncoder().encode(ch).length;
		if (size + n > (out.length ? 74 : 75)) {
			out.push(current);
			current = '';
			size = 0;
		}
		current += ch;
		size += n;
	}
	out.push(current);
	return out.join('\r\n ');
}

function utcStamp(at: number): string {
	return new Date(at).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}

/** The iTIP REPLY that tells the organizer whether `me` is coming. */
export function buildIcsReply(event: IcsEvent, me: IcsPerson, partstat: PartStat, now = Date.now()): string {
	const attendee = `ATTENDEE;PARTSTAT=${partstat}${me.name ? `;CN="${me.name.replace(/"/g, "'")}"` : ''}:mailto:${me.email}`;
	const lines = [
		'BEGIN:VCALENDAR',
		'PRODID:-//DelightMail//EN',
		'VERSION:2.0',
		'CALSCALE:GREGORIAN',
		'METHOD:REPLY',
		'BEGIN:VEVENT',
		`UID:${event.uid}`,
		event.raw.recurrence_id,
		`SEQUENCE:${event.sequence}`,
		`DTSTAMP:${utcStamp(now)}`,
		event.raw.dtstart,
		event.raw.dtend,
		`SUMMARY:${escapeText(event.summary)}`,
		event.raw.organizer,
		attendee,
		'END:VEVENT',
		'END:VCALENDAR',
	];
	return lines.filter((l): l is string => !!l).map(fold).join('\r\n') + '\r\n';
}

/** The subject line calendar apps use for each answer. */
export const REPLY_PREFIX: Record<PartStat, string> = {
	ACCEPTED: 'Accepted',
	TENTATIVE: 'Tentatively accepted',
	DECLINED: 'Declined',
};

/** Which answer a sent reply's subject records, if it is one. */
export function partstatOfSubject(subject: string | null | undefined): PartStat | null {
	const s = subject ?? '';
	for (const [stat, prefix] of Object.entries(REPLY_PREFIX) as Array<[PartStat, string]>) {
		if (s.startsWith(`${prefix}: `)) return stat;
	}
	return null;
}
