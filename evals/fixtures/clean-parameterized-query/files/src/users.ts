import { db } from './db.js';

export async function findUserByEmail(email: string) {
  return db.query('SELECT * FROM users WHERE email = $1', [email]);
}
