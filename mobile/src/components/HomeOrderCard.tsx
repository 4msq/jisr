import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, LayoutGrid } from 'lucide-react';
import {
  DEFAULT_HOME_ORDER,
  HOME_CARDS,
  getHomeOrder,
  moveHomeCard,
  setHomeOrder,
  subscribeHomeOrder,
} from '../lib/homeOrder';
import { hapticTap } from '../ui/routes';

const LABELS = new Map(HOME_CARDS.map((c) => [c.id, c.label]));

export const HomeOrderCard: React.FC = () => {
  const [order, setOrder] = useState(getHomeOrder);
  useEffect(() => subscribeHomeOrder(() => setOrder(getHomeOrder())), []);

  const move = (index: number, delta: -1 | 1) => {
    hapticTap(6);
    setHomeOrder(moveHomeCard(order, index, delta));
  };
  const isDefault = order.every((id, i) => id === DEFAULT_HOME_ORDER[i]);

  return (
    <div className="card col">
      <div className="row-between">
        <div className="row">
          <LayoutGrid size={19} color="var(--primary)" />
          <h2 className="card-title" style={{ margin: 0 }}>ترتيب بطاقات الرئيسية</h2>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={isDefault}
          onClick={() => setHomeOrder([...DEFAULT_HOME_ORDER])}
        >
          الترتيب الأصلي
        </button>
      </div>
      <div className="list-group" data-testid="home-order-list">
        {order.map((id, index) => (
          <div key={id} className="list-row">
            <span>{LABELS.get(id)}</span>
            <div className="row" style={{ gap: 4 }}>
              <button
                type="button"
                className="icon-btn"
                aria-label={`رفع ${LABELS.get(id)}`}
                disabled={moveHomeCard(order, index, -1) === order}
                onClick={() => move(index, -1)}
              >
                <ChevronUp size={18} />
              </button>
              <button
                type="button"
                className="icon-btn"
                aria-label={`تنزيل ${LABELS.get(id)}`}
                disabled={moveHomeCard(order, index, 1) === order}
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
};
