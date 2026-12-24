import test from 'node:test';
import assert from 'node:assert/strict';
import type { HistoryMessage } from '../shared/userStateTypes';
import {
  clearChatMessagesInDb,
  formatChatDayLabel,
  groupMessagesByDay,
  loadAllChatMessagesFromDb,
  migrateLegacyLocalStorageHistory,
  saveChatMessagesToDb,
} from './chatIndexedDb';

test('chatIndexedDb saves, loads, migrates legacy history losslessly, and clears manually', async () => {
  await clearChatMessagesInDb();

  const initial: HistoryMessage[] = [
    { id: 1001, role: 'user', content: 'Привет!', createdAt: 1_700_000_001_000 },
    { id: 1002, role: 'assistant', content: 'Привет! Как ты?', createdAt: 1_700_000_002_000 },
  ];
  await saveChatMessagesToDb(initial);

  const loaded = await loadAllChatMessagesFromDb();
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0].content, 'Привет!');
  assert.equal(loaded[1].content, 'Привет! Как ты?');

  const legacy: HistoryMessage[] = [
    { id: 1002, role: 'assistant', content: 'Привет! Как ты?', createdAt: 1_700_000_002_000 },
    { id: 900, role: 'user', content: 'Old message', createdAt: 1_699_900_000_000 },
  ];
  const merged = await migrateLegacyLocalStorageHistory(legacy);
  assert.equal(merged.length, 3);
  assert.equal(merged[0].content, 'Old message');
  assert.equal(merged[2].content, 'Привет! Как ты?');

  await clearChatMessagesInDb();
  const afterClear = await loadAllChatMessagesFromDb();
  assert.equal(afterClear.length, 0);
});

test('groupMessagesByDay and formatChatDayLabel group messages into Today, Yesterday, and calendar dates', () => {
  const now = new Date(2026, 11, 24, 14, 0, 0).getTime(); // 24 Dec 2026
  const yesterday = new Date(2026, 11, 23, 18, 30, 0).getTime();
  const dec20 = new Date(2026, 11, 20, 9, 15, 0).getTime();
  const lastYear = new Date(2025, 11, 23, 11, 0, 0).getTime();

  assert.equal(formatChatDayLabel(now, now), 'Today');
  assert.equal(formatChatDayLabel(yesterday, now), 'Yesterday');
  assert.equal(formatChatDayLabel(dec20, now), '20 Dec');
  assert.equal(formatChatDayLabel(lastYear, now), '23 Dec 2025');

  const messages: HistoryMessage[] = [
    { id: 1, role: 'user', content: 'Earlier', createdAt: dec20 },
    { id: 2, role: 'assistant', content: 'Reply yesterday', createdAt: yesterday },
    { id: 3, role: 'user', content: 'Hello today', createdAt: now - 5000 },
    { id: 4, role: 'assistant', content: 'Hi there!', createdAt: now },
  ];
  const groups = groupMessagesByDay(messages, now);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].label, '20 Dec');
  assert.equal(groups[0].items.length, 1);
  assert.equal(groups[1].label, 'Yesterday');
  assert.equal(groups[1].items.length, 1);
  assert.equal(groups[2].label, 'Today');
  assert.equal(groups[2].items.length, 2);
});
