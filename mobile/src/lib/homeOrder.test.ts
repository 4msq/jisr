import { describe, expect, it } from 'vitest';
import { DEFAULT_HOME_ORDER, moveHomeCard, parseHomeOrder } from './homeOrder';

describe('parseHomeOrder', () => {
  it('returns the default when nothing is stored', () => {
    expect(parseHomeOrder(null)).toEqual(DEFAULT_HOME_ORDER);
  });

  it('keeps a valid custom order', () => {
    const custom = ['calls', 'today', 'assistant', 'next', 'transfer'];
    expect(parseHomeOrder(JSON.stringify(custom))).toEqual(custom);
  });

  it('falls back on missing, duplicate, unknown or broken data', () => {
    expect(parseHomeOrder('["calls","today"]')).toEqual(DEFAULT_HOME_ORDER);
    expect(parseHomeOrder('["calls","calls","today","next","transfer"]')).toEqual(DEFAULT_HOME_ORDER);
    expect(parseHomeOrder('["x","today","assistant","next","transfer"]')).toEqual(DEFAULT_HOME_ORDER);
    expect(parseHomeOrder('{oops')).toEqual(DEFAULT_HOME_ORDER);
  });
});

describe('moveHomeCard', () => {
  it('swaps with the neighbour and leaves the input untouched', () => {
    const before = [...DEFAULT_HOME_ORDER];
    expect(moveHomeCard(before, 1, -1)).toEqual(['next', 'assistant', 'today', 'transfer', 'calls']);
    expect(before).toEqual(DEFAULT_HOME_ORDER);
  });

  it('ignores moves past either end', () => {
    expect(moveHomeCard(DEFAULT_HOME_ORDER, 0, -1)).toBe(DEFAULT_HOME_ORDER);
    expect(moveHomeCard(DEFAULT_HOME_ORDER, 4, 1)).toBe(DEFAULT_HOME_ORDER);
  });
});
