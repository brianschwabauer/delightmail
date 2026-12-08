import { describe, it, expect } from 'vitest';
import {
	nextBusinessMorning,
	businessMorningLabel,
	scheduleOptions,
	fmtSendTime,
} from './schedule-send';

// Tuesday 2026-07-14
const TUE_EARLY = new Date(2026, 6, 14, 6, 30);
const TUE_MORNING = new Date(2026, 6, 14, 10, 0);
const TUE_EVENING = new Date(2026, 6, 14, 18, 30);
// Friday 2026-07-17 15:00
const FRI_AFTERNOON = new Date(2026, 6, 17, 15, 0);
// Saturday 2026-07-18 09:00
const SATURDAY = new Date(2026, 6, 18, 9, 0);

function parts(ms: number) {
	const d = new Date(ms);
	return { day: d.getDate(), weekday: d.getDay(), hour: d.getHours(), minute: d.getMinutes() };
}

describe('nextBusinessMorning', () => {
	it("is this morning when it's still early on a weekday", () => {
		expect(parts(nextBusinessMorning(TUE_EARLY))).toMatchObject({ day: 14, hour: 8, minute: 0 });
	});

	it('is the next morning once the day has started', () => {
		expect(parts(nextBusinessMorning(TUE_MORNING))).toMatchObject({ day: 15, hour: 8 });
	});

	it('skips the weekend', () => {
		expect(parts(nextBusinessMorning(FRI_AFTERNOON))).toMatchObject({ day: 20, weekday: 1, hour: 8 });
		expect(parts(nextBusinessMorning(SATURDAY))).toMatchObject({ day: 20, weekday: 1 });
	});
});

describe('businessMorningLabel', () => {
	it('names the day relative to now', () => {
		expect(businessMorningLabel(nextBusinessMorning(TUE_EARLY), TUE_EARLY)).toBe('This morning');
		expect(businessMorningLabel(nextBusinessMorning(TUE_MORNING), TUE_MORNING)).toBe(
			'Tomorrow morning',
		);
		expect(businessMorningLabel(nextBusinessMorning(FRI_AFTERNOON), FRI_AFTERNOON)).toMatch(
			/morning$/,
		);
		expect(businessMorningLabel(nextBusinessMorning(FRI_AFTERNOON), FRI_AFTERNOON)).not.toBe(
			'Tomorrow morning',
		);
	});
});

describe('scheduleOptions', () => {
	it('keeps fixed keys at any hour', () => {
		for (const now of [TUE_EARLY, TUE_MORNING, TUE_EVENING, SATURDAY]) {
			expect(scheduleOptions(now).map((o) => o.key)).toEqual(['1', '2', '3', '4']);
		}
	});

	it('every option is in the future', () => {
		for (const now of [TUE_EARLY, TUE_MORNING, TUE_EVENING, FRI_AFTERNOON, SATURDAY]) {
			for (const o of scheduleOptions(now)) expect(o.at).toBeGreaterThan(now.getTime());
		}
	});

	it('later today is three hours on, on a quarter hour', () => {
		const now = new Date(2026, 6, 14, 10, 7);
		expect(parts(scheduleOptions(now)[0].at)).toMatchObject({ day: 14, hour: 13, minute: 15 });
	});

	it('later today in the evening rolls to the next business morning', () => {
		expect(parts(scheduleOptions(TUE_EVENING)[0].at)).toMatchObject({ day: 15, hour: 8 });
	});

	it('tomorrow is 8:00 and 13:00', () => {
		const [, morning, afternoon] = scheduleOptions(TUE_MORNING);
		expect(parts(morning.at)).toMatchObject({ day: 15, hour: 8 });
		expect(parts(afternoon.at)).toMatchObject({ day: 15, hour: 13 });
	});

	it('Monday morning is the next Monday, never today', () => {
		const monday = new Date(2026, 6, 20, 7, 0);
		expect(parts(scheduleOptions(monday)[3].at)).toMatchObject({ day: 27, weekday: 1, hour: 8 });
		expect(parts(scheduleOptions(SATURDAY)[3].at)).toMatchObject({ day: 20, weekday: 1 });
	});
});

describe('fmtSendTime', () => {
	it('adds the year only when it differs', () => {
		const now = new Date(2026, 11, 7, 12, 0);
		expect(fmtSendTime(new Date(2026, 11, 8, 8, 0).getTime(), now)).not.toMatch(/2026/);
		expect(fmtSendTime(new Date(2027, 0, 4, 8, 0).getTime(), now)).toMatch(/2027/);
	});
});
