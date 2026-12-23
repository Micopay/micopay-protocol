import { afterAll, describe, expect, it } from 'vitest';
import i18n from '../i18n';
import { receiptStatusLabel } from '../pages/SuccessScreen';

/**
 * UX-1: the receipt must show the trade status in the user's language,
 * never the raw server value, and an unknown value must fall back to a
 * translated "unknown" instead of the key.
 */

const STATES = [
  'pending',
  'locked',
  'revealing',
  'completed',
  'cancelled',
  'expired',
  'refunded',
] as const;

const EXPECTED = {
  es: {
    pending: 'Pendiente',
    locked: 'Bloqueado',
    revealing: 'Revelando',
    completed: 'Completado',
    cancelled: 'Cancelado',
    expired: 'Expirado',
    refunded: 'Reembolsado',
    unknown: 'Estado desconocido',
  },
  en: {
    pending: 'Pending',
    locked: 'Locked',
    revealing: 'Revealing',
    completed: 'Completed',
    cancelled: 'Cancelled',
    expired: 'Expired',
    refunded: 'Refunded',
    unknown: 'Unknown status',
  },
} as const;

const originalLanguage = i18n.language;

afterAll(async () => {
  await i18n.changeLanguage(originalLanguage);
});

describe.each(['es', 'en'] as const)('receipt status in %s', (language) => {
  it('translates every trade state', async () => {
    await i18n.changeLanguage(language);

    for (const state of STATES) {
      expect(receiptStatusLabel(state)).toBe(EXPECTED[language][state]);
    }
  });

  it('translates an unknown status instead of showing it raw', async () => {
    await i18n.changeLanguage(language);

    expect(receiptStatusLabel('something_new')).toBe(EXPECTED[language].unknown);
  });

  it('is case-insensitive on the server value', async () => {
    await i18n.changeLanguage(language);

    expect(receiptStatusLabel('COMPLETED')).toBe(EXPECTED[language].completed);
  });
});
