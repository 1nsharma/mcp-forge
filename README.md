# mcp-forge

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/Protocol-MCP%20Stdio-7C3AED.svg)](https://modelcontextprotocol.io/)

> Zero-bloat CLI that converts any **OpenAPI 3.0 / 3.1** specification (JSON or YAML, local file or URL) into a complete, type-safe, runnable **Model Context Protocol (MCP)** server with `stdio` transport, **Zod** input validation, and auto-generated tool definitions.

## Architecture

```mermaid
flowchart LR
    A["OpenAPI 3.0/3.1 Spec<br/>(JSON / YAML / URL)"] --> B["Parser<br/>($ref resolver & normalizer)"]
    B --> C["Generator<br/>(Zod schemas & tool bindings)"]
    C --> D["Runnable MCP Server<br/>(src/index.ts + package.json)"]
    D --> E["MCP Client<br/>(Claude / Cursor / CLI via stdio)"]
```

## 30-Second Quickstart

```bash
# 1. Generate a runnable MCP server from any OpenAPI spec
npx mcp-forge init https://petstore3.swagger.io/api/v3/openapi.json --name petstore-mcp --out ./petstore-mcp

# 2. Install, build, and launch over stdio
cd petstore-mcp
npm install
npm run build
npm start
```

Preview without writing files using `--dry-run`:

```bash
npx mcp-forge init ./openapi.yaml --dry-run
```

## CLI Usage

```text
mcp-forge init <openapi-url-or-file> [options]
```

| Option | Alias | Description | Default |
| :--- | :--- | :--- | :--- |
| `--out <dir>` | `-o` | Output directory for the generated MCP server | `./<server-name>` |
| `--name <name>` | `-n` | Package and MCP server name | Derived from `info.title` |
| `--dry-run` | | Print planned files and tool count without writing | `false` |
| `--help` | `-h` | Show help message | |
| `--version` | `-v` | Show CLI version | |

## What Gets Generated

Every `mcp-forge init` run produces a clean, self-contained TypeScript project:

- `src/index.ts` — `McpServer` over `StdioServerTransport` with typed Zod `inputSchema` validation, path/query/header/body serialization, timeout handling, and structured error responses
- `package.json` — Ready-to-run ESM configuration with `@modelcontextprotocol/sdk` and `zod`
- `tsconfig.json` — Strict TypeScript configuration (`ES2022` / `NodeNext`)
- `.env.example` — Pre-populated with `BASE_URL` and detected security scheme variables (`API_TOKEN`, `API_BASIC_AUTH`, header/query API keys)
- `README.md` — Documented tool table and MCP client configuration snippet
- `.gitignore` — Excludes `node_modules/`, `dist/`, and `.env`

## Supported OpenAPI Features

- **Formats:** OpenAPI `3.0.x` and `3.1.x` in JSON or YAML (from disk or HTTP/HTTPS URL)
- **Schema Resolution:** Internal `$ref` dereferencing with cycle protection
- **Zod Mapping:** Primitives, formats (`email`, `uuid`, `url`, `date-time`), numeric bounds, string length & regex, enums, `const`, arrays, nested objects, `additionalProperties`, `nullable`, `oneOf` / `anyOf` / `allOf`
- **Parameters & Bodies:** Path, query, header parameters (with path-level inheritance and override) plus `requestBody` payloads
- **Authentication:** Automatic detection of Bearer, Basic, and API Key (`header` / `query`) schemes via environment variables

## Development

```bash
npm install
npm run build
npm run lint
npm test
```

## License

[MIT](./LICENSE) © 2026 [1nsharma](https://github.com/1nsharma)
