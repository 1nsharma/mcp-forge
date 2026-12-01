/**
 * Supported JSON Schema / OpenAPI Schema subset used for code generation.
 */
export interface OpenApiSchema {
  type?: string | string[];
  format?: string;
  description?: string;
  default?: unknown;
  enum?: unknown[];
  const?: unknown;
  nullable?: boolean;
  properties?: Record<string, OpenApiSchema>;
  required?: string[];
  items?: OpenApiSchema | boolean;
  additionalProperties?: boolean | OpenApiSchema;
  allOf?: OpenApiSchema[];
  oneOf?: OpenApiSchema[];
  anyOf?: OpenApiSchema[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number | boolean;
  exclusiveMaximum?: number | boolean;
  minItems?: number;
  maxItems?: number;
  $ref?: string;
}

/**
 * Location of an HTTP operation parameter.
 */
export type ParameterLocation = 'path' | 'query' | 'header';

/**
 * Normalized operation parameter extracted from OpenAPI path/operation definitions.
 */
export interface ParsedParameter {
  name: string;
  in: ParameterLocation;
  required: boolean;
  description?: string;
  schema: OpenApiSchema;
}

/**
 * Normalized request body specification for an HTTP operation.
 */
export interface ParsedRequestBody {
  required: boolean;
  contentType: string;
  description?: string;
  schema: OpenApiSchema;
}

/**
 * Normalized authentication scheme detected from components.securitySchemes.
 */
export interface ParsedSecurityScheme {
  key: string;
  kind: 'bearer' | 'basic' | 'apiKey';
  envVar: string;
  headerName?: string;
  queryName?: string;
}

/**
 * Normalized MCP tool definition derived from a single OpenAPI path+method operation.
 */
export interface ParsedTool {
  name: string;
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
  path: string;
  summary?: string;
  description: string;
  parameters: ParsedParameter[];
  requestBody?: ParsedRequestBody;
}

/**
 * Complete parsed representation of an OpenAPI 3.0/3.1 specification.
 */
export interface ParsedSpec {
  title: string;
  version: string;
  description?: string;
  baseUrl: string;
  securitySchemes: ParsedSecurityScheme[];
  tools: ParsedTool[];
}

/**
 * Options controlling MCP server generation.
 */
export interface GenerateOptions {
  /** Package and server name (kebab-case recommended). */
  name: string;
  /** Output directory path for generated files. */
  outDir: string;
  /** When true, return planned files without writing to disk. */
  dryRun?: boolean;
}

/**
 * Represents a single generated file artifact.
 */
export interface GeneratedFile {
  /** Relative path within the output directory (using forward slashes). */
  path: string;
  /** File text content. */
  content: string;
}

/**
 * Result returned by the MCP server generator.
 */
export interface GenerateResult {
  serverName: string;
  outDir: string;
  dryRun: boolean;
  toolCount: number;
  files: GeneratedFile[];
}
