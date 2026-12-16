const p = require('../src/rental/pricing');
const rates = { hour: 150, day: 900, week: 5000, month: 16000 };
const H = (d, h = 0) => d * 24 + h;

describe('rental pricing: cheapest combination', () => {
  test.each([
    [H(3, 4), 3300, '3 days × ₹900 + 4 hours × ₹150'],
    [H(4), 3600, '4 days × ₹900'],
    [1, 150, '1 hour × ₹150'],
    [H(0, 7), 900, '1 day × ₹900'],       // 7 hours costs more than one day, so the day is used
    [H(7), 5000, '1 week × ₹5000'],
    [H(10), 7700, '1 week × ₹5000 + 3 days × ₹900'],
    [H(31), 16900, '1 month × ₹16000 + 1 day × ₹900'],
  ])('%i hours costs %i', (hours, total, text) => {
    const r = p.cheapestCombination(hours, rates);
    expect(r.total).toBe(total);
    expect(p.describe(r.parts)).toBe(text);
  });
  test('only a daily rate: partial day rounds up', () => {
    expect(p.cheapestCombination(30, { day: 900 }).total).toBe(1800);
  });
  test('only an hourly rate', () => {
    expect(p.cheapestCombination(50, { hour: 100 }).total).toBe(5000);
  });
  test('no usable rate gives null; zero and junk rates are ignored', () => {
    expect(p.cheapestCombination(5, {})).toBeNull();
    expect(p.cheapestCombination(5, { hour: 0, day: -3, week: 'x' })).toBeNull();
  });
  test('result is never more than any single-rate way of covering the time', () => {
    for (let h = 1; h <= 800; h += 13) {
      const best = p.cheapestCombination(h, rates).total;
      expect(best).toBeLessThanOrEqual(Math.ceil(h / 24) * 900);
      expect(best).toBeLessThanOrEqual(h * 150);
      expect(best).toBeLessThanOrEqual(Math.ceil(h / 720) * 16000);
    }
  });
  test('partial hour counts as a full hour', () => {
    const s = Date.UTC(2027, 0, 1, 10, 0), e = Date.UTC(2027, 0, 1, 11, 1);
    expect(p.hoursFor(s, e)).toBe(2);
  });
  test('no floating point drift', () => {
    expect(p.cheapestCombination(3, { hour: 0.1 }).total).toBe(0.3);
  });
  test('rounding note explains why a short booking is billed as a week or a month', () => {
    const r = { day: 2800, week: 11700, month: 30400 };
    const five = p.cheapestCombination(104, r);
    expect(five.parts).toEqual([{ unit: 'week', count: 1, rate: 11700, amount: 11700 }]);
    expect(p.roundingNote(104, r, five)).toMatch(/4 days 8 hours.*1 week.*5 days × ₹2800 \(₹14000\)/);
    const sixteen = p.cheapestCombination(392, r);
    expect(sixteen.parts[0].unit).toBe('month');
    expect(p.roundingNote(392, r, sixteen)).toMatch(/1 month.*2 weeks.*3 days/);
    expect(p.roundingNote(168, r, p.cheapestCombination(168, r))).toBe('');
    expect(p.roundingNote(48, r, p.cheapestCombination(48, r))).toBe('');
  });
});
