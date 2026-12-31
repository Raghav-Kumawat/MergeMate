import * as path from 'node:path';
import { readFile } from 'node:fs/promises';

const UPLOADS_DIR = path.resolve('uploads');

export async function downloadAttachment(requestedPath: string): Promise<string> {
  const filePath = path.join(UPLOADS_DIR, requestedPath);
  return readFile(filePath, 'utf8');
}
