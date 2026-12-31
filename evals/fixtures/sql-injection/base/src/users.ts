import { db } from './db.js';

export interface User {
  id: number;
  name: string;
  email: string;
}

export async function getUser(id: number): Promise<User | undefined> {
  const rows = await db.query<User>('SELECT * FROM users WHERE id = $1', [id]);
  return rows[0];
}
