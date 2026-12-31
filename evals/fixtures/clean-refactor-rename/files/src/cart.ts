import { formatCurrency } from './format.js';

export interface CartSummary {
  itemCount: number;
  totalCents: number;
}

export function describeCart(cart: CartSummary): string {
  return `${cart.itemCount} items - ${formatCurrency(cart.totalCents)}`;
}
