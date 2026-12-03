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
  it('swaps small cards and leaves the input untouched', () => {
    const before = [...DEFAULT_HOME_ORDER];
    expect(moveHomeCard(before, 2, -1)).toEqual(['assistant', 'today', 'next', 'transfer', 'calls']);
    expect(before).toEqual(DEFAULT_HOME_ORDER);
  });

  it('moves the wide assistant card a whole row at a time', () => {
    expect(moveHomeCard(DEFAULT_HOME_ORDER, 0, 1)).toEqual(['next', 'today', 'assistant', 'transfer', 'calls']);
    expect(moveHomeCard(['next', 'today', 'assistant', 'transfer', 'calls'], 2, 1)).toEqual([
      'next', 'today', 'transfer', 'calls', 'assistant',
    ]);
  });

  it('small cards jump over the assistant card', () => {
    expect(moveHomeCard(['next', 'today', 'assistant', 'transfer', 'calls'], 1, 1)).toEqual([
      'next', 'transfer', 'assistant', 'today', 'calls',
    ]);
  });

  it('ignores moves past either end', () => {
    expect(moveHomeCard(DEFAULT_HOME_ORDER, 0, -1)).toBe(DEFAULT_HOME_ORDER);
    expect(moveHomeCard(DEFAULT_HOME_ORDER, 4, 1)).toBe(DEFAULT_HOME_ORDER);
    expect(moveHomeCard(['next', 'today', 'transfer', 'calls', 'assistant'], 4, 1)).toEqual([
      'next', 'today', 'transfer', 'calls', 'assistant',
    ]);
  });
});

describe('stored orders with the assistant at an odd slot', () => {
  it('are pulled back to a valid row position', () => {
    expect(parseHomeOrder('["calls","assistant","next","today","transfer"]')).toEqual([
      'assistant', 'calls', 'next', 'today', 'transfer',
    ]);
  });
});
