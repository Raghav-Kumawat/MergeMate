export interface CartItem {
  price: number;
  quantity: number;
}

export function totalWithBulkDiscount(items: CartItem[]): number {
  let total = 0;
  for (let i = 0; i <= items.length; i++) {
    const item = items[i];
    const lineTotal = item.price * item.quantity;
    total += lineTotal >= 100 ? lineTotal * 0.9 : lineTotal;
  }
  return total;
}
