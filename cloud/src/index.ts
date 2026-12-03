import { DirectoryBackupGateway } from '@cloudflare/sandbox';
import {
  CLOUD_CONTRACT,
  CLOUD_SERVICE,
  CloudExecRequestSchema,
  type CloudSecrets,
  HostNameSchema,
} from '../../src/core/host.ts';
import { isAuthorized } from './auth.ts';
import { Box } from './box.ts';
import type { Env } from './env.ts';
import { heldSecretNames, Outbound, type Secrets } from './outbound.ts';
import { streamed } from './streamed.ts';

export { Box, DirectoryBackupGateway, Outbound };

// ---------------------------------------------------------------------------
// The Worker's front door
// ---------------------------------------------------------------------------
//
// Every route checks the pairing token before any Durable Object is touched.
//   GET  /version            the service and its contract number
//   GET  /secrets            the names of the secrets the Worker holds, never values
//   POST /box/<name>/start   start the box, restoring its latest backup
//   POST /box/<name>/exec    run one argv as the box's user
//   POST /box/<name>/stop    back up, then stop the container
//   POST /box/<name>/destroy stop the container with no backup
//   GET  /box/<name>/state   running, alarm, backups and the alarm's log

const BOX_ROUTE = /^\/box\/([^/]+)\/(start|exec|stop|destroy|state)$/;

const text = (body: string, status: number, headers: Record<string, string> = {}): Response =>
  new Response(`${body}\n`, { status, headers });

async function boxRoute(request: Request, env: Env, name: string, action: string) {
  const method = action === 'state' ? 'GET' : 'POST';
  if (request.method !== method) return text('Method not allowed', 405, { allow: method });
  const box = env.BOX.getByName(name);
  switch (action) {
    case 'exec': {
      let parsed: unknown;
      try {
        parsed = await request.json();
      } catch {
        return text('The body is not JSON', 400);
      }
      const body = CloudExecRequestSchema.safeParse(parsed);
      if (!body.success) return text('The body is not an exec request', 400);
      return streamed(() => box.exec(body.data));
    }
    case 'start':
      return streamed(() => box.start());
    case 'stop':
      return streamed(() => box.stop());
    case 'destroy':
      return Response.json(await box.destroy());
    default:
      return Response.json(await box.state());
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (!isAuthorized(request, env.PAIRING_TOKEN)) return text('Unauthorized', 401);
    const url = new URL(request.url);
    if (url.pathname === '/version') {
      if (request.method !== 'GET') return text('Method not allowed', 405, { allow: 'GET' });
      return Response.json({ service: CLOUD_SERVICE, contract: CLOUD_CONTRACT });
    }
    if (url.pathname === '/secrets') {
      if (request.method !== 'GET') return text('Method not allowed', 405, { allow: 'GET' });
      const body: CloudSecrets = { names: heldSecretNames(env as unknown as Secrets) };
      return Response.json(body);
    }
    const match = BOX_ROUTE.exec(url.pathname);
    if (match === null) return text('Not found', 404);
    const [, name = '', action = ''] = match;
    if (!HostNameSchema.safeParse(name).success) return text('Bad box name', 400);
    try {
      return await boxRoute(request, env, name, action);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`route ${action} failed: ${message}`);
      return Response.json({ error: message }, { status: 500 });
    }
  },
} satisfies ExportedHandler<Env>;
