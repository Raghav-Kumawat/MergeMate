import { db } from './db.js';

export interface Invoice {
  id: string;
  customerId: string;
  totalCents: number;
}
