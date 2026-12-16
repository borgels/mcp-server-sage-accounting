import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { SageClient, type SageClientOptions } from './sage/client.js';
import { registerTools } from './tools/sage.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: SageClient;
  clientOptions?: SageClientOptions;
}

let defaultClient: SageClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): SageClient {
  defaultClient ??= new SageClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'sage',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new SageClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
