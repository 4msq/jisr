import { describe, expect, it } from 'vitest';
import { DEFAULT_HOME_ORDER, DEFAULT_SECTION_ORDER, moveHomeCard, parseHomeOrder, parseSectionOrder } from './homeOrder';

describe('parseHomeOrder', () => {
  it('returns the default when nothing is stored', () => {
    expect(parseHomeOrder(null)).toEqual(DEFAULT_HOME_ORDER);
  });

  it('keeps a valid custom order', () => {
    const custom = ['calls', 'today', 'next', 'transfer'];
    expect(parseHomeOrder(JSON.stringify(custom))).toEqual(custom);
  });

  it('falls back on missing, duplicate, unknown or broken data', () => {
    expect(parseHomeOrder('["calls","today"]')).toEqual(DEFAULT_HOME_ORDER);
    expect(parseHomeOrder('["calls","calls","today","next"]')).toEqual(DEFAULT_HOME_ORDER);
    expect(parseHomeOrder('["x","today","next","transfer"]')).toEqual(DEFAULT_HOME_ORDER);
    // an order saved while the assistant card was still in the list
    expect(parseHomeOrder('["assistant","next","today","transfer","calls"]')).toEqual(DEFAULT_HOME_ORDER);
    expect(parseHomeOrder('{oops')).toEqual(DEFAULT_HOME_ORDER);
  });
});

describe('moveHomeCard', () => {
  it('swaps neighbours and leaves the input untouched', () => {
    const before = [...DEFAULT_HOME_ORDER];
    expect(moveHomeCard(before, 1, -1)).toEqual(['today', 'next', 'transfer', 'calls']);
    expect(moveHomeCard(before, 2, 1)).toEqual(['next', 'today', 'calls', 'transfer']);
    expect(before).toEqual(DEFAULT_HOME_ORDER);
  });

  it('ignores moves past either end', () => {
    expect(moveHomeCard(DEFAULT_HOME_ORDER, 0, -1)).toBe(DEFAULT_HOME_ORDER);
    expect(moveHomeCard(DEFAULT_HOME_ORDER, 3, 1)).toBe(DEFAULT_HOME_ORDER);
  });
});

describe('parseSectionOrder', () => {
  it('keeps a valid custom section order and rejects broken ones', () => {
    const custom = ['schedule', 'pc', 'assistant', 'briefing', 'scenes', 'clipboard', 'quick'];
    expect(parseSectionOrder(JSON.stringify(custom))).toEqual(custom);
    expect(parseSectionOrder(null)).toEqual(DEFAULT_SECTION_ORDER);
    expect(parseSectionOrder('["pc","pc"]')).toEqual(DEFAULT_SECTION_ORDER);
    // a card order must not be mistaken for a section order
    expect(parseSectionOrder(JSON.stringify(DEFAULT_HOME_ORDER))).toEqual(DEFAULT_SECTION_ORDER);
  });
});
