export type HomeCardId = 'assistant' | 'next' | 'today' | 'transfer' | 'calls';

export const HOME_CARDS: ReadonlyArray<{ id: HomeCardId; label: string }> = [
  { id: 'assistant', label: 'المساعد الذكي' },
  { id: 'next', label: 'أقرب موعد' },
  { id: 'today', label: 'مهام اليوم' },
  { id: 'transfer', label: 'آخر عملية نقل' },
  { id: 'calls', label: 'تذكيرات الاتصال' },
];

export const DEFAULT_HOME_ORDER: HomeCardId[] = HOME_CARDS.map((c) => c.id);

const STORAGE_KEY = 'jisr_home_order';
const listeners = new Set<() => void>();

/** Accepts only an exact permutation of the known cards; anything else falls back to the default. */
export function parseHomeOrder(raw: string | null): HomeCardId[] {
  try {
    const arr: unknown = raw ? JSON.parse(raw) : null;
    if (
      Array.isArray(arr) &&
      arr.length === DEFAULT_HOME_ORDER.length &&
      new Set(arr).size === arr.length &&
      arr.every((id) => DEFAULT_HOME_ORDER.includes(id as HomeCardId))
    ) {
      return normalizeWideCard(arr as HomeCardId[]);
    }
  } catch {
    // invalid JSON → default
  }
  return [...DEFAULT_HOME_ORDER];
}

export function getHomeOrder(): HomeCardId[] {
  try {
    return parseHomeOrder(localStorage.getItem(STORAGE_KEY));
  } catch {
    return [...DEFAULT_HOME_ORDER];
  }
}

export function setHomeOrder(order: HomeCardId[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(order));
  } catch {
    // ignore
  }
  for (const fn of listeners) fn();
}

// The assistant card spans both grid columns, so it can only sit before, between
// or after pairs of small cards (even index). Small cards swap with each other.
const WIDE: HomeCardId = 'assistant';

function normalizeWideCard(order: HomeCardId[]): HomeCardId[] {
  const i = order.indexOf(WIDE);
  if (i % 2 === 0) return order;
  const next = order.filter((id) => id !== WIDE);
  next.splice(i - 1, 0, WIDE);
  return next;
}

/** Returns a new order with the card at `index` moved up (-1) or down (+1); the same array if it cannot move. */
export function moveHomeCard(order: HomeCardId[], index: number, delta: -1 | 1): HomeCardId[] {
  if (order[index] === WIDE) {
    const target = index + delta * 2;
    if (target < 0 || target >= order.length) return order;
    const next = order.filter((id) => id !== WIDE);
    next.splice(target, 0, WIDE);
    return next;
  }
  let target = index + delta;
  if (order[target] === WIDE) target += delta;
  if (target < 0 || target >= order.length) return order;
  const next = [...order];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export function subscribeHomeOrder(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
