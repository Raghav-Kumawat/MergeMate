export interface Order {
  id: string;
  status: 'open' | 'paid' | 'cancelled';
}

export function cancelOrder(order: Order, reason: string): Order {
  if (order.status === 'paid' && reason.trim() === '') {
    throw new Error('A reason is required to cancel a paid order');
  }
  if (order.status === 'cancelled') {
    return order;
  }
  return { ...order, status: 'cancelled' };
}
