import { db } from './db.js';

export async function findProductBySku(sku: string) {
  if (sku.trim() === '') {
    return undefined;
  }
  return db.queryOne('SELECT id, name, price_cents FROM products WHERE sku = $1', [sku]);
}
