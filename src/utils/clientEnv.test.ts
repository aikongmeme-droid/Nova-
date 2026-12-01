import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { getClientRuntimeEnv, getSafeViteGeminiApiKey } from './clientEnv.ts';

test('getSafeViteGeminiApiKey and getClientRuntimeEnv safely return null when key is missing', () => {
  assert.equal(getSafeViteGeminiApiKey(), null);
  const snapshot = getClientRuntimeEnv();
  assert.equal(snapshot.hasViteGeminiApiKey, false);
  assert.equal(snapshot.viteGeminiApiKey, null);
  assert.equal(typeof snapshot.mode, 'string');
});

test('browser client sources in src/ never reference Node process.env', () => {
  const srcRoot = path.resolve(process.cwd(), 'src');
  const stack = [srcRoot];
  const offenders: string[] = [];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        const text = fs.readFileSync(full, 'utf8');
        if (/\bprocess\.env\b/.test(text)) {
          offenders.push(path.relative(process.cwd(), full));
        }
      }
    }
  }

  assert.deepEqual(offenders, []);
});
