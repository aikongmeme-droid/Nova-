import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildKeepaliveUserStateBody,
  dispatchUserStateFlush,
} from './unloadFlush';

test('buildKeepaliveUserStateBody includes history when small and strips oversized history to protect balance flush', () => {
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
  assert.ok(Array.isArray(parsedSmall.history));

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
