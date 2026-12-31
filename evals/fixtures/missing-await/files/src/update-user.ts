import { writeAuditLog } from './audit.js';
import { db } from './db.js';

export interface UserUpdate {
  name?: string;
  email?: string;
}

export async function updateUser(userId: string, updates: UserUpdate) {
  const user = await db.updateUser(userId, updates);
  writeAuditLog({ action: 'user.updated', userId, at: new Date().toISOString() });
  return user;
}
