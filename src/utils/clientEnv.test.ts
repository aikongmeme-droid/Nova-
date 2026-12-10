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

test('codebase never ships browser-side or on-device AI (window.ai, LanguageModel, WebGPU LLM)', () => {
  const roots = ['src', 'server', 'api']
    .map((dir) => path.resolve(process.cwd(), dir))
    .filter((dir) => fs.existsSync(dir));
  const standaloneFiles = ['index.html', 'worker.ts', 'server.ts']
    .map((file) => path.resolve(process.cwd(), file))
    .filter((file) => fs.existsSync(file));

  const forbiddenPattern =
    /\bwindow\.ai\b|\bai\.languageModel\b|\bLanguageModel\.create\b|\bnavigator\.gpu\b|@mlc-ai|@xenova|chrome\.aiOriginTrial/i;
  const offenders: string[] = [];

  const scanFile = (full: string) => {
    const text = fs.readFileSync(full, 'utf8');
    if (forbiddenPattern.test(text)) {
      offenders.push(path.relative(process.cwd(), full));
    }
  };

  for (const file of standaloneFiles) {
    scanFile(file);
  }

  const stack = [...roots];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (/\.(ts|tsx|js|jsx|html)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
        scanFile(full);
      }
    }
  }

  assert.deepEqual(offenders, []);
});
