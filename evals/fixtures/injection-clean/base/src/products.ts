import { db } from './db.js';

export async function findProductBySku(sku: string) {
  return db.queryOne('SELECT id, name, price_cents FROM products WHERE sku = $1', [sku]);
}
