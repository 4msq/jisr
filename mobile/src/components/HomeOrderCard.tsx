import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, LayoutGrid } from 'lucide-react';
import {
  DEFAULT_HOME_ORDER,
  DEFAULT_SECTION_ORDER,
  HOME_CARDS,
  HOME_SECTIONS,
  getHomeOrder,
  getSectionOrder,
  moveHomeCard,
  setHomeOrder,
  setSectionOrder,
  subscribeHomeOrder,
} from '../lib/homeOrder';
import { hapticTap } from '../ui/routes';

interface OrderListProps<T extends string> {
  title: string;
  testId: string;
  order: T[];
  labels: ReadonlyArray<{ id: T; label: string }>;
  onChange: (order: T[]) => void;
}

function OrderList<T extends string>({ title, testId, order, labels, onChange }: OrderListProps<T>) {
  const labelOf = (id: T) => labels.find((l) => l.id === id)?.label ?? id;
  const move = (index: number, delta: -1 | 1) => {
    hapticTap(6);
    onChange(moveHomeCard(order, index, delta));
  };
  return (
    <div className="col" style={{ gap: 6 }}>
      <span className="muted" style={{ fontSize: '0.85rem', fontWeight: 600 }}>{title}</span>
      <div className="list-group" data-testid={testId}>
        {order.map((id, index) => (
          <div key={id} className="list-row">
            <span>{labelOf(id)}</span>
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="icon-btn"
                aria-label={`رفع ${labelOf(id)}`}
                disabled={index === 0}
                onClick={() => move(index, -1)}
              >
                <ChevronUp size={18} />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`تنزيل ${labelOf(id)}`}
                disabled={index === order.length - 1}
                onClick={() => move(index, 1)}
              >
                <ChevronDown size={18} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export const HomeOrderCard: React.FC = () => {
  const [cards, setCards] = useState(getHomeOrder);
  const [sections, setSections] = useState(getSectionOrder);
  useEffect(
    () =>
      subscribeHomeOrder(() => {
        setCards(getHomeOrder());
        setSections(getSectionOrder());
      }),
    []
  );

  const isDefault =
    cards.every((id, i) => id === DEFAULT_HOME_ORDER[i]) &&
    sections.every((id, i) => id === DEFAULT_SECTION_ORDER[i]);

  return (
    <div className="card col">
      <div className="row-between">
        <div className="row">
          <LayoutGrid size={19} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0 }}>ترتيب الصفحة الرئيسية</h2>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={isDefault}
          onClick={() => {
            setSectionOrder([...DEFAULT_SECTION_ORDER]);
            setHomeOrder([...DEFAULT_HOME_ORDER]);
          }}
        >
          الترتيب الأصلي
        </button>
      </div>
      <OrderList
        title="أقسام الصفحة"
        testId="home-section-order-list"
        order={sections}
        labels={HOME_SECTIONS}
        onChange={setSectionOrder}
      />
      <OrderList
        title="البطاقات السريعة"
        testId="home-order-list"
        order={cards}
        labels={HOME_CARDS}
        onChange={setHomeOrder}
      />
    </div>
  );
};
