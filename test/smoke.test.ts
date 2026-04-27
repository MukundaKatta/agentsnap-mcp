/**
 * End-to-end smoke test: spawn the MCP server, ask for the tool catalog,
 * and call each tool with a representative input. Validates wire-level
 * shape — no agentsnap internals are mocked.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(__dirname, '..', 'src', 'server.ts');

function rpc(child: ReturnType<typeof spawn>, request: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if ('id' in msg && (msg as { id: number }).id === (request as { id: number }).id) {
            child.stdout?.off('data', onData);
            resolve(msg);
            return;
          }
        } catch {
          // partial line, keep buffering
        }
      }
    };
    child.stdout?.on('data', onData);
    child.on('error', reject);
    child.stdin?.write(JSON.stringify(request) + '\n');
  });
}

async function withServer(fn: (child: ReturnType<typeof spawn>) => Promise<void>) {
  const child = spawn('npx', ['tsx', SERVER], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  // Initialize handshake.
  await rpc(child, {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'smoke-test', version: '1.0.0' },
    },
  });
  child.stdin?.write(
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
  );
  try {
    await fn(child);
  } finally {
    child.kill();
  }
}

test('server lists three tools', async () => {
  await withServer(async (child) => {
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })) as { result: { tools: Array<{ name: string }> } };
    const names = res.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['diff_traces', 'normalize_trace', 'validate_snapshot']);
  });
});

test('normalize_trace coerces a raw tool-call array', async () => {
  await withServer(async (child) => {
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'normalize_trace',
        arguments: {
          trace: [
            { name: 'search', args: { q: 'cats' } },
            { name: 'fetch', args: 'https://example.com' },
          ],
          input: 'find cats',
          model: 'claude-opus-4-7',
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as {
      normalized: { version: number; tools: Array<{ name: string }>; input: string; model: string };
      hash: string;
    };
    assert.equal(payload.normalized.version, 1);
    assert.equal(payload.normalized.tools.length, 2);
    assert.equal(payload.normalized.tools[0]!.name, 'search');
    assert.equal(payload.normalized.input, 'find cats');
    assert.equal(payload.normalized.model, 'claude-opus-4-7');
    assert.match(payload.hash, /^sha256:[0-9a-f]{64}$/);
  });
});

test('normalize_trace produces stable hashes for identical traces', async () => {
  await withServer(async (child) => {
    const trace = [{ name: 'search', args: { q: 'cats' } }];
    const r1 = (await rpc(child, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'normalize_trace', arguments: { trace } },
    })) as { result: { content: Array<{ text: string }> } };
    const r2 = (await rpc(child, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'normalize_trace', arguments: { trace } },
    })) as { result: { content: Array<{ text: string }> } };
    const a = JSON.parse(r1.result.content[0]!.text) as { hash: string };
    const b = JSON.parse(r2.result.content[0]!.text) as { hash: string };
    assert.equal(a.hash, b.hash);
  });
});

test('diff_traces detects tool-name additions', async () => {
  await withServer(async (child) => {
    const baseline = makeTrace([{ name: 'search', args: { q: 'cats' } }]);
    const current = makeTrace([
      { name: 'search', args: { q: 'cats' } },
      { name: 'fetch', args: 'https://example.com' },
    ]);
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'diff_traces',
        arguments: { baseline, current },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as {
      same: boolean;
      status: string;
      changes: { path: string; before: unknown; after: unknown }[];
    };
    assert.equal(payload.same, false);
    assert.equal(payload.status, 'TOOLS_CHANGED');
    assert.ok(payload.changes.length > 0);
  });
});

test('diff_traces returns same=true for identical traces', async () => {
  await withServer(async (child) => {
    const trace = makeTrace([{ name: 'search', args: { q: 'cats' } }]);
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'diff_traces',
        arguments: { baseline: trace, current: trace },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as {
      same: boolean;
      status: string;
    };
    assert.equal(payload.same, true);
    assert.equal(payload.status, 'PASSED');
  });
});

test('diff_traces ignore_paths drops noisy fields before classifying', async () => {
  await withServer(async (child) => {
    const baseline = makeTrace([
      { name: 'search', args: { q: 'cats' }, result_hash: 'sha256:aaa' },
    ]);
    const current = makeTrace([
      { name: 'search', args: { q: 'cats' }, result_hash: 'sha256:bbb' },
    ]);
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'diff_traces',
        arguments: {
          baseline,
          current,
          ignore_paths: ['tools[].result_hash'],
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as {
      same: boolean;
      status: string;
    };
    assert.equal(payload.same, true);
    assert.equal(payload.status, 'PASSED');
  });
});

test('validate_snapshot accepts a well-formed trace', async () => {
  await withServer(async (child) => {
    const snapshot = makeTrace([{ name: 'search', args: { q: 'cats' } }]);
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'validate_snapshot', arguments: { snapshot } },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as {
      valid: boolean;
      issues: string[];
    };
    assert.equal(payload.valid, true);
    assert.deepEqual(payload.issues, []);
  });
});

test('validate_snapshot flags missing required fields', async () => {
  await withServer(async (child) => {
    const res = (await rpc(child, {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'validate_snapshot',
        arguments: {
          snapshot: { tools: [{ name: '' }] }, // missing version, fingerprint, args; empty name
        },
      },
    })) as { result: { content: Array<{ text: string }> } };
    const payload = JSON.parse(res.result.content[0]!.text) as {
      valid: boolean;
      issues: string[];
    };
    assert.equal(payload.valid, false);
    assert.ok(payload.issues.length >= 3);
  });
});

// --- helpers --------------------------------------------------------------

function makeTrace(tools: Array<Record<string, unknown>>) {
  return {
    version: 1,
    model: null,
    input: null,
    output: null,
    tools,
    error: null,
    fingerprint: { node: 'v22.0.0', agentsnap: '0.1.0' },
  };
}
