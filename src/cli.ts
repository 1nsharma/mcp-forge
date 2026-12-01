#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { generateMcpServer, sanitizePackageName } from './generator.js';
import { parseOpenApiSpec } from './parser.js';

export interface CliIo {
  stdout: (message: string) => void;
  stderr: (message: string) => void;
}

const defaultIo: CliIo = {
  stdout: (message) => process.stdout.write(`${message}\n`),
  stderr: (message) => process.stderr.write(`${message}\n`),
};

function readPackageVersion(): string {
  try {
    const currentDir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(currentDir, '../package.json');
    const raw = readFileSync(pkgPath, 'utf-8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? '0.1.0';
  } catch {
    return '0.1.0';
  }
}

export function getHelpText(): string {
  return `mcp-forge v${readPackageVersion()}

Convert any OpenAPI 3.0/3.1 spec (JSON/YAML) into a runnable TypeScript MCP server.

Usage:
  mcp-forge init <openapi-url-or-file> [options]

Options:
  --out <dir>       Output directory (default: ./<server-name>)
  --name <name>     Server and npm package name (default: derived from spec info.title)
  --dry-run         Preview generated files and tools without writing to disk
  -h, --help        Show help
  -v, --version     Show version

Examples:
  mcp-forge init ./petstore.yaml
  mcp-forge init https://petstore3.swagger.io/api/v3/openapi.json --name petstore-mcp --out ./petstore-mcp
  mcp-forge init ./openapi.json --dry-run`;
}

/**
 * Executes the `mcp-forge` CLI and returns a POSIX exit code.
 */
export async function runCli(argv: string[], io: CliIo = defaultIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        out: { type: 'string', short: 'o' },
        name: { type: 'string', short: 'n' },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`Error: ${message}`);
    io.stderr('Run "mcp-forge --help" for usage information.');
    return 1;
  }

  const { values, positionals } = parsed;

  if (values.version) {
    io.stdout(readPackageVersion());
    return 0;
  }

  if (values.help || positionals.length === 0) {
    io.stdout(getHelpText());
    return 0;
  }

  const [command, source] = positionals;
  if (command !== 'init') {
    io.stderr(`Error: Unknown command "${command}". Expected "init".`);
    io.stderr('Run "mcp-forge --help" for usage information.');
    return 1;
  }

  if (!source) {
    io.stderr('Error: Missing <openapi-url-or-file> argument.');
    io.stderr('Usage: mcp-forge init <openapi-url-or-file> [--out <dir>] [--name <name>] [--dry-run]');
    return 1;
  }

  try {
    const spec = await parseOpenApiSpec(source);
    const serverName = sanitizePackageName(values.name ?? spec.title);
    const outDir = values.out ? path.resolve(values.out) : path.resolve(process.cwd(), serverName);
    const dryRun = Boolean(values['dry-run']);

    const result = await generateMcpServer(spec, {
      name: serverName,
      outDir,
      dryRun,
    });

    if (dryRun) {
      io.stdout(`[dry-run] Would generate MCP server "${result.serverName}" (${result.toolCount} tools) at ${result.outDir}`);
      for (const file of result.files) {
        io.stdout(`  - ${file.path} (${file.content.length} bytes)`);
      }
    } else {
      io.stdout(`Generated MCP server "${result.serverName}" (${result.toolCount} tools) at ${result.outDir}`);
      for (const file of result.files) {
        io.stdout(`  + ${file.path}`);
      }
      io.stdout('\nNext steps:');
      io.stdout(`  cd ${path.relative(process.cwd(), result.outDir) || '.'}`);
      io.stdout('  npm install');
      io.stdout('  npm run build');
      io.stdout('  npm start');
    }

    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`Error: ${message}`);
    return 1;
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('cli.js') || process.argv[1].endsWith('cli.ts'));

if (isDirectExecution) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
