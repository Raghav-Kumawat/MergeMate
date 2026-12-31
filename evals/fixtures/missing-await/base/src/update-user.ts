import { writeAuditLog } from './audit.js';
import { db } from './db.js';

export interface UserUpdate {
  name?: string;
  email?: string;
}

export async function updateUser(userId: string, updates: UserUpdate) {
  const user = await db.updateUser(userId, updates);
  return user;
}
