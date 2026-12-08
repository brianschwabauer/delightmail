/**
 * Schedule-send presets. Pure (clock injected) — unit-tested in schedule-send.test.ts.
 *
 * Mail lands best when people sit down to it: mornings are 8:00 and the
 * afternoon slot is 13:00, local time. Keys are fixed (like the snooze menu)
 * so the mapping is muscle-memorizable; an entry that doesn't fit the moment
 * rolls forward instead of dropping out.
 */
export interface ScheduleOption {
	key: string;
	label: string;
	/** Epoch-ms send time. */
	at: number;
}

const MORNING = 8;
const AFTERNOON = 13;
/** "Later today" past this hour isn't a time to send mail. */
const LATEST_TODAY = 20;

function isWeekend(d: Date): boolean {
	return d.getDay() === 0 || d.getDay() === 6;
}

function at(d: Date, hour: number): number {
	const out = new Date(d);
	out.setHours(hour, 0, 0, 0);
	return out.getTime();
}

/**
 * The default: the next business morning at 8:00 — today's, while it's still
 * ahead (writing at 6:00 on a Tuesday), else the next weekday's. Friday
 * afternoon goes to Monday.
 */
export function nextBusinessMorning(now: Date = new Date()): number {
	if (!isWeekend(now) && at(now, MORNING) > now.getTime()) return at(now, MORNING);
	const d = new Date(now);
	do {
		d.setDate(d.getDate() + 1);
	} while (isWeekend(d));
	return at(d, MORNING);
}

/** What to call nextBusinessMorning() in the menu. */
export function businessMorningLabel(send_at: number, now: Date = new Date()): string {
	const d = new Date(send_at);
	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);
	if (d.toDateString() === now.toDateString()) return 'This morning';
	if (d.toDateString() === tomorrow.toDateString()) return 'Tomorrow morning';
	return `${d.toLocaleDateString(undefined, { weekday: 'long' })} morning`;
}

export function scheduleOptions(now: Date = new Date()): ScheduleOption[] {
	// Later today: three hours on, rounded up to the quarter hour. Late in the
	// evening that would land overnight, so it becomes the next business morning.
	const later = new Date(now.getTime() + 3 * 60 * 60_000);
	later.setMinutes(Math.ceil(later.getMinutes() / 15) * 15, 0, 0);
	const later_ok =
		later.toDateString() === now.toDateString() &&
		later.getTime() <= at(now, LATEST_TODAY);
	const later_at = later_ok ? later.getTime() : nextBusinessMorning(now);

	const tomorrow = new Date(now);
	tomorrow.setDate(tomorrow.getDate() + 1);

	// The next Monday strictly after today.
	const monday = new Date(now);
	monday.setDate(monday.getDate() + ((1 - monday.getDay() + 7) % 7 || 7));

	return [
		{ key: '1', label: 'Later today', at: later_at },
		{ key: '2', label: 'Tomorrow morning', at: at(tomorrow, MORNING) },
		{ key: '3', label: 'Tomorrow afternoon', at: at(tomorrow, AFTERNOON) },
		{ key: '4', label: 'Monday morning', at: at(monday, MORNING) },
	];
}

/** "Tue, Dec 8 at 8:00 AM" (the year too when it isn't this one's). */
export function fmtSendTime(send_at: number, now: Date = new Date()): string {
	const d = new Date(send_at);
	const date = d.toLocaleDateString(undefined, {
		weekday: 'short',
		month: 'short',
		day: 'numeric',
		...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}),
	});
	const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
	return `${date} at ${time}`;
}
