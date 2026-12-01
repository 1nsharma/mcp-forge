import { execFile } from 'node:child_process';
import http from 'node:http';
import { access, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-forge-int-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function createIoRecorder() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      stdout: (msg: string) => stdout.push(msg),
      stderr: (msg: string) => stderr.push(msg),
    },
    stdout,
    stderr,
  };
}

describe('CLI integration', () => {
  it('prints help and version cleanly', async () => {
    const helpRec = createIoRecorder();
    expect(await runCli(['--help'], helpRec.io)).toBe(0);
    expect(helpRec.stdout.join('\n')).toContain('mcp-forge init <openapi-url-or-file>');

    const verRec = createIoRecorder();
    expect(await runCli(['--version'], verRec.io)).toBe(0);
    expect(verRec.stdout[0]).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('returns non-zero exit code for invalid invocations', async () => {
    const unknownRec = createIoRecorder();
    expect(await runCli(['bogus'], unknownRec.io)).toBe(1);
    expect(unknownRec.stderr.join('\n')).toContain('Unknown command');

    const missingRec = createIoRecorder();
    expect(await runCli(['init'], missingRec.io)).toBe(1);
    expect(missingRec.stderr.join('\n')).toContain('Missing <openapi-url-or-file>');
  });

  it('supports --dry-run without creating output directory', async () => {
    const dir = await makeTempDir();
    const specPath = path.join(dir, 'api.yaml');
    const outDir = path.join(dir, 'preview-out');

    await writeFile(
      specPath,
      `openapi: "3.0.3"
info:
  title: Dry Run API
  version: 0.1.0
paths:
  /health:
    get:
      operationId: checkHealth
      summary: Health endpoint
`,
      'utf-8',
    );

    const rec = createIoRecorder();
    const code = await runCli(['init', specPath, '--out', outDir, '--name', 'dry-mcp', '--dry-run'], rec.io);

    expect(code).toBe(0);
    expect(rec.stdout.join('\n')).toContain('[dry-run]');
    expect(rec.stdout.join('\n')).toContain('dry-mcp');
    await expect(access(outDir)).rejects.toThrow();
  });

  it('generates, compiles, and executes a real MCP server over stdio', async () => {
    const dir = await makeTempDir();
    const specPath = path.join(dir, 'items-api.json');
    const outDir = path.join(dir, 'items-mcp');

    // Start a real local HTTP API to receive tool requests from the generated MCP server.
    const apiServer = http.createServer(async (req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/items/42')) {
        const url = new URL(req.url, 'http://127.0.0.1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: '42',
            includeMeta: url.searchParams.get('includeMeta') === 'true',
            authHeader: req.headers.authorization ?? null,
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/items') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as { name: string };
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ created: true, name: body.name }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    await new Promise<void>((resolve) => apiServer.listen(0, '127.0.0.1', () => resolve()));
    const address = apiServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    await writeFile(
      specPath,
      JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Items Service', version: '1.0.0' },
        servers: [{ url: baseUrl }],
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer' },
          },
        },
        paths: {
          '/items/{itemId}': {
            get: {
              operationId: 'getItem',
              summary: 'Get an item',
              parameters: [
                { name: 'itemId', in: 'path', required: true, schema: { type: 'string' } },
                { name: 'includeMeta', in: 'query', required: false, schema: { type: 'boolean' } },
              ],
            },
          },
          '/items': {
            post: {
              operationId: 'createItem',
              summary: 'Create an item',
              requestBody: {
                required: true,
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      required: ['name'],
                      properties: {
                        name: { type: 'string', minLength: 2 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
      'utf-8',
    );

    const rec = createIoRecorder();
    const exitCode = await runCli(['init', specPath, '--out', outDir, '--name', 'items-mcp'], rec.io);
    expect(exitCode).toBe(0);

    // Link workspace node_modules so the generated project compiles and runs without network access.
    const repoRoot = path.resolve(import.meta.dirname, '..');
    await symlink(
      path.join(repoRoot, 'node_modules'),
      path.join(outDir, 'node_modules'),
      'junction',
    );

    const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc');
    await execFileAsync(process.execPath, [tscBin, '-p', path.join(outDir, 'tsconfig.json')]);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(outDir, 'dist', 'index.js')],
      env: {
        ...process.env,
        BASE_URL: baseUrl,
        API_TOKEN: 'secret-test-token',
      },
      stderr: 'pipe',
    });

    const client = new Client({ name: 'mcp-forge-test-client', version: '0.1.0' });

    try {
      await client.connect(transport);

      const listResult = await client.listTools();
      expect(listResult.tools.map((t) => t.name)).toEqual(['get_item', 'create_item']);

      const getResult = await client.callTool({
        name: 'get_item',
        arguments: { itemId: '42', includeMeta: true },
      });
      const getText = (getResult.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
      const parsedGet = JSON.parse(getText) as {
        status: number;
        data: { id: string; includeMeta: boolean; authHeader: string };
      };
      expect(parsedGet.status).toBe(200);
      expect(parsedGet.data).toEqual({
        id: '42',
        includeMeta: true,
        authHeader: 'Bearer secret-test-token',
      });

      const postResult = await client.callTool({
        name: 'create_item',
        arguments: { body: { name: 'Sprocket' } },
      });
      const postText = (postResult.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
      const parsedPost = JSON.parse(postText) as {
        status: number;
        data: { created: boolean; name: string };
      };
      expect(parsedPost.status).toBe(201);
      expect(parsedPost.data).toEqual({ created: true, name: 'Sprocket' });

      // Verify Zod input validation rejects invalid input (minLength: 2).
      const invalidResult = await client.callTool({
        name: 'create_item',
        arguments: { body: { name: 'x' } },
      });
      expect(invalidResult.isError).toBe(true);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    }
  }, 30_000);
});
