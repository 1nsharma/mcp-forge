import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  GeneratedFile,
  GenerateOptions,
  GenerateResult,
  OpenApiSchema,
  ParsedParameter,
  ParsedSecurityScheme,
  ParsedSpec,
  ParsedTool,
} from './types.js';

const MAX_SCHEMA_DEPTH = 8;

/**
 * Sanitizes an arbitrary string into a valid npm / MCP server package name.
 */
export function sanitizePackageName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  return (cleaned || 'mcp-api-server').slice(0, 214);
}

/**
 * Converts a string into a safe TypeScript object property key literal if needed.
 */
function formatPropertyKey(key: string): string {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

/**
 * Normalizes an OpenAPI 3.0/3.1 type array and `nullable` flag into `{ primaryType, nullable }`.
 */
function normalizeSchemaType(schema: OpenApiSchema): {
  primaryType: string | undefined;
  nullable: boolean;
} {
  let nullable = Boolean(schema.nullable);
  if (Array.isArray(schema.type)) {
    const nonNull = schema.type.filter((item) => item !== 'null');
    if (nonNull.length < schema.type.length) {
      nullable = true;
    }
    return { primaryType: nonNull[0], nullable };
  }
  return { primaryType: schema.type, nullable };
}

function applyDescriptionAndNullability(
  expr: string,
  schema: OpenApiSchema,
  nullable: boolean,
): string {
  let result = expr;
  if (nullable) {
    result = `${result}.nullable()`;
  }
  if (typeof schema.description === 'string' && schema.description.trim()) {
    const cleanDesc = schema.description.trim().replace(/\s+/g, ' ');
    result = `${result}.describe(${JSON.stringify(cleanDesc)})`;
  }
  return result;
}

/**
 * Converts an OpenAPI 3.0/3.1 JSON Schema object into a TypeScript Zod expression string.
 */
export function schemaToZodCode(schema: OpenApiSchema | undefined, depth = 0): string {
  if (!schema || depth > MAX_SCHEMA_DEPTH) {
    return 'z.unknown()';
  }

  const { primaryType, nullable } = normalizeSchemaType(schema);

  if (schema.const !== undefined) {
    return applyDescriptionAndNullability(
      `z.literal(${JSON.stringify(schema.const)})`,
      schema,
      nullable,
    );
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const nonNullValues = schema.enum.filter((val) => val !== null);
    const hasNull = nullable || nonNullValues.length < schema.enum.length;

    if (nonNullValues.length === 0) {
      return applyDescriptionAndNullability('z.null()', schema, false);
    }

    if (nonNullValues.every((val): val is string => typeof val === 'string')) {
      const tuple = `[${nonNullValues.map((val) => JSON.stringify(val)).join(', ')}]`;
      return applyDescriptionAndNullability(`z.enum(${tuple})`, schema, hasNull);
    }

    if (nonNullValues.length === 1) {
      return applyDescriptionAndNullability(
        `z.literal(${JSON.stringify(nonNullValues[0])})`,
        schema,
        hasNull,
      );
    }

    const literals = nonNullValues.map((val) => `z.literal(${JSON.stringify(val)})`);
    return applyDescriptionAndNullability(
      `z.union([${literals.join(', ')}])`,
      schema,
      hasNull,
    );
  }

  const unionBranches = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(unionBranches) && unionBranches.length > 0) {
    const nonNullBranches = unionBranches.filter((branch) => branch.type !== 'null');
    const hasNullBranch = nullable || nonNullBranches.length < unionBranches.length;

    if (nonNullBranches.length === 0) {
      return applyDescriptionAndNullability('z.null()', schema, false);
    }
    if (nonNullBranches.length === 1) {
      return applyDescriptionAndNullability(
        schemaToZodCode(nonNullBranches[0], depth + 1),
        schema,
        hasNullBranch,
      );
    }
    const members = nonNullBranches.map((branch) => schemaToZodCode(branch, depth + 1));
    return applyDescriptionAndNullability(
      `z.union([${members.join(', ')}])`,
      schema,
      hasNullBranch,
    );
  }

  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    const mergedProperties: Record<string, OpenApiSchema> = {};
    const mergedRequired = new Set<string>();
    let allObjects = true;

    for (const part of schema.allOf) {
      if (part.properties || part.type === 'object') {
        if (part.properties) {
          Object.assign(mergedProperties, part.properties);
        }
        if (Array.isArray(part.required)) {
          for (const req of part.required) {
            mergedRequired.add(req);
          }
        }
      } else {
        allObjects = false;
        break;
      }
    }

    if (allObjects) {
      return schemaToZodCode(
        {
          type: 'object',
          properties: mergedProperties,
          required: Array.from(mergedRequired),
          description: schema.description,
          nullable,
        },
        depth + 1,
      );
    }

    const [first, ...rest] = schema.allOf;
    let combined = schemaToZodCode(first, depth + 1);
    for (const item of rest) {
      combined = `${combined}.and(${schemaToZodCode(item, depth + 1)})`;
    }
    return applyDescriptionAndNullability(combined, schema, nullable);
  }

  if (primaryType === 'null') {
    return applyDescriptionAndNullability('z.null()', schema, false);
  }

  if (primaryType === 'boolean') {
    return applyDescriptionAndNullability('z.boolean()', schema, nullable);
  }

  if (primaryType === 'integer' || primaryType === 'number') {
    let expr = 'z.number()';
    if (primaryType === 'integer') {
      expr += '.int()';
    }
    if (typeof schema.minimum === 'number') {
      expr += schema.exclusiveMinimum === true ? `.gt(${schema.minimum})` : `.min(${schema.minimum})`;
    } else if (typeof schema.exclusiveMinimum === 'number') {
      expr += `.gt(${schema.exclusiveMinimum})`;
    }
    if (typeof schema.maximum === 'number') {
      expr += schema.exclusiveMaximum === true ? `.lt(${schema.maximum})` : `.max(${schema.maximum})`;
    } else if (typeof schema.exclusiveMaximum === 'number') {
      expr += `.lt(${schema.exclusiveMaximum})`;
    }
    return applyDescriptionAndNullability(expr, schema, nullable);
  }

  if (primaryType === 'string') {
    let expr = 'z.string()';
    if (schema.format === 'email') {
      expr += '.email()';
    } else if (schema.format === 'uri' || schema.format === 'url') {
      expr += '.url()';
    } else if (schema.format === 'uuid') {
      expr += '.uuid()';
    } else if (schema.format === 'date-time') {
      expr += '.datetime()';
    }
    if (typeof schema.minLength === 'number') {
      expr += `.min(${schema.minLength})`;
    }
    if (typeof schema.maxLength === 'number') {
      expr += `.max(${schema.maxLength})`;
    }
    if (typeof schema.pattern === 'string') {
      expr += `.regex(new RegExp(${JSON.stringify(schema.pattern)}))`;
    }
    return applyDescriptionAndNullability(expr, schema, nullable);
  }

  if (primaryType === 'array' || schema.items !== undefined) {
    const itemSchema =
      typeof schema.items === 'object' && schema.items !== null
        ? schemaToZodCode(schema.items, depth + 1)
        : 'z.unknown()';
    let expr = `z.array(${itemSchema})`;
    if (typeof schema.minItems === 'number') {
      expr += `.min(${schema.minItems})`;
    }
    if (typeof schema.maxItems === 'number') {
      expr += `.max(${schema.maxItems})`;
    }
    return applyDescriptionAndNullability(expr, schema, nullable);
  }

  if (primaryType === 'object' || schema.properties !== undefined || schema.additionalProperties !== undefined) {
    const properties = schema.properties ?? {};
    const entries = Object.entries(properties);
    const requiredSet = new Set(schema.required ?? []);

    if (entries.length === 0) {
      if (typeof schema.additionalProperties === 'object' && schema.additionalProperties !== null) {
        const valueZod = schemaToZodCode(schema.additionalProperties, depth + 1);
        return applyDescriptionAndNullability(`z.record(z.string(), ${valueZod})`, schema, nullable);
      }
      return applyDescriptionAndNullability('z.record(z.string(), z.unknown())', schema, nullable);
    }

    const lines = entries.map(([propName, propSchema]) => {
      const baseExpr = schemaToZodCode(propSchema, depth + 1);
      const finalExpr = requiredSet.has(propName) ? baseExpr : `${baseExpr}.optional()`;
      return `${formatPropertyKey(propName)}: ${finalExpr}`;
    });

    let expr = `z.object({ ${lines.join(', ')} })`;
    if (schema.additionalProperties === true) {
      expr += '.passthrough()';
    }
    return applyDescriptionAndNullability(expr, schema, nullable);
  }

  return applyDescriptionAndNullability('z.unknown()', schema, nullable);
}

interface MappedToolArg {
  argKey: string;
  param: ParsedParameter;
}

interface ToolArgPlan {
  mappedParams: MappedToolArg[];
  bodyArgKey?: string;
  zodShapeEntries: string[];
}

function buildToolArgPlan(tool: ParsedTool): ToolArgPlan {
  const usedKeys = new Set<string>();
  const mappedParams: MappedToolArg[] = [];
  const zodShapeEntries: string[] = [];

  const reserveKey = (preferred: string, location: string): string => {
    let candidate = preferred;
    if (usedKeys.has(candidate)) {
      candidate = `${location}_${preferred}`;
    }
    let index = 2;
    while (usedKeys.has(candidate)) {
      candidate = `${location}_${preferred}_${index}`;
      index += 1;
    }
    usedKeys.add(candidate);
    return candidate;
  };

  for (const param of tool.parameters) {
    const argKey = reserveKey(param.name, param.in);
    mappedParams.push({ argKey, param });

    const schemaWithDesc: OpenApiSchema =
      param.description && !param.schema.description
        ? { ...param.schema, description: param.description }
        : param.schema;

    const baseZod = schemaToZodCode(schemaWithDesc);
    const finalZod = param.required ? baseZod : `${baseZod}.optional()`;
    zodShapeEntries.push(`      ${formatPropertyKey(argKey)}: ${finalZod},`);
  }

  let bodyArgKey: string | undefined;
  if (tool.requestBody) {
    bodyArgKey = reserveKey('body', 'request');
    const schemaWithDesc: OpenApiSchema =
      tool.requestBody.description && !tool.requestBody.schema.description
        ? { ...tool.requestBody.schema, description: tool.requestBody.description }
        : tool.requestBody.schema;

    const baseZod = schemaToZodCode(schemaWithDesc);
    const finalZod = tool.requestBody.required ? baseZod : `${baseZod}.optional()`;
    zodShapeEntries.push(`      ${formatPropertyKey(bodyArgKey)}: ${finalZod},`);
  }

  return {
    mappedParams,
    bodyArgKey,
    zodShapeEntries,
  };
}

function renderAuthInjection(schemes: ParsedSecurityScheme[]): string {
  if (schemes.length === 0) {
    return '';
  }

  const lines: string[] = [];
  for (const scheme of schemes) {
    if (scheme.kind === 'bearer') {
      lines.push(
        `  if (process.env.${scheme.envVar} && !headers.has('Authorization')) {`,
        `    headers.set('Authorization', \`Bearer \${process.env.${scheme.envVar}}\`);`,
        `  }`,
      );
    } else if (scheme.kind === 'basic') {
      lines.push(
        `  if (process.env.${scheme.envVar} && !headers.has('Authorization')) {`,
        `    headers.set('Authorization', \`Basic \${process.env.${scheme.envVar}}\`);`,
        `  }`,
      );
    } else if (scheme.kind === 'apiKey' && scheme.headerName) {
      lines.push(
        `  if (process.env.${scheme.envVar} && !headers.has(${JSON.stringify(scheme.headerName)})) {`,
        `    headers.set(${JSON.stringify(scheme.headerName)}, process.env.${scheme.envVar});`,
        `  }`,
      );
    } else if (scheme.kind === 'apiKey' && scheme.queryName) {
      lines.push(
        `  if (process.env.${scheme.envVar} && !url.searchParams.has(${JSON.stringify(scheme.queryName)})) {`,
        `    url.searchParams.set(${JSON.stringify(scheme.queryName)}, process.env.${scheme.envVar});`,
        `  }`,
      );
    }
  }
  return lines.join('\n');
}

function renderToolRegistration(tool: ParsedTool): string {
  const plan = buildToolArgPlan(tool);
  const pathParams = plan.mappedParams.filter((item) => item.param.in === 'path');
  const queryParams = plan.mappedParams.filter((item) => item.param.in === 'query');
  const headerParams = plan.mappedParams.filter((item) => item.param.in === 'header');

  const pathBindings = pathParams
    .map(
      ({ argKey, param }) =>
        `        ${JSON.stringify(param.name)}: args[${JSON.stringify(argKey)}],`,
    )
    .join('\n');
  const queryBindings = queryParams
    .map(
      ({ argKey, param }) =>
        `        ${JSON.stringify(param.name)}: args[${JSON.stringify(argKey)}],`,
    )
    .join('\n');
  const headerBindings = headerParams
    .map(
      ({ argKey, param }) =>
        `        ${JSON.stringify(param.name)}: args[${JSON.stringify(argKey)}],`,
    )
    .join('\n');

  const hasInputSchema = plan.zodShapeEntries.length > 0;
  const inputSchemaLine = hasInputSchema
    ? `\n    inputSchema: {\n${plan.zodShapeEntries.join('\n')}\n    },`
    : '';

  const argsParam = hasInputSchema ? 'args' : '';

  const formatBindings = (bindings: string): string =>
    bindings ? `{\n${bindings}\n      }` : '{}';

  return `server.registerTool(
  ${JSON.stringify(tool.name)},
  {
    title: ${JSON.stringify(tool.summary ?? tool.name)},
    description: ${JSON.stringify(tool.description)},${inputSchemaLine}
  },
  async (${argsParam}) => {
    return executeRequest({
      method: ${JSON.stringify(tool.method)},
      pathTemplate: ${JSON.stringify(tool.path)},
      pathParams: ${formatBindings(pathBindings)},
      queryParams: ${formatBindings(queryBindings)},
      headerParams: ${formatBindings(headerBindings)},${
        plan.bodyArgKey
          ? `\n      body: args[${JSON.stringify(plan.bodyArgKey)}],\n      contentType: ${JSON.stringify(tool.requestBody?.contentType ?? 'application/json')},`
          : ''
      }
    });
  },
);`;
}

function renderServerEntrypoint(spec: ParsedSpec, serverName: string): string {
  const authLines = renderAuthInjection(spec.securitySchemes);
  const toolRegistrations = spec.tools.map((tool) => renderToolRegistration(tool)).join('\n\n');
  const usesZod = spec.tools.some((tool) => tool.parameters.length > 0 || Boolean(tool.requestBody));

  return `#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';${usesZod ? `\nimport { z } from 'zod';` : ''}

const DEFAULT_BASE_URL = ${JSON.stringify(spec.baseUrl)};

interface RequestOptions {
  method: string;
  pathTemplate: string;
  pathParams: Record<string, unknown>;
  queryParams: Record<string, unknown>;
  headerParams: Record<string, unknown>;
  body?: unknown;
  contentType?: string;
}

function getBaseUrl(): string {
  const configured = process.env.BASE_URL?.trim();
  return (configured || DEFAULT_BASE_URL).replace(/\\/+$/, '');
}

function formatResponsePayload(status: number, bodyText: string): string {
  if (!bodyText) {
    return JSON.stringify({ status, data: null }, null, 2);
  }
  try {
    const parsed = JSON.parse(bodyText);
    return JSON.stringify({ status, data: parsed }, null, 2);
  } catch {
    return JSON.stringify({ status, data: bodyText }, null, 2);
  }
}

async function executeRequest(opts: RequestOptions) {
  let resolvedPath = opts.pathTemplate;
  for (const [key, value] of Object.entries(opts.pathParams)) {
    if (value !== undefined && value !== null) {
      resolvedPath = resolvedPath.replaceAll(\`{\${key}}\`, encodeURIComponent(String(value)));
    }
  }

  const normalizedPath = resolvedPath.startsWith('/') ? resolvedPath : \`/\${resolvedPath}\`;
  const url = new URL(\`\${getBaseUrl()}\${normalizedPath}\`);

  for (const [key, value] of Object.entries(opts.queryParams)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        url.searchParams.append(key, String(item));
      }
    } else {
      url.searchParams.set(key, String(value));
    }
  }

  const headers = new Headers();
  headers.set('Accept', 'application/json');

  for (const [key, value] of Object.entries(opts.headerParams)) {
    if (value !== undefined && value !== null) {
      headers.set(key, String(value));
    }
  }

${authLines ? `${authLines}\n` : ''}
  let requestBody: string | undefined;
  if (opts.body !== undefined) {
    headers.set('Content-Type', opts.contentType ?? 'application/json');
    requestBody = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }

  try {
    const response = await fetch(url, {
      method: opts.method,
      headers,
      body: requestBody,
      signal: AbortSignal.timeout(30_000),
    });

    const responseText = await response.text();
    const formatted = formatResponsePayload(response.status, responseText);

    return {
      isError: !response.ok,
      content: [{ type: 'text' as const, text: formatted }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      isError: true,
      content: [{ type: 'text' as const, text: \`Request failed: \${message}\` }],
    };
  }
}

export function createServer(): McpServer {
  const server = new McpServer({
    name: ${JSON.stringify(serverName)},
    version: ${JSON.stringify(spec.version)},
  });

${toolRegistrations
  .split('\n')
  .map((line) => (line ? `  ${line}` : ''))
  .join('\n')}

  return server;
}

async function main(): Promise<void> {
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(\`${serverName} MCP server running on stdio (\${getBaseUrl()})\`);
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  import.meta.url.endsWith(process.argv[1].replace(/\\\\/g, '/'));

if (isDirectExecution) {
  main().catch((error) => {
    console.error('Fatal MCP server error:', error);
    process.exit(1);
  });
}
`;
}

function renderGeneratedPackageJson(spec: ParsedSpec, serverName: string): string {
  const pkg = {
    name: serverName,
    version: /^\d+\.\d+\.\d+$/.test(spec.version) ? spec.version : '0.1.0',
    description: spec.description ?? `MCP server generated from ${spec.title}`,
    type: 'module',
    bin: {
      [serverName]: './dist/index.js',
    },
    scripts: {
      build: 'tsc',
      start: 'node dist/index.js',
      typecheck: 'tsc --noEmit',
    },
    dependencies: {
      '@modelcontextprotocol/sdk': '^1.11.0',
      zod: '^3.24.2',
    },
    devDependencies: {
      '@types/node': '^22.13.10',
      typescript: '^5.8.2',
    },
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function renderGeneratedTsConfig(): string {
  return `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "outDir": "./dist",
    "rootDir": "./src",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "forceConsistentCasingInFileNames": true
  },
  "include": ["src/**/*"],
  "exclude": ["node_modules", "dist"]
}
`;
}

function renderEnvExample(spec: ParsedSpec): string {
  const lines = [`BASE_URL=${spec.baseUrl}`];
  for (const scheme of spec.securitySchemes) {
    lines.push(`${scheme.envVar}=`);
  }
  return `${lines.join('\n')}\n`;
}

function renderGeneratedReadme(spec: ParsedSpec, serverName: string): string {
  const toolRows = spec.tools
    .map((tool) => `| \`${tool.name}\` | \`${tool.method}\` | \`${tool.path}\` | ${tool.description.replace(/\|/g, '\\|')} |`)
    .join('\n');

  const envBlock = spec.securitySchemes.length
    ? `\n## Environment Variables\n\n- \`BASE_URL\` (default: \`${spec.baseUrl}\`)\n${spec.securitySchemes
        .map((s) => `- \`${s.envVar}\` (${s.kind} auth for \`${s.key}\`)`)
        .join('\n')}\n`
    : `\n## Environment Variables\n\n- \`BASE_URL\` (default: \`${spec.baseUrl}\`)\n`;

  return `# ${serverName}

> Generated by [mcp-forge](https://github.com/1nsharma/mcp-forge) from **${spec.title}** (\`v${spec.version}\`).

## Quickstart

\`\`\`bash
npm install
npm run build
npm start
\`\`\`

## MCP Client Configuration

\`\`\`json
{
  "mcpServers": {
    "${serverName}": {
      "command": "node",
      "args": ["dist/index.js"],
      "env": {
        "BASE_URL": "${spec.baseUrl}"
      }
    }
  }
}
\`\`\`
${envBlock}
## Generated Tools (${spec.tools.length})

| Tool | Method | Path | Description |
| :--- | :--- | :--- | :--- |
${toolRows}
`;
}

/**
 * Generates all files for a runnable, type-safe MCP server from a `ParsedSpec`.
 */
export async function generateMcpServer(
  spec: ParsedSpec,
  options: GenerateOptions,
): Promise<GenerateResult> {
  const serverName = sanitizePackageName(options.name || spec.title);
  const outDir = path.resolve(options.outDir);

  const files: GeneratedFile[] = [
    { path: 'package.json', content: renderGeneratedPackageJson(spec, serverName) },
    { path: 'tsconfig.json', content: renderGeneratedTsConfig() },
    { path: '.gitignore', content: 'node_modules/\ndist/\n.env\n' },
    { path: '.env.example', content: renderEnvExample(spec) },
    { path: 'README.md', content: renderGeneratedReadme(spec, serverName) },
    { path: 'src/index.ts', content: renderServerEntrypoint(spec, serverName) },
  ];

  if (!options.dryRun) {
    await mkdir(outDir, { recursive: true });
    for (const file of files) {
      const targetPath = path.join(outDir, file.path);
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, file.content, 'utf-8');
    }
  }

  return {
    serverName,
    outDir,
    dryRun: Boolean(options.dryRun),
    toolCount: spec.tools.length,
    files,
  };
}
