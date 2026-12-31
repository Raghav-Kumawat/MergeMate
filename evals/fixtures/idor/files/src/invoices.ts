import { db } from './db.js';

export interface Invoice {
  id: string;
  customerId: string;
  totalCents: number;
}

export async function getInvoice(
  invoiceId: string,
  _currentUserId: string,
): Promise<Invoice | undefined> {
  return db.queryOne<Invoice>('SELECT * FROM invoices WHERE id = $1', [invoiceId]);
}
