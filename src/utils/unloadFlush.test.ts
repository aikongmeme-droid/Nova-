import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildKeepaliveUserStateBody,
  dispatchUserStateFlush,
} from './unloadFlush';
import { LOCAL_CHAT_HISTORY_LIMIT, mergeChatHistoryLocally } from './userStateStorage';

test('buildKeepaliveUserStateBody omits chat history so balance flushes stay lightweight and never send transcripts to D1', () => {
  const smallBody = buildKeepaliveUserStateBody({
    userId: 'tg_12345',
    telegramUserId: '12345',
    sessionToken: 'tok_abc',
    tzOffsetMinutes: 0,
    remainingSeconds: 1642,
    elapsedSeconds: 4,
    history: [{ role: 'user', content: 'Hi NOVA' }],
  });
  const parsedSmall = JSON.parse(smallBody) as Record<string, unknown>;
  assert.equal(parsedSmall.remainingSeconds, 1642);
  assert.equal(parsedSmall.elapsedSeconds, 4);
  assert.equal(parsedSmall.sessionToken, 'tok_abc');
  assert.equal(parsedSmall.history, undefined);

  const hugeHistory = Array.from({ length: 20 }, (_, i) => ({
    id: i,
    role: 'assistant',
    content: 'x'.repeat(3000),
  }));
  const trimmedBody = buildKeepaliveUserStateBody({
    userId: 'tg_12345',
    telegramUserId: '12345',
    sessionToken: 'tok_abc',
    tzOffsetMinutes: 0,
    remainingSeconds: 1642,
    elapsedSeconds: 4,
    history: hugeHistory,
  });
  const parsedTrimmed = JSON.parse(trimmedBody) as Record<string, unknown>;
  assert.equal(parsedTrimmed.remainingSeconds, 1642);
  assert.equal(parsedTrimmed.history, undefined);
});

test('mergeChatHistoryLocally preserves >8 permanent local messages across reloads and dedupes turn updates', () => {
  const existing = Array.from({ length: 10 }, (_, idx) => ({
    id: idx + 1,
    role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    content: `Saved local msg #${idx + 1}`,
    language: 'en-US',
    emotion: 'happy',
    createdAt: 1_700_000_000_000 + idx * 5_000,
  }));

  // Server returning [] never deletes existing local history
  assert.equal(mergeChatHistoryLocally(existing, []).length, 10);

  // New turn returns only 2 latest messages -> merged keeps all 10 + adds 2 = 12
  const incomingTurn = [
    {
      id: 1001,
      role: 'user' as const,
      content: 'Turn 6 question',
      language: 'en-US',
      emotion: 'curious',
      createdAt: 1_700_000_100_000,
    },
    {
      id: 1002,
      role: 'assistant' as const,
      content: 'Turn 6 reply',
      language: 'en-US',
      emotion: 'friendlysmile',
      createdAt: 1_700_000_100_001,
    },
  ];
  const merged = mergeChatHistoryLocally(existing, incomingTurn);
  assert.equal(merged.length, 12);
  assert.equal(merged[0].content, 'Saved local msg #1');
  assert.equal(merged[11].content, 'Turn 6 reply');

  // Re-merging identical turn does not create duplicates
  const deduped = mergeChatHistoryLocally(merged, incomingTurn);
  assert.equal(deduped.length, 12);

  // Local history caps cleanly at LOCAL_CHAT_HISTORY_LIMIT (300) for fast mobile storage
  assert.equal(LOCAL_CHAT_HISTORY_LIMIT, 300);
  const oversized = Array.from({ length: 340 }, (_, idx) => ({
    id: idx + 1,
    role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    content: `Cap test msg #${idx + 1}`,
    createdAt: 1_700_000_000_000 + idx * 1000,
  }));
  const capped = mergeChatHistoryLocally(oversized, []);
  assert.equal(capped.length, 300);
  assert.equal(capped[0].content, 'Cap test msg #41');
  assert.equal(capped[299].content, 'Cap test msg #340');
});

test('dispatchUserStateFlush uses sendBeacon on unload and falls back cleanly to keepalive fetch if sendBeacon fails', async () => {
  let fetchCalled = 0;
  let beaconCalled = 0;

  const mode1 = dispatchUserStateFlush({
    payload: {
      userId: 'tg_111',
      telegramUserId: '111',
      sessionToken: 'tok_111',
      tzOffsetMinutes: 0,
      remainingSeconds: 1200,
      elapsedSeconds: 3,
    },
    preferBeacon: true,
    sendBeaconFn: (_url, _data) => {
      beaconCalled += 1;
      return true;
    },
    fetchFn: (async () => {
      fetchCalled += 1;
      return new Response('{}');
    }) as typeof fetch,
  });
  assert.equal(mode1, 'beacon');
  assert.equal(beaconCalled, 1);
  assert.equal(fetchCalled, 0);

  const mode2 = dispatchUserStateFlush({
    payload: {
      userId: 'tg_111',
      telegramUserId: '111',
      sessionToken: 'tok_111',
      tzOffsetMinutes: 0,
      remainingSeconds: 1200,
      elapsedSeconds: 3,
    },
    preferBeacon: true,
    sendBeaconFn: () => false,
    fetchFn: (async (_url, init) => {
      fetchCalled += 1;
      assert.equal(init?.keepalive, true);
      return new Response('{}');
    }) as typeof fetch,
  });
  assert.equal(mode2, 'fetch');
  assert.equal(fetchCalled, 1);

  const stopBody = buildKeepaliveUserStateBody({
    userId: 'tg_999',
    telegramUserId: '999',
    sessionToken: 'tok_999',
    tzOffsetMinutes: 0,
    remainingSeconds: 660,
    elapsedSeconds: 240,
    sessionAction: 'stop',
    settings: { lockedLanguage: 'uz-UZ' },
    lastTopic: 'Practicing Uzbek greetings',
    history: [{ role: 'user', content: 'Hello after 4 minutes' }],
  });
  const parsedStop = JSON.parse(stopBody) as {
    sessionAction?: string;
    elapsedSeconds?: number;
    remainingSeconds?: number;
    lastTopic?: string;
    settings?: { lockedLanguage?: string | null };
  };
  assert.equal(parsedStop.sessionAction, 'stop');
  assert.equal(parsedStop.elapsedSeconds, 240);
  assert.equal(parsedStop.remainingSeconds, 660);
  assert.equal(parsedStop.lastTopic, 'Practicing Uzbek greetings');
  assert.equal(parsedStop.settings?.lockedLanguage, 'uz-UZ');
});
