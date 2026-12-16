import { describe, it, expect } from 'vitest';
import { parseIcs, parseIcsDate, buildIcsReply, partstatOfSubject } from './ics';

const INVITE = [
	'BEGIN:VCALENDAR',
	'METHOD:REQUEST',
	'BEGIN:VTIMEZONE',
	'TZID:America/Chicago',
	'BEGIN:STANDARD',
	'DTSTART:19701101T020000',
	'END:STANDARD',
	'END:VTIMEZONE',
	'BEGIN:VEVENT',
	'UID:abc123@google.com',
	'DTSTART;TZID=America/Chicago:20261220T100000',
	'DTEND;TZID=America/Chicago:20261220T113000',
	'SUMMARY:Planning\\, round two',
	'LOCATION:Room 4\\nSecond floor',
	'ORGANIZER;CN="Riley K":mailto:riley@example.com',
	'ATTENDEE;CN=Riley K;PARTSTAT=ACCEPTED:mailto:riley@example.com',
	'ATTENDEE;CN=Pat;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:pat@exam',
	' ple.com',
	'SEQUENCE:2',
	'BEGIN:VALARM',
	'DESCRIPTION:Not the event',
	'END:VALARM',
	'END:VEVENT',
	'END:VCALENDAR',
].join('\r\n');

describe('parseIcs', () => {
	it('reads the event, its people and its zoned times', () => {
		const e = parseIcs(INVITE)!;
		expect(e.method).toBe('REQUEST');
		expect(e.summary).toBe('Planning, round two');
		expect(e.location).toBe('Room 4\nSecond floor');
		expect(e.description).toBeUndefined();
		// 10:00 in Chicago in December is 16:00 UTC.
		expect(new Date(e.start).toISOString()).toBe('2026-12-20T16:00:00.000Z');
		expect(e.end! - e.start).toBe(90 * 60_000);
		expect(e.organizer).toEqual({ email: 'riley@example.com', name: 'Riley K', partstat: undefined });
		expect(e.attendees.map((a) => a.email)).toEqual(['riley@example.com', 'pat@example.com']);
		expect(e.sequence).toBe(2);
		expect(e.canceled).toBe(false);
	});

	it('reads UTC, all-day and duration-only events', () => {
		const e = parseIcs(
			'BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:x\nDTSTART:20260823T000000Z\nDURATION:PT2H\nSUMMARY:Dinner\nEND:VEVENT\nEND:VCALENDAR',
		)!;
		expect(new Date(e.start).toISOString()).toBe('2026-08-23T00:00:00.000Z');
		expect(e.end! - e.start).toBe(2 * 3600_000);
		expect(parseIcsDate('20261225')).toEqual({ at: new Date(2026, 11, 25).getTime(), all_day: true });
	});

	it('knows a cancellation', () => {
		const e = parseIcs(INVITE.replace('METHOD:REQUEST', 'METHOD:CANCEL'))!;
		expect(e.canceled).toBe(true);
	});

	it('returns null without an event', () => {
		expect(parseIcs('BEGIN:VCALENDAR\nEND:VCALENDAR')).toBeNull();
	});
});

describe('buildIcsReply', () => {
	it('answers for one attendee, echoing the event', () => {
		const e = parseIcs(INVITE)!;
		const reply = buildIcsReply(e, { email: 'pat@example.com', name: 'Pat' }, 'ACCEPTED', Date.UTC(2026, 11, 1));
		const lines = reply.split('\r\n');
		expect(lines).toContain('METHOD:REPLY');
		expect(lines).toContain('UID:abc123@google.com');
		expect(lines).toContain('SEQUENCE:2');
		expect(lines).toContain('DTSTAMP:20261201T000000Z');
		expect(lines).toContain('DTSTART;TZID=America/Chicago:20261220T100000');
		expect(lines).toContain('ORGANIZER;CN="Riley K":mailto:riley@example.com');
		expect(lines).toContain('ATTENDEE;PARTSTAT=ACCEPTED;CN="Pat":mailto:pat@example.com');
		expect(lines).toContain('SUMMARY:Planning\\, round two');
		expect(reply.endsWith('\r\n')).toBe(true);
	});

	it('folds long lines', () => {
		const e = { ...parseIcs(INVITE)!, summary: 'x'.repeat(200) };
		const reply = buildIcsReply(e, { email: 'pat@example.com' }, 'DECLINED');
		for (const line of reply.split('\r\n')) expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
		expect(parseIcs(reply)!.summary).toBe('x'.repeat(200));
	});
});

describe('partstatOfSubject', () => {
	it('reads an answer back from a sent reply', () => {
		expect(partstatOfSubject('Accepted: Planning')).toBe('ACCEPTED');
		expect(partstatOfSubject('Tentatively accepted: Planning')).toBe('TENTATIVE');
		expect(partstatOfSubject('Declined: Planning')).toBe('DECLINED');
		expect(partstatOfSubject('Re: Planning')).toBeNull();
	});
});
