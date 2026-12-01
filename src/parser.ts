import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type {
  OpenApiSchema,
  ParameterLocation,
  ParsedParameter,
  ParsedRequestBody,
  ParsedSecurityScheme,
  ParsedSpec,
  ParsedTool,
} from './types.js';

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const;
const MAX_TOOL_NAME_LENGTH = 64;

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks whether a source string is an HTTP or HTTPS URL.
 */
export function isHttpUrl(source: string): boolean {
  return /^https?:\/\//i.test(source.trim());
}

/**
 * Loads raw OpenAPI specification text from a URL or local filesystem path.
 */
export async function loadSpecSource(source: string): Promise<string> {
  const trimmed = source.trim();
  if (!trimmed) {
    throw new Error('OpenAPI source path or URL cannot be empty.');
  }

  if (isHttpUrl(trimmed)) {
    const response = await fetch(trimmed, {
      headers: { Accept: 'application/json, application/yaml, text/yaml, */*' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(`Failed to fetch OpenAPI spec from ${trimmed}: HTTP ${response.status} ${response.statusText}`);
    }
    return await response.text();
  }

  const resolvedPath = path.resolve(trimmed);
  try {
    return await readFile(resolvedPath, 'utf-8');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read OpenAPI spec file at "${resolvedPath}": ${message}`);
  }
}

/**
 * Parses raw JSON or YAML text into a plain object.
 */
export function parseRawSpecText(rawText: string): RawRecord {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('OpenAPI specification input is empty.');
  }

  let parsed: unknown;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid JSON in OpenAPI specification: ${message}`);
    }
  } else {
    try {
      parsed = parseYaml(trimmed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid YAML in OpenAPI specification: ${message}`);
    }
  }

  if (!isRecord(parsed)) {
    throw new Error('OpenAPI specification must deserialize to an object.');
  }

  return parsed;
}

/**
 * Resolves an internal JSON Pointer (`#/components/...`) against the root OpenAPI document.
 */
function resolveJsonPointer(root: RawRecord, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    return undefined;
  }

  const segments = ref
    .slice(2)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));

  let current: unknown = root;
  for (const segment of segments) {
    if (!isRecord(current) || !(segment in current)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

/**
 * Recursively dereferences internal `$ref` pointers with cycle protection.
 */
function dereferenceValue(
  root: RawRecord,
  value: unknown,
  visited: Set<string> = new Set(),
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => dereferenceValue(root, item, visited));
  }

  if (!isRecord(value)) {
    return value;
  }

  const ref = typeof value.$ref === 'string' ? value.$ref : undefined;
  if (ref) {
    if (visited.has(ref)) {
      // Preserve description if present while breaking recursive cycles safely.
      return typeof value.description === 'string'
        ? { description: value.description }
        : {};
    }

    const target = resolveJsonPointer(root, ref);
    if (!isRecord(target)) {
      return {};
    }

    const nextVisited = new Set(visited);
    nextVisited.add(ref);
    const resolvedTarget = dereferenceValue(root, target, nextVisited);
    if (!isRecord(resolvedTarget)) {
      return {};
    }

    // Sibling keywords (OpenAPI 3.1) override resolved target fields.
    const { $ref: _ignored, ...siblings } = value;
    const resolvedSiblings = dereferenceValue(root, siblings, nextVisited);
    return isRecord(resolvedSiblings)
      ? { ...resolvedTarget, ...resolvedSiblings }
      : resolvedTarget;
  }

  const output: RawRecord = {};
  for (const [key, entry] of Object.entries(value)) {
    output[key] = dereferenceValue(root, entry, visited);
  }
  return output;
}

/**
 * Resolves the primary server base URL from `spec.servers`, expanding template variables.
 */
function resolveBaseUrl(spec: RawRecord, source?: string): string {
  const servers = Array.isArray(spec.servers) ? spec.servers : [];
  const firstServer = servers.find((entry) => isRecord(entry) && typeof entry.url === 'string');

  let rawUrl = isRecord(firstServer) && typeof firstServer.url === 'string'
    ? firstServer.url.trim()
    : '';

  if (isRecord(firstServer) && isRecord(firstServer.variables)) {
    for (const [varName, varDef] of Object.entries(firstServer.variables)) {
      if (isRecord(varDef) && typeof varDef.default === 'string') {
        rawUrl = rawUrl.replaceAll(`{${varName}}`, varDef.default);
      }
    }
  }

  if (!rawUrl) {
    return source && isHttpUrl(source) ? new URL(source).origin : 'http://localhost:3000';
  }

  if (rawUrl.startsWith('/') && source && isHttpUrl(source)) {
    return new URL(rawUrl, new URL(source).origin).toString().replace(/\/+$/, '');
  }

  return rawUrl.replace(/\/+$/, '');
}

/**
 * Converts a string into a safe MCP tool name (`^[a-zA-Z0-9_-]{1,64}$`).
 */
export function sanitizeToolName(rawName: string): string {
  const cleaned = rawName
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .toLowerCase();

  const fallback = cleaned || 'api_tool';
  return fallback.slice(0, MAX_TOOL_NAME_LENGTH);
}

function buildToolName(method: string, routePath: string, operationId: unknown, used: Set<string>): string {
  const baseCandidate =
    typeof operationId === 'string' && operationId.trim().length > 0
      ? sanitizeToolName(operationId)
      : sanitizeToolName(
          `${method}_${routePath.replace(/\{([^}]+)\}/g, 'by_$1')}`,
        );

  let candidate = baseCandidate;
  let counter = 2;
  while (used.has(candidate)) {
    const suffix = `_${counter}`;
    candidate = `${baseCandidate.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length)}${suffix}`;
    counter += 1;
  }
  used.add(candidate);
  return candidate;
}

function toOpenApiSchema(value: unknown): OpenApiSchema {
  return isRecord(value) ? (value as OpenApiSchema) : {};
}

function parseParameterList(
  root: RawRecord,
  rawList: unknown,
): ParsedParameter[] {
  if (!Array.isArray(rawList)) {
    return [];
  }

  const parsed: ParsedParameter[] = [];
  for (const item of rawList) {
    const resolved = dereferenceValue(root, item);
    if (!isRecord(resolved)) {
      continue;
    }

    const location = resolved.in;
    if (location !== 'path' && location !== 'query' && location !== 'header') {
      continue;
    }

    const name = typeof resolved.name === 'string' ? resolved.name.trim() : '';
    if (!name) {
      continue;
    }

    const required = location === 'path' ? true : Boolean(resolved.required);
    const schema = toOpenApiSchema(dereferenceValue(root, resolved.schema));
    const description =
      typeof resolved.description === 'string' && resolved.description.trim()
        ? resolved.description.trim()
        : schema.description;

    parsed.push({
      name,
      in: location as ParameterLocation,
      required,
      description,
      schema,
    });
  }

  return parsed;
}

function mergeParameters(
  pathParams: ParsedParameter[],
  operationParams: ParsedParameter[],
): ParsedParameter[] {
  const byKey = new Map<string, ParsedParameter>();
  for (const param of pathParams) {
    byKey.set(`${param.in}:${param.name}`, param);
  }
  for (const param of operationParams) {
    byKey.set(`${param.in}:${param.name}`, param);
  }
  return Array.from(byKey.values());
}

function parseRequestBody(root: RawRecord, rawBody: unknown): ParsedRequestBody | undefined {
  const resolved = dereferenceValue(root, rawBody);
  if (!isRecord(resolved) || !isRecord(resolved.content)) {
    return undefined;
  }

  const entries = Object.entries(resolved.content);
  if (entries.length === 0) {
    return undefined;
  }

  const preferred =
    entries.find(([ct]) => ct.toLowerCase().includes('application/json')) ?? entries[0];
  if (!preferred) {
    return undefined;
  }

  const [contentType, mediaObj] = preferred;
  if (!isRecord(mediaObj)) {
    return undefined;
  }

  const schema = toOpenApiSchema(dereferenceValue(root, mediaObj.schema));
  const description =
    typeof resolved.description === 'string' && resolved.description.trim()
      ? resolved.description.trim()
      : schema.description;

  return {
    required: Boolean(resolved.required),
    contentType,
    description,
    schema,
  };
}

function toEnvVarName(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();
  return cleaned || 'API_KEY';
}

function parseSecuritySchemes(root: RawRecord): ParsedSecurityScheme[] {
  if (!isRecord(root.components) || !isRecord(root.components.securitySchemes)) {
    return [];
  }

  const schemes: ParsedSecurityScheme[] = [];
  const usedEnvVars = new Set<string>();

  const reserveEnvVar = (candidate: string): string => {
    let next = candidate;
    let index = 2;
    while (usedEnvVars.has(next)) {
      next = `${candidate}_${index}`;
      index += 1;
    }
    usedEnvVars.add(next);
    return next;
  };

  for (const [key, rawScheme] of Object.entries(root.components.securitySchemes)) {
    const scheme = dereferenceValue(root, rawScheme);
    if (!isRecord(scheme) || typeof scheme.type !== 'string') {
      continue;
    }

    if (scheme.type === 'http') {
      const httpScheme = typeof scheme.scheme === 'string' ? scheme.scheme.toLowerCase() : '';
      if (httpScheme === 'bearer') {
        schemes.push({
          key,
          kind: 'bearer',
          envVar: reserveEnvVar('API_TOKEN'),
        });
      } else if (httpScheme === 'basic') {
        schemes.push({
          key,
          kind: 'basic',
          envVar: reserveEnvVar('API_BASIC_AUTH'),
        });
      }
      continue;
    }

    if (scheme.type === 'apiKey' && typeof scheme.name === 'string') {
      if (scheme.in === 'header') {
        schemes.push({
          key,
          kind: 'apiKey',
          envVar: reserveEnvVar(toEnvVarName(key)),
          headerName: scheme.name,
        });
      } else if (scheme.in === 'query') {
        schemes.push({
          key,
          kind: 'apiKey',
          envVar: reserveEnvVar(toEnvVarName(key)),
          queryName: scheme.name,
        });
      }
    }
  }

  return schemes;
}

/**
 * Validates and parses an OpenAPI 3.0 or 3.1 specification object into a normalized `ParsedSpec`.
 */
export function parseOpenApiObject(rawSpec: RawRecord, source?: string): ParsedSpec {
  const openapiVersion = typeof rawSpec.openapi === 'string' ? rawSpec.openapi.trim() : '';
  if (!/^3\.(0|1)(\.\d+)?$/.test(openapiVersion)) {
    throw new Error(
      `Unsupported or missing OpenAPI version "${openapiVersion || 'none'}". Only OpenAPI 3.0.x and 3.1.x are supported.`,
    );
  }

  const info = isRecord(rawSpec.info) ? rawSpec.info : undefined;
  if (!info || typeof info.title !== 'string' || !info.title.trim()) {
    throw new Error('OpenAPI specification is missing required `info.title`.');
  }

  if (!isRecord(rawSpec.paths)) {
    throw new Error('OpenAPI specification is missing required `paths` object.');
  }

  const usedToolNames = new Set<string>();
  const tools: ParsedTool[] = [];

  for (const [routePath, rawPathItem] of Object.entries(rawSpec.paths)) {
    if (!isRecord(rawPathItem)) {
      continue;
    }

    const pathParams = parseParameterList(rawSpec, rawPathItem.parameters);

    for (const method of HTTP_METHODS) {
      const rawOp = rawPathItem[method];
      if (!isRecord(rawOp)) {
        continue;
      }

      const opParams = parseParameterList(rawSpec, rawOp.parameters);
      const parameters = mergeParameters(pathParams, opParams);
      const requestBody = parseRequestBody(rawSpec, rawOp.requestBody);

      const summary =
        typeof rawOp.summary === 'string' && rawOp.summary.trim()
          ? rawOp.summary.trim()
          : undefined;
      const rawDescription =
        typeof rawOp.description === 'string' && rawOp.description.trim()
          ? rawOp.description.trim()
          : summary ?? `${method.toUpperCase()} ${routePath}`;

      tools.push({
        name: buildToolName(method, routePath, rawOp.operationId, usedToolNames),
        method: method.toUpperCase() as ParsedTool['method'],
        path: routePath,
        summary,
        description: rawDescription,
        parameters,
        requestBody,
      });
    }
  }

  if (tools.length === 0) {
    throw new Error('No HTTP operations were found under `paths` in the OpenAPI specification.');
  }

  return {
    title: info.title.trim(),
    version: typeof info.version === 'string' && info.version.trim() ? info.version.trim() : '0.1.0',
    description:
      typeof info.description === 'string' && info.description.trim()
        ? info.description.trim()
        : undefined,
    baseUrl: resolveBaseUrl(rawSpec, source),
    securitySchemes: parseSecuritySchemes(rawSpec),
    tools,
  };
}

/**
 * Loads and parses an OpenAPI 3.0/3.1 JSON or YAML specification from a URL or file path.
 */
export async function parseOpenApiSpec(source: string): Promise<ParsedSpec> {
  const rawText = await loadSpecSource(source);
  const rawObj = parseRawSpecText(rawText);
  return parseOpenApiObject(rawObj, source);
}
