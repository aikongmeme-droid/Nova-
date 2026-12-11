import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatCopyTemplate,
  getFoodUiCopy,
  resolveBaseLanguage,
  resolveFoodUiLanguage,
} from './foodUiI18n';

test('foodUiI18n localizes Food Scanner UI cleanly across supported world languages', () => {
  const ru = getFoodUiCopy('ru-RU');
  assert.equal(ru.mainButton, 'СКАНЕР ЕДЫ');
  assert.equal(ru.tabHistoryTitle, 'ИСТОРИЯ МОЕГО ПИТАНИЯ');

  const uz = getFoodUiCopy('uz-UZ');
  assert.equal(uz.mainButton, 'OVQAT SKANERI');
  assert.equal(uz.tabHistoryTitle, 'MENING OVQATLANISH TARIXIM');

  const en = getFoodUiCopy('en-US');
  assert.equal(en.mainButton, 'FOOD SCANNER');
  assert.equal(en.tabHistoryTitle, 'MY FOOD HISTORY');

  for (const lang of ['ru', 'uz', 'en', 'tr', 'es', 'uk', 'kk', 'tg', 'ky', 'de', 'fr', 'ar']) {
    const copy = getFoodUiCopy(lang);
    for (const [key, val] of Object.entries(copy)) {
      assert.ok(typeof val === 'string' && val.trim().length > 0, `Missing ${key} for ${lang}`);
    }
  }
});

test('resolveBaseLanguage, resolveFoodUiLanguage, and formatCopyTemplate handle edge inputs safely', () => {
  assert.equal(resolveBaseLanguage('uz_UZ'), 'uz');
  assert.equal(resolveBaseLanguage(null), 'ru');
  assert.equal(resolveFoodUiLanguage('tr'), 'tr-TR');
  assert.equal(resolveFoodUiLanguage(undefined), 'ru-RU');
  assert.equal(
    formatCopyTemplate(getFoodUiCopy('ru-RU').trialDaysLeftLabel, { days: 29 }),
    'Пробный период: 29 дн.'
  );
  assert.equal(
    formatCopyTemplate(getFoodUiCopy('en-US').scanPaymentSuccess, { scans: 50 }),
    'Payment verified! +50 scans added.'
  );
});
