// Pure rules for the rental lifecycle (no database).
jest.mock('../src/config/database', () => ({ query: jest.fn() }));
const { lateCharge, overdueInfo } = require('../src/rental/lifecycle');

const H = 3600000;
const end = new Date('2026-12-20T12:00:00Z');
const at = (h) => new Date(end.getTime() + h * H).toISOString();
const base = { end: end.toISOString(), graceHours: 24, perDay: 90, quantity: 1 };

describe('late fee', () => {
  test('asked before the end, handed over inside the grace: free', () => {
    expect(lateCharge({ ...base, returnRequestedAt: at(-2), handedOverAt: at(20) }).amount).toBe(0);
    expect(lateCharge({ ...base, returnRequestedAt: at(-2), handedOverAt: at(24) }).days).toBe(0);
  });
  test('asked in time, handover after the grace: every started day counts', () => {
    expect(lateCharge({ ...base, returnRequestedAt: at(-1), handedOverAt: at(25) }).days).toBe(1);
    expect(lateCharge({ ...base, returnRequestedAt: at(-1), handedOverAt: at(48) }).days).toBe(1);
    const c = lateCharge({ ...base, returnRequestedAt: at(-1), handedOverAt: at(48.01) });
    expect(c.days).toBe(2); expect(c.amount).toBe(180);
  });
  test('asked after the end: no grace, fee runs from the end time', () => {
    expect(lateCharge({ ...base, returnRequestedAt: at(1), handedOverAt: at(2) }).days).toBe(1);
    expect(lateCharge({ ...base, returnRequestedAt: at(1), handedOverAt: at(24) }).days).toBe(1);
    expect(lateCharge({ ...base, returnRequestedAt: at(1), handedOverAt: at(24.5) }).days).toBe(2);
  });
  test('never asked: no grace either', () => {
    expect(lateCharge({ ...base, returnRequestedAt: null, handedOverAt: at(3) }).days).toBe(1);
  });
  test('quantity multiplies the fee, handover exactly on time is free', () => {
    expect(lateCharge({ ...base, quantity: 3, returnRequestedAt: at(1), handedOverAt: at(5) }).amount).toBe(270);
    expect(lateCharge({ ...base, returnRequestedAt: at(1), handedOverAt: at(0) }).amount).toBe(0);
  });
});

describe('overdue badge', () => {
  const b = (o) => ({ status: 'accepted', requested_end: end.toISOString(), grace_hours: 24, return_requested_at: null, ...o });
  test('not overdue before the end, overdue after (no return asked)', () => {
    expect(overdueInfo(b(), end.getTime() - H).overdue).toBe(false);
    const o = overdueInfo(b(), end.getTime() + 2 * H); expect(o.overdue).toBe(true); expect(o.daysSoFar).toBe(1);
  });
  test('asked in time: grace protects it until the grace ends', () => {
    const x = b({ status: 'return_requested', return_requested_at: at(-1) });
    expect(overdueInfo(x, end.getTime() + 20 * H).overdue).toBe(false);
    expect(overdueInfo(x, end.getTime() + 25 * H).overdue).toBe(true);
  });
  test('only rentals that are out can be overdue', () => {
    expect(overdueInfo(b({ status: 'returned' }), end.getTime() + 99 * H).overdue).toBe(false);
    expect(overdueInfo(b({ status: 'confirmed' }), end.getTime() + 99 * H).overdue).toBe(false);
  });
});
