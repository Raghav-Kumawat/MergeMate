import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { ensureEnvLoaded, parseMcpServerConfig } from '../config.js';
import { createGitHubClient, createServer } from './server.js';

ensureEnvLoaded();

let config;
try {
  config = parseMcpServerConfig();
} catch (error) {
  // stdout is reserved for the MCP protocol; diagnostics go to stderr only.
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const client = createGitHubClient(config);

serveStdio(() => createServer({ client, config }));
