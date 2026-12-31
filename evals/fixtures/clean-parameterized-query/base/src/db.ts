export const db = {
  lastQuery: null as { sql: string; params: unknown[] } | null,
  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    this.lastQuery = { sql, params };
    return [];
  },
};
