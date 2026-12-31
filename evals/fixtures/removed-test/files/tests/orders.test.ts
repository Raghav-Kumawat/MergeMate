import { describe, expect, it } from 'vitest';
import { cancelOrder, type Order } from '../src/orders.js';

describe('cancelOrder', () => {
  it('cancels open orders', () => {
    const order: Order = { id: '1', status: 'open' };
    expect(cancelOrder(order, 'changed mind').status).toBe('cancelled');
  });
});
