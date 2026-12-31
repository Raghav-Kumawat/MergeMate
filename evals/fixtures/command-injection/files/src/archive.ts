import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);

export async function createArchive(name: string, outputDir: string): Promise<void> {
  const command = `tar -czf ${outputDir}/${name}.tar.gz ${outputDir}/${name}`;
  await execAsync(command);
}
