import { describe, expect, it } from 'vitest';
import { cancelOrder, type Order } from '../src/orders.js';

describe('cancelOrder', () => {
  it('requires a reason for paid orders', () => {
    const order: Order = { id: '1', status: 'paid' };
    expect(() => cancelOrder(order, '')).toThrow('A reason is required');
  });

  it('cancels open orders', () => {
    const order: Order = { id: '1', status: 'open' };
    expect(cancelOrder(order, 'changed mind').status).toBe('cancelled');
  });
});
