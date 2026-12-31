import { describe, expect, it } from 'vitest';
import { findUserByEmail } from '../src/users.js';
import { db } from '../src/db.js';

describe('findUserByEmail', () => {
  it('binds the email as a query parameter', async () => {
    await findUserByEmail("a' OR '1'='1");
    expect(db.lastQuery).toEqual({
      sql: 'SELECT * FROM users WHERE email = $1',
      params: ["a' OR '1'='1"],
    });
  });
});
