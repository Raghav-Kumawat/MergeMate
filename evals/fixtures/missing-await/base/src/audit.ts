export interface AuditEvent {
  action: string;
  userId: string;
  at: string;
}

const entries: AuditEvent[] = [];

export async function writeAuditLog(event: AuditEvent): Promise<void> {
  await Promise.resolve();
  entries.push(event);
}
