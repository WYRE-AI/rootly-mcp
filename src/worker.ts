/**
 * Stateless Rootly MCP over Streamable HTTP on Cloudflare Workers.
 * Except for OPTIONS, /mcp requires X-Gateway-S2S signed with CONDUIT_S2S_SECRET
 * in every auth mode. Only local development with MCP_ALLOW_INSECURE_DEV=1
 * permits an empty secret. Short secrets and known placeholders always fail.
 * Gateway mode requires X-Rootly-Api-Token per request. The default mode uses
 * ROOTLY_API_TOKEN. Health probes stay open and CORS origins require an exact match.
 */
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createServer } from './server.js';
import { KNOWN_PLACEHOLDER_SECRETS, S2S_HEADER, verifyS2sHeader } from './s2s-verify.js';
import { logger } from './utils/logger.js';

const MIN_S2S_SECRET_LENGTH = 32;

/** Worker bindings: vendor credentials, AUTH_MODE, CONDUIT_S2S_SECRET, CORS_ALLOWED_ORIGINS and the local-development flag MCP_ALLOW_INSECURE_DEV. */
export interface Env {
  ROOTLY_API_TOKEN?: string;
  AUTH_MODE?: string;
  CONDUIT_S2S_SECRET?: string;
  MCP_ALLOW_INSECURE_DEV?: string;
  CORS_ALLOWED_ORIGINS?: string;
  LOG_LEVEL?: string;
}

function withCors(response: Response, request: Request, env: Env): Response {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, X-Gateway-S2S, Mcp-Session-Id, MCP-Protocol-Version, X-Rootly-Api-Token');
  headers.set('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  headers.delete('Access-Control-Allow-Origin');
  if (env.CORS_ALLOWED_ORIGINS) {
    const vary = headers.get('Vary')?.split(',');
    if (!vary?.some(field => field.trim().toLowerCase() === 'origin')) {
      headers.append('Vary', 'Origin');
    }
    const origin = request.headers.get('Origin');
    if (origin && origin !== '*' &&
        env.CORS_ALLOWED_ORIGINS.split(',').some(entry => entry.trim() === origin)) {
      headers.set('Access-Control-Allow-Origin', origin);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return withCors(await handleRequest(request, env), request, env);
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 });

  const { pathname } = new URL(request.url);
  if (pathname === '/health' || pathname === '/healthz') {
    return Response.json({
      status: 'ok',
      transport: 'cloudflare-worker',
      timestamp: new Date().toISOString(),
    });
  }

  if (pathname !== '/mcp') {
    return Response.json({ error: 'Not found', endpoints: ['/mcp', '/health', '/healthz'] }, { status: 404 });
  }

  const secret = env.CONDUIT_S2S_SECRET?.trim() ?? '';
  if ((secret.length > 0 && secret.length < MIN_S2S_SECRET_LENGTH) ||
      KNOWN_PLACEHOLDER_SECRETS.has(secret.toLowerCase()) ||
      (!secret && env.MCP_ALLOW_INSECURE_DEV !== '1')) {
    return Response.json({ error: 'CONDUIT_S2S_SECRET is not configured with a real secret.' }, { status: 503 });
  }
  if (secret && !verifyS2sHeader(request.headers.get(S2S_HEADER) ?? undefined, secret)) {
    return Response.json({
      error: 'Missing or invalid X-Gateway-S2S header: this endpoint only accepts requests signed by the gateway.',
    }, { status: 401 });
  }

  const mode = env.AUTH_MODE || 'env';
  if (mode !== 'env' && mode !== 'gateway') {
    return Response.json({ error: 'Invalid AUTH_MODE: expected "env" or "gateway".' }, { status: 400 });
  }
  const gateway = mode === 'gateway';
  const token = gateway ? request.headers.get('X-Rootly-Api-Token') ?? undefined : env.ROOTLY_API_TOKEN;
  if (gateway && !token) {
    return Response.json({
      error: 'Unauthorized: missing required gateway credential header x-rootly-api-token',
    }, { status: 401 });
  }

  // Keep the token local to this request across concurrent Worker invocations.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });
  const server = createServer(token);
  await server.connect(transport);

  logger.info('Cloudflare Worker handling request');
  return transport.handleRequest(request);
}
