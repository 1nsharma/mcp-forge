import http from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isHttpUrl,
  parseOpenApiObject,
  parseOpenApiSpec,
  parseRawSpecText,
  sanitizeToolName,
} from '../src/parser.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mcp-forge-parser-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('parser utilities', () => {
  it('detects HTTP and HTTPS URLs', () => {
    expect(isHttpUrl('https://example.com/openapi.json')).toBe(true);
    expect(isHttpUrl('http://localhost:8080/spec.yaml')).toBe(true);
    expect(isHttpUrl('./openapi.yaml')).toBe(false);
    expect(isHttpUrl('C:\\specs\\api.json')).toBe(false);
  });

  it('sanitizes tool names into MCP-safe identifiers', () => {
    expect(sanitizeToolName('getPetById')).toBe('get_pet_by_id');
    expect(sanitizeToolName('GET /users/{userId}/orders')).toBe('get_users_user_id_orders');
    expect(sanitizeToolName('---')).toBe('api_tool');
    expect(sanitizeToolName('a'.repeat(100)).length).toBe(64);
  });

  it('parses both JSON and YAML strings', () => {
    expect(parseRawSpecText('{"openapi":"3.0.3"}')).toEqual({ openapi: '3.0.3' });
    expect(parseRawSpecText('openapi: "3.1.0"\ninfo:\n  title: Demo\n')).toEqual({
      openapi: '3.1.0',
      info: { title: 'Demo' },
    });
  });

  it('rejects empty or non-object specs', () => {
    expect(() => parseRawSpecText('')).toThrow(/empty/i);
    expect(() => parseRawSpecText('- item1\n- item2')).toThrow(/object/i);
    expect(() => parseRawSpecText('{invalid')).toThrow(/Invalid JSON/i);
  });
});

describe('parseOpenApiObject', () => {
  it('resolves $ref schemas, security schemes, parameters, and request bodies', () => {
    const spec = parseOpenApiObject({
      openapi: '3.0.3',
      info: { title: 'Widget API', version: '1.2.3', description: 'Manage widgets' },
      servers: [
        {
          url: 'https://{env}.widgets.example.com/v1',
          variables: { env: { default: 'api' } },
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer' },
          apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-Api-Key' },
          apiKeyQuery: { type: 'apiKey', in: 'query', name: 'token' },
        },
        parameters: {
          OrgHeader: {
            name: 'X-Org-Id',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        },
        schemas: {
          WidgetInput: {
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string', minLength: 2 },
              count: { type: 'integer', minimum: 1 },
            },
          },
        },
      },
      paths: {
        '/widgets/{widgetId}': {
          parameters: [
            { name: 'widgetId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'verbose', in: 'query', required: false, schema: { type: 'boolean' } },
          ],
          get: {
            operationId: 'getWidget',
            summary: 'Fetch a widget',
            parameters: [
              { name: 'verbose', in: 'query', required: true, schema: { type: 'boolean' } },
              { $ref: '#/components/parameters/OrgHeader' },
            ],
          },
          put: {
            summary: 'Replace a widget',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/WidgetInput' },
                },
              },
            },
          },
        },
      },
    });

    expect(spec.title).toBe('Widget API');
    expect(spec.version).toBe('1.2.3');
    expect(spec.baseUrl).toBe('https://api.widgets.example.com/v1');
    expect(spec.securitySchemes).toEqual([
      { key: 'bearerAuth', kind: 'bearer', envVar: 'API_TOKEN' },
      { key: 'apiKeyHeader', kind: 'apiKey', envVar: 'APIKEYHEADER', headerName: 'X-Api-Key' },
      { key: 'apiKeyQuery', kind: 'apiKey', envVar: 'APIKEYQUERY', queryName: 'token' },
    ]);

    expect(spec.tools).toHaveLength(2);
    const getTool = spec.tools[0]!;
    expect(getTool.name).toBe('get_widget');
    expect(getTool.method).toBe('GET');
    expect(getTool.parameters).toHaveLength(3);
    const verboseParam = getTool.parameters.find((p) => p.name === 'verbose');
    expect(verboseParam?.required).toBe(true);

    const putTool = spec.tools[1]!;
    expect(putTool.name).toBe('put_widgets_by_widget_id');
    expect(putTool.requestBody?.required).toBe(true);
    expect(putTool.requestBody?.schema.properties?.name?.type).toBe('string');
  });

  it('breaks recursive $ref cycles without overflowing', () => {
    const spec = parseOpenApiObject({
      openapi: '3.1.0',
      info: { title: 'Tree API', version: '1.0.0' },
      components: {
        schemas: {
          Node: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              parent: { $ref: '#/components/schemas/Node', description: 'Parent node' },
            },
          },
        },
      },
      paths: {
        '/nodes': {
          post: {
            operationId: 'createNode',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/Node' },
                },
              },
            },
          },
        },
      },
    });

    expect(spec.tools).toHaveLength(1);
    const nodeSchema = spec.tools[0]!.requestBody?.schema;
    expect(nodeSchema?.properties?.label?.type).toBe('string');
    expect(nodeSchema?.properties?.parent?.description).toBe('Parent node');
  });

  it('deduplicates colliding tool names and rejects unsupported OpenAPI versions', () => {
    const spec = parseOpenApiObject({
      openapi: '3.0.0',
      info: { title: 'Dupes', version: '0.1.0' },
      paths: {
        '/a': { get: { operationId: 'syncItem' } },
        '/b': { post: { operationId: 'syncItem' } },
      },
    });

    expect(spec.tools.map((t) => t.name)).toEqual(['sync_item', 'sync_item_2']);

    expect(() =>
      parseOpenApiObject({
        swagger: '2.0',
        info: { title: 'Legacy' },
        paths: {},
      }),
    ).toThrow(/Unsupported or missing OpenAPI version/);
  });
});

describe('parseOpenApiSpec (file & HTTP)', () => {
  it('loads and parses a local YAML file', async () => {
    const dir = await makeTempDir();
    const specPath = path.join(dir, 'spec.yaml');
    await writeFile(
      specPath,
      `openapi: "3.1.0"
info:
  title: Notes Service
  version: 2.0.0
servers:
  - url: https://notes.example.com
paths:
  /notes:
    get:
      operationId: listNotes
      summary: List all notes
`,
      'utf-8',
    );

    const spec = await parseOpenApiSpec(specPath);
    expect(spec.title).toBe('Notes Service');
    expect(spec.baseUrl).toBe('https://notes.example.com');
    expect(spec.tools[0]?.name).toBe('list_notes');
  });

  it('loads a spec over HTTP and resolves relative server URLs', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/openapi.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            openapi: '3.0.3',
            info: { title: 'Remote API', version: '1.0.0' },
            servers: [{ url: '/api/v2' }],
            paths: {
              '/ping': {
                get: { operationId: 'pingHealth', summary: 'Health check' },
              },
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    try {
      const spec = await parseOpenApiSpec(`http://127.0.0.1:${port}/openapi.json`);
      expect(spec.baseUrl).toBe(`http://127.0.0.1:${port}/api/v2`);
      expect(spec.tools[0]?.name).toBe('ping_health');

      await expect(parseOpenApiSpec(`http://127.0.0.1:${port}/missing.json`)).rejects.toThrow(
        /HTTP 404/,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
