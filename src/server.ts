#!/usr/bin/env node
/**
 * agentsnap MCP server.
 *
 * Exposes three inspector-friendly tools to any MCP client (Claude Desktop,
 * Cursor, Cline, Windsurf, Zed, etc.) on top of @mukundakatta/agentsnap:
 *
 *   normalize_trace    — coerce a raw tool-call trace into the canonical
 *                        Trace shape and compute a deterministic fingerprint
 *                        hash so two runs can be byte-compared cheaply.
 *   diff_traces        — diff a baseline trace against a current trace and
 *                        surface meaningful additions / removals / changes,
 *                        with optional path-prefix ignores.
 *   validate_snapshot  — sanity-check a snapshot file/object against the
 *                        Trace schema agentsnap writes/reads on disk.
 *
 * Configure your MCP client to spawn this binary over stdio. Example for
 * Claude Desktop's `claude_desktop_config.json`:
 *
 *   {
 *     "mcpServers": {
 *       "agentsnap": {
 *         "command": "npx",
 *         "args": ["-y", "@mukundakatta/agentsnap-mcp"]
 *       }
 *     }
 *   }
 */

import { createHash } from 'node:crypto';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { diff as agentsnapDiff } from '@mukundakatta/agentsnap';

const server = new Server(
  {
    name: 'agentsnap',
    version: '0.1.0',
  },
  {
    capabilities: {
      tools: {},
    },
  },
);

// --- tool catalog ---------------------------------------------------------

const TOOLS = [
  {
    name: 'normalize_trace',
    description:
      'Coerce an arbitrary tool-call trace (an array of {name,args} entries or a partial Trace object) into the canonical agentsnap Trace shape. Returns the normalized trace plus a SHA-256 fingerprint hash computed over the canonical (key-sorted) JSON, so two runs can be byte-compared cheaply.',
    inputSchema: {
      type: 'object',
      properties: {
        trace: {
          description:
            'Either an array of tool-call entries (each {name, args, result?, error?}) or a partial Trace object with a tools[] field.',
        },
        input: {
          type: 'string',
          description: 'Optional input string to embed in trace.input.',
        },
        model: {
          type: 'string',
          description: 'Optional model identifier to embed in trace.model.',
        },
        output: {
          type: 'string',
          description: 'Optional output string to embed in trace.output.',
        },
      },
      required: ['trace'],
    },
  },
  {
    name: 'diff_traces',
    description:
      'Diff two normalized agentsnap traces and surface meaningful differences. Returns same=true on a structural match, otherwise lists additions (paths only present in current), removals (paths only present in baseline), and changes (paths whose values differ). Use ignore_paths to drop noisy fields (e.g. ["fingerprint","tools[0].result_hash"]) before classification.',
    inputSchema: {
      type: 'object',
      properties: {
        baseline: {
          type: 'object',
          description: 'The baseline Trace object (typically loaded from a snapshot file).',
        },
        current: {
          type: 'object',
          description: 'The current run Trace object to compare against the baseline.',
        },
        ignore_paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional list of path prefixes to drop from both traces before diffing. Each entry matches by exact prefix on the dotted path (e.g. "fingerprint" or "tools[2].result_hash").',
        },
      },
      required: ['baseline', 'current'],
    },
  },
  {
    name: 'validate_snapshot',
    description:
      'Sanity-check a snapshot object against the agentsnap Trace schema. Verifies required fields (version, tools, fingerprint), tool-entry shape (name + args), and surfaces actionable issues. Returns valid=true on success, otherwise a list of human-readable issues.',
    inputSchema: {
      type: 'object',
      properties: {
        snapshot: {
          type: 'object',
          description:
            'A snapshot object — typically the JSON-decoded contents of a file written by expectSnapshot().',
        },
      },
      required: ['snapshot'],
    },
  },
] as const;

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

// --- tool dispatch --------------------------------------------------------

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  try {
    switch (name) {
      case 'normalize_trace':
        return normalizeTraceTool(args as unknown as NormalizeArgs);
      case 'diff_traces':
        return diffTracesTool(args as unknown as DiffArgs);
      case 'validate_snapshot':
        return validateSnapshotTool(args as unknown as ValidateArgs);
      default:
        return errorResult('unknown tool: ' + name);
    }
  } catch (err) {
    return errorResult('internal error: ' + (err as Error).message);
  }
});

// --- types ----------------------------------------------------------------

interface ToolCall {
  name: string;
  args: unknown;
  result?: unknown;
  result_hash?: string;
  error?: { name: string; message: string };
}

interface Trace {
  version: number;
  model: string | null;
  input: string | null;
  output: string | null;
  tools: ToolCall[];
  error: { name: string; message: string } | null;
  fingerprint: { node: string; agentsnap: string };
}

interface NormalizeArgs {
  trace: unknown;
  input?: string;
  model?: string;
  output?: string;
}

interface DiffArgs {
  baseline: unknown;
  current: unknown;
  ignore_paths?: string[];
}

interface ValidateArgs {
  snapshot: unknown;
}

// --- tool implementations -------------------------------------------------

function normalizeTraceTool(args: NormalizeArgs) {
  const trace = coerceToTrace(args);
  const hash = fingerprintHash(trace);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ normalized: trace, hash }, null, 2),
      },
    ],
  };
}

function diffTracesTool(args: DiffArgs) {
  // Strip optional ignore paths from both sides BEFORE handing to agentsnap's
  // diff. This lets callers silence noisy fields (e.g. fingerprint, hashes)
  // without monkey-patching agentsnap.
  const ignore = args.ignore_paths ?? [];
  const baseline = stripPaths(coerceToTraceObject(args.baseline), ignore);
  const current = stripPaths(coerceToTraceObject(args.current), ignore);

  // agentsnap.diff() returns { status, changes[] }. Translate into the
  // additions / removals / changes shape the MCP tool advertises so callers
  // get a uniform set/diff vocabulary across the three buckets.
  const result = agentsnapDiff(baseline as never, current as never);
  const buckets = bucketizeChanges(result.changes ?? []);
  const same = result.status === 'PASSED' && buckets.changes.length === 0;

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(
          {
            same,
            status: result.status,
            additions: buckets.additions,
            removals: buckets.removals,
            changes: buckets.changes,
          },
          null,
          2,
        ),
      },
    ],
  };
}

function validateSnapshotTool(args: ValidateArgs) {
  const issues = validateTrace(args.snapshot);
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ valid: issues.length === 0, issues }, null, 2),
      },
    ],
  };
}

// --- normalization helpers ------------------------------------------------

/**
 * Build a Trace from any of:
 *   - an array of {name, args, ...} entries
 *   - a partial Trace object with a `tools` field
 *   - a single tool-call object
 *
 * Missing fields are filled with the same defaults agentsnap's recorder uses
 * (model/input/output null, error null, fingerprint = current node + agentsnap
 * versions). The result is guaranteed to round-trip through agentsnap.diff().
 */
function coerceToTrace(args: NormalizeArgs): Trace {
  const raw = args.trace;
  let tools: ToolCall[] = [];
  let baseTrace: Partial<Trace> = {};

  if (Array.isArray(raw)) {
    tools = raw.map(coerceToolCall);
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.tools)) {
      tools = (obj.tools as unknown[]).map(coerceToolCall);
      baseTrace = obj as Partial<Trace>;
    } else if (typeof obj.name === 'string') {
      // Single tool-call object.
      tools = [coerceToolCall(obj)];
    } else {
      tools = [];
      baseTrace = obj as Partial<Trace>;
    }
  } else {
    throw new TypeError(
      'normalize_trace: trace must be an array of tool-call entries or a Trace object',
    );
  }

  return {
    version: typeof baseTrace.version === 'number' ? baseTrace.version : 1,
    model: args.model ?? baseTrace.model ?? null,
    input: args.input ?? baseTrace.input ?? null,
    output: args.output ?? baseTrace.output ?? null,
    tools,
    error: baseTrace.error ?? null,
    fingerprint:
      baseTrace.fingerprint ?? {
        node: process.version,
        agentsnap: '0.1.0',
      },
  };
}

function coerceToolCall(raw: unknown): ToolCall {
  if (!raw || typeof raw !== 'object') {
    throw new TypeError('normalize_trace: tool entry must be an object');
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== 'string' || !obj.name) {
    throw new TypeError('normalize_trace: tool entry missing string `name`');
  }
  const out: ToolCall = {
    name: obj.name,
    args: 'args' in obj ? obj.args : null,
  };
  if (typeof obj.result_hash === 'string') out.result_hash = obj.result_hash;
  if ('result' in obj) out.result = obj.result;
  if (obj.error && typeof obj.error === 'object') {
    const e = obj.error as Record<string, unknown>;
    out.error = {
      name: typeof e.name === 'string' ? e.name : 'Error',
      message: typeof e.message === 'string' ? e.message : String(e.message ?? ''),
    };
  }
  return out;
}

function coerceToTraceObject(raw: unknown): Trace {
  // Accept a fully-formed trace as-is; otherwise normalize via coerceToTrace
  // with no overrides so diff() still gets a Trace-shaped value.
  if (raw && typeof raw === 'object' && Array.isArray((raw as { tools?: unknown }).tools)) {
    return raw as Trace;
  }
  return coerceToTrace({ trace: raw });
}

/**
 * Deterministic fingerprint over the trace, ignoring the runtime fingerprint
 * field (which is environment-dependent). Mirrors the canonicalization
 * agentsnap.diff() uses internally so the hash matches its byte-equality
 * fast path.
 */
function fingerprintHash(trace: Trace): string {
  const { fingerprint: _ignored, ...rest } = trace;
  const canonical = JSON.stringify(sortKeys(rest));
  return 'sha256:' + createHash('sha256').update(canonical).digest('hex');
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

// --- ignore-path stripping ------------------------------------------------

/**
 * Walk a clone of the trace and delete any subtree whose dotted path matches
 * (by exact prefix) one of the ignore paths. Examples:
 *   "fingerprint"               drops the entire fingerprint object
 *   "tools[2].result_hash"      drops one tool's hash
 *   "tools[].result_hash"       drops result_hash from every tool entry
 */
function stripPaths<T>(trace: T, ignore: string[]): T {
  if (!ignore.length) return trace;
  const cloned = JSON.parse(JSON.stringify(trace));
  for (const path of ignore) {
    deletePath(cloned, path);
  }
  return cloned;
}

function deletePath(root: unknown, path: string): void {
  // Expand "tools[].x" into per-index variants based on the actual array
  // length, so callers don't have to enumerate.
  if (path.includes('[].')) {
    const [head, rest] = splitOnce(path, '[].');
    const arr = readPath(root, head);
    if (Array.isArray(arr)) {
      for (let i = 0; i < arr.length; i++) {
        deletePath(root, `${head}[${i}].${rest}`);
      }
    }
    return;
  }
  const segments = parsePath(path);
  if (segments.length === 0) return;
  let cursor: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (cursor == null) return;
    cursor =
      typeof seg === 'number'
        ? (cursor as unknown[])[seg]
        : (cursor as Record<string, unknown>)[seg];
  }
  const last = segments[segments.length - 1]!;
  if (cursor == null) return;
  if (typeof last === 'number' && Array.isArray(cursor)) {
    cursor.splice(last, 1);
  } else if (typeof last === 'string' && typeof cursor === 'object') {
    delete (cursor as Record<string, unknown>)[last];
  }
}

function readPath(root: unknown, path: string): unknown {
  const segments = parsePath(path);
  let cursor: unknown = root;
  for (const seg of segments) {
    if (cursor == null) return undefined;
    cursor =
      typeof seg === 'number'
        ? (cursor as unknown[])[seg]
        : (cursor as Record<string, unknown>)[seg];
  }
  return cursor;
}

function splitOnce(s: string, sep: string): [string, string] {
  const idx = s.indexOf(sep);
  if (idx === -1) return [s, ''];
  return [s.slice(0, idx), s.slice(idx + sep.length)];
}

/**
 * Parse a dotted/bracketed path like "tools[1].args.path" into
 * ["tools", 1, "args", "path"]. Numeric segments inside brackets become
 * numbers so array index lookups work directly.
 */
function parsePath(path: string): (string | number)[] {
  const out: (string | number)[] = [];
  const re = /([^.[\]]+)|\[(\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(path)) !== null) {
    if (m[2] !== undefined) out.push(Number(m[2]));
    else out.push(m[1]!);
  }
  return out;
}

// --- diff bucketization ---------------------------------------------------

interface Buckets {
  additions: string[];
  removals: string[];
  changes: { path: string; before: unknown; after: unknown }[];
}

/**
 * Convert agentsnap's flat `{path, from, to}` change list into the
 * additions/removals/changes vocabulary the MCP tool advertises. A change
 * with `from === undefined` is an addition; `to === undefined` is a
 * removal; otherwise it's a value change.
 */
function bucketizeChanges(
  changes: { path: string; from: unknown; to: unknown }[],
): Buckets {
  const additions: string[] = [];
  const removals: string[] = [];
  const out: Buckets['changes'] = [];
  for (const c of changes) {
    if (c.from === undefined && c.to !== undefined) {
      additions.push(c.path);
    } else if (c.to === undefined && c.from !== undefined) {
      removals.push(c.path);
    } else {
      out.push({ path: c.path, before: c.from, after: c.to });
    }
  }
  return { additions, removals, changes: out };
}

// --- snapshot validation --------------------------------------------------

/**
 * Validate a snapshot against the Trace schema. Returns a list of
 * human-readable issues; empty list = valid.
 */
function validateTrace(value: unknown): string[] {
  const issues: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return ['snapshot must be an object'];
  }
  const obj = value as Record<string, unknown>;

  if (typeof obj.version !== 'number') {
    issues.push('missing or non-numeric `version` field');
  } else if (obj.version !== 1) {
    issues.push(`unsupported version ${obj.version}; expected 1`);
  }

  if ('model' in obj && obj.model !== null && typeof obj.model !== 'string') {
    issues.push('`model` must be a string or null');
  }
  if ('input' in obj && obj.input !== null && typeof obj.input !== 'string') {
    issues.push('`input` must be a string or null');
  }
  if ('output' in obj && obj.output !== null && typeof obj.output !== 'string') {
    issues.push('`output` must be a string or null');
  }

  if (!('tools' in obj) || !Array.isArray(obj.tools)) {
    issues.push('missing or non-array `tools` field');
  } else {
    (obj.tools as unknown[]).forEach((t, i) => {
      if (!t || typeof t !== 'object') {
        issues.push(`tools[${i}] must be an object`);
        return;
      }
      const entry = t as Record<string, unknown>;
      if (typeof entry.name !== 'string' || !entry.name) {
        issues.push(`tools[${i}].name must be a non-empty string`);
      }
      if (!('args' in entry)) {
        issues.push(`tools[${i}] missing \`args\` field`);
      }
      if ('result_hash' in entry && typeof entry.result_hash !== 'string') {
        issues.push(`tools[${i}].result_hash must be a string`);
      }
      if ('error' in entry && entry.error !== null) {
        const e = entry.error as Record<string, unknown> | null;
        if (!e || typeof e !== 'object' || typeof e.message !== 'string') {
          issues.push(`tools[${i}].error must be {name, message}`);
        }
      }
    });
  }

  if ('error' in obj && obj.error !== null) {
    const e = obj.error as Record<string, unknown> | null;
    if (!e || typeof e !== 'object' || typeof e.message !== 'string') {
      issues.push('`error` must be {name, message} or null');
    }
  }

  if (!('fingerprint' in obj)) {
    issues.push('missing `fingerprint` field');
  } else {
    const fp = obj.fingerprint as Record<string, unknown> | null;
    if (!fp || typeof fp !== 'object') {
      issues.push('`fingerprint` must be an object');
    } else {
      if (typeof fp.node !== 'string') {
        issues.push('`fingerprint.node` must be a string');
      }
      if (typeof fp.agentsnap !== 'string') {
        issues.push('`fingerprint.agentsnap` must be a string');
      }
    }
  }

  return issues;
}

// --- bootstrap ------------------------------------------------------------

function errorResult(message: string) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  };
}

const transport = new StdioServerTransport();
await server.connect(transport);

// Polite log to stderr so MCP clients (which read stdout) aren't disturbed.
process.stderr.write('agentsnap MCP server v0.1.0 ready on stdio\n');
