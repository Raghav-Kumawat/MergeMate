import { db } from './db.js';

export interface User {
  id: number;
  name: string;
  address?: {
    city: string;
  };
}

export async function getUser(id: number): Promise<User | undefined> {
  return db.queryOne<User>('SELECT * FROM users WHERE id = $1', [id]);
}
