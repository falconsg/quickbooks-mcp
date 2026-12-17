/**
 * `npm run demo:web`: the real approvals page and MCP endpoint on this computer,
 * with the made-up company. Google sign-in is skipped here, in the demo only.
 */
import { createServer, type IncomingMessage } from 'node:http';
import { mcpApiHandler } from '../src/mcp/handler';
import { APPROVAL_PATHS, createSession, handleApprovals } from '../src/web/approvals';
import { redirect } from '../src/web/cookies';
import { DEMO_PERSON, demoEnvironment } from './environment';

const PORT = Number(process.env.PORT ?? 8788);
const ORIGIN = `http://localhost:${PORT}`;

async function toRequest(message: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers)) if (value) headers.set(name, String(value));
  const hasBody = message.method !== 'GET' && message.method !== 'HEAD';
  return new Request(ORIGIN + message.url, { method: message.method, headers, ...(hasBody ? { body: Buffer.concat(chunks) } : {}) });
}

export async function run(): Promise<void> {
  const demo = await demoEnvironment();
  // The MCP handler builds its own services, so send its QuickBooks calls to the made-up company.
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: string, init?: RequestInit) =>
    String(input).includes('.intuit.com') ? demo.books.fetch(String(input), init) : realFetch(input, init)) as typeof fetch;
  await seed(demo);

  const server = createServer(async (message, reply) => {
    try {
      const request = await toRequest(message);
      const { pathname } = new URL(request.url);
      let response: Response;
      if (message.headers.host !== `localhost:${PORT}` && message.headers.host !== `127.0.0.1:${PORT}`) {
        response = new Response('This demo only answers on localhost', { status: 421 });
      } else if (pathname === '/mcp') {
        const ctx = { props: { email: DEMO_PERSON }, waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
        response = await mcpApiHandler.fetch(request, demo.env, ctx);
      } else if (pathname === '/login') {
        response = redirect('/approvals', [await createSession(demo.vault, DEMO_PERSON)]);
      } else if (APPROVAL_PATHS.includes(pathname)) {
        response = await handleApprovals(request, demo.env, demo.services);
      } else {
        response = pathname === '/' ? redirect('/approvals') : new Response('Not found', { status: 404 });
      }
      for (const [name, value] of response.headers) if (name !== 'set-cookie') reply.setHeader(name, value);
      reply.setHeader('set-cookie', response.headers.getSetCookie());
      reply.writeHead(response.status).end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      console.error(error);
      reply.writeHead(500).end('Demo error');
    }
  });
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Approvals page:   ${ORIGIN}/approvals`);
    console.log(`For Claude Code:  claude mcp add --transport http quickbooks-demo ${ORIGIN}/mcp`);
    console.log('Everything is made up and forgotten when you stop it (Ctrl+C).');
  });
}

async function seed({ services }: Awaited<ReturnType<typeof demoEnvironment>>): Promise<void> {
  const propose = (tx: Parameters<typeof services.proposals.propose>[0]) => services.proposals.propose(tx, DEMO_PERSON);
  const line = (accountId: string, cents: number, description: string, customerId: string | null = null) => ({ accountId, cents, description, customerId });
  const base = { bankAccountId: '35', vendorId: null, memo: '' };
  await propose({ ...base, kind: 'expense', date: '2026-12-10', vendorId: '11', lines: [line('60', 41250, 'Compressor parts')] });
  await propose({ ...base, kind: 'expense', date: '2026-12-15', vendorId: '12', memo: 'Van 2, week 50', lines: [line('61', 8640, 'Fuel'), line('62', 2199, 'Tire gauge')] });
  await propose({
    ...base,
    kind: 'deposit',
    date: '2026-12-16',
    memo: 'Checks from Tuesday',
    lines: [line('80', 32500, 'Furnace repair', '21'), line('81', 18900, 'Yearly plan', '22')],
  });
}
