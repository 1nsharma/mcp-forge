import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateMcpServer, sanitizePackageName, schemaToZodCode } from '../src/generator.js';
import type { ParsedSpec } from '../src/types.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-forge-gen-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const sampleSpec: ParsedSpec = {
  title: 'Acme Tasks API',
  version: '1.0.0',
  description: 'Task tracking API',
  baseUrl: 'https://api.acme.test',
  securitySchemes: [{ key: 'bearerAuth', kind: 'bearer', envVar: 'API_TOKEN' }],
  tools: [
    {
      name: 'get_task',
      method: 'GET',
      path: '/tasks/{id}',
      summary: 'Get task by ID',
      description: 'Fetch a single task',
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          description: 'Task ID',
          schema: { type: 'string', format: 'uuid' },
        },
        {
          name: 'id',
          in: 'query',
          required: false,
          description: 'Filter override ID',
          schema: { type: 'integer', minimum: 1 },
        },
      ],
    },
    {
      name: 'create_task',
      method: 'POST',
      path: '/tasks',
      summary: 'Create a task',
      description: 'Create a new task',
      parameters: [],
      requestBody: {
        required: true,
        contentType: 'application/json',
        description: 'New task payload',
        schema: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 120 },
            priority: { type: 'string', enum: ['low', 'medium', 'high'] },
          },
        },
      },
    },
  ],
};

describe('generator utilities', () => {
  it('sanitizes package names', () => {
    expect(sanitizePackageName('My Cool API v2!')).toBe('my-cool-api-v2');
    expect(sanitizePackageName('___')).toBe('mcp-api-server');
  });

  it('converts OpenAPI schemas into accurate Zod expressions', () => {
    expect(schemaToZodCode({ type: 'string', format: 'email', minLength: 5 })).toBe(
      'z.string().email().min(5)',
    );
    expect(schemaToZodCode({ type: 'integer', minimum: 0, maximum: 100 })).toBe(
      'z.number().int().min(0).max(100)',
    );
    expect(schemaToZodCode({ type: ['string', 'null'] })).toBe('z.string().nullable()');
    expect(schemaToZodCode({ type: 'string', enum: ['a', 'b'] })).toBe('z.enum(["a", "b"])');
    expect(
      schemaToZodCode({
        type: 'array',
        items: { type: 'boolean' },
        minItems: 1,
      }),
    ).toBe('z.array(z.boolean()).min(1)');
    expect(
      schemaToZodCode({
        allOf: [
          { type: 'object', required: ['a'], properties: { a: { type: 'string' } } },
          { type: 'object', properties: { b: { type: 'number' } } },
        ],
      }),
    ).toBe('z.object({ a: z.string(), b: z.number().optional() })');
  });
});

describe('generateMcpServer', () => {
  it('supports dry-run without writing files to disk', async () => {
    const dir = await makeTempDir();
    const outDir = path.join(dir, 'dry-out');

    const result = await generateMcpServer(sampleSpec, {
      name: 'acme-tasks-mcp',
      outDir,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.toolCount).toBe(2);
    expect(result.files.map((f) => f.path)).toEqual([
      'package.json',
      'tsconfig.json',
      '.gitignore',
      '.env.example',
      'README.md',
      'src/index.ts',
    ]);

    await expect(access(outDir)).rejects.toThrow();
  });

  it('writes complete server artifacts and disambiguates colliding parameter keys', async () => {
    const dir = await makeTempDir();
    const outDir = path.join(dir, 'acme-tasks-mcp');

    const result = await generateMcpServer(sampleSpec, {
      name: 'acme-tasks-mcp',
      outDir,
    });

    expect(result.dryRun).toBe(false);
    const indexTs = await readFile(path.join(outDir, 'src/index.ts'), 'utf-8');
    const envExample = await readFile(path.join(outDir, '.env.example'), 'utf-8');
    const pkgJson = JSON.parse(await readFile(path.join(outDir, 'package.json'), 'utf-8')) as {
      name: string;
      dependencies: Record<string, string>;
    };

    expect(pkgJson.name).toBe('acme-tasks-mcp');
    expect(pkgJson.dependencies['@modelcontextprotocol/sdk']).toBeDefined();
    expect(pkgJson.dependencies.zod).toBeDefined();
    expect(envExample).toContain('BASE_URL=https://api.acme.test');
    expect(envExample).toContain('API_TOKEN=');
    expect(indexTs).toContain('id: z.string().uuid().describe("Task ID")');
    expect(indexTs).toContain('query_id: z.number().int().min(1).describe("Filter override ID").optional()');
    expect(indexTs).toContain('server.registerTool(');
  });
});
