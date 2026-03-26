#!/usr/bin/env node

import express, { Request, Response } from 'express';
import cors from 'cors';
import { randomUUID } from 'node:crypto';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import dotenv from 'dotenv';

dotenv.config();

import { registerCourseTools } from './tools/courses.js';
import { registerAssignmentTools } from './tools/assignments.js';
import { registerSubmissionTools } from './tools/submissions.js';
import { registerModuleTools } from './tools/modules.js';
import { registerDiscussionTools } from './tools/discussions.js';
import { registerSearchTools } from './tools/search.js';

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';

/**
 * Optional URL prefix (no trailing slash), e.g. "/canvas" so SSE is at /canvas/sse.
 * Use when the app sits behind a reverse proxy or you want paths like mcp.example.com/canvas/sse.
 */
function normalizeBasePath(raw: string | undefined): string {
  if (!raw) return '';
  const t = raw.trim();
  if (!t) return '';
  const withLeading = t.startsWith('/') ? t : `/${t}`;
  return withLeading.replace(/\/+$/, '') || '';
}

const BASE_PATH = normalizeBasePath(process.env.BASE_PATH);
const MESSAGE_PATH = `${BASE_PATH}/message`;
const SSE_PATH = `${BASE_PATH}/sse`;
const MCP_HTTP_PATH = `${BASE_PATH}/mcp`;

/** Active SSE sessions: POST .../message routes here by sessionId */
const sseSessions = new Map<
  string,
  { transport: SSEServerTransport; server: McpServer }
>();

function validateEnvironment(): void {
  const requiredVars = ['CANVAS_API_TOKEN', 'CANVAS_BASE_URL'];
  const missing = requiredVars.filter((v) => !process.env[v]);

  if (missing.length > 0) {
    console.error(`Error: Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
}

function isInitializeRequest(message: unknown): boolean {
  return (message as { method?: string }).method === 'initialize';
}

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: 'canvas-lms',
    version: '1.0.0',
  });

  registerCourseTools(server);
  registerAssignmentTools(server);
  registerSubmissionTools(server);
  registerModuleTools(server);
  registerDiscussionTools(server);
  registerSearchTools(server);

  return server;
}

async function main(): Promise<void> {
  validateEnvironment();

  const app = express();
  app.use(cors());
  app.use(express.json());

  const streamableTransports: Record<string, StreamableHTTPServerTransport> = {};

  const routes = express.Router();

  // --- SSE (e.g. Poke): GET .../sse, then POST JSON-RPC to .../message?sessionId=... ---
  routes.get('/sse', async (req: Request, res: Response) => {
    const transport = new SSEServerTransport(MESSAGE_PATH, res);
    const server = createMcpServer();
    const sessionId = transport.sessionId;

    sseSessions.set(sessionId, { transport, server });

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      sseSessions.delete(sessionId);
      void server.close().catch(() => {});
    };

    res.on('close', cleanup);

    try {
      await server.connect(transport);
    } catch (error) {
      console.error('SSE MCP connect error:', error);
      cleanup();
      if (!res.headersSent) {
        res.status(500).end('Failed to start MCP session');
      }
    }
  });

  routes.post('/message', async (req: Request, res: Response) => {
    const sessionId =
      typeof req.query.sessionId === 'string' ? req.query.sessionId : undefined;
    if (!sessionId) {
      res.status(400).send('Missing sessionId');
      return;
    }
    const session = sseSessions.get(sessionId);
    if (!session) {
      res.status(404).send('Unknown or expired session');
      return;
    }
    await session.transport.handlePostMessage(req, res, req.body);
  });

  // --- Streamable HTTP MCP: POST/GET /mcp (optional; some clients use this instead of SSE) ---
  routes.post('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (sessionId && streamableTransports[sessionId]) {
      await streamableTransports[sessionId].handleRequest(req, res, req.body);
      return;
    }

    if (!sessionId && isInitializeRequest(req.body)) {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id: string) => {
          streamableTransports[id] = transport;
        },
      });

      transport.onclose = () => {
        if (transport.sessionId) {
          delete streamableTransports[transport.sessionId];
        }
      };

      const server = createMcpServer();
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    res.status(400).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Invalid session or request' },
      id: null,
    });
  });

  routes.get('/mcp', async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string;
    if (sessionId && streamableTransports[sessionId]) {
      await streamableTransports[sessionId].handleRequest(req, res);
    } else {
      res.status(400).send('Invalid session');
    }
  });

  routes.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'canvas-mcp', basePath: BASE_PATH || '/' });
  });

  if (BASE_PATH) {
    app.use(BASE_PATH, routes);
  } else {
    app.use(routes);
  }

  // Load balancers often probe /health at the site root
  app.get('/health', (_req: Request, res: Response) => {
    res.json({ status: 'ok', service: 'canvas-mcp', basePath: BASE_PATH || '/' });
  });

  app.listen(PORT, HOST, () => {
    const origin = `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
    const prefix = BASE_PATH || '';
    console.log(`Canvas MCP HTTP server on ${origin}${prefix || ''}`);
    console.log(`  SSE:     GET  ${origin}${SSE_PATH}`);
    console.log(`  Message: POST ${origin}${MESSAGE_PATH}?sessionId=...`);
    console.log(`  Streamable HTTP: ${origin}${MCP_HTTP_PATH}`);
    if (BASE_PATH) {
      console.log(`  Health (prefixed): GET ${origin}${BASE_PATH}/health`);
    }
    console.log(`  Health (root): GET ${origin}/health`);
  });
}

main().catch((error) => {
  console.error('Fatal error starting server:', error);
  process.exit(1);
});
