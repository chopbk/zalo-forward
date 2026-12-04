import { describe, expect, it } from 'vitest';
import { splitBotText, ZALO_BOT_TEXT_LIMIT } from '../src/bot/adapter.js';

describe('splitBotText', () => {
  it('keeps short text as one chunk', () => {
    expect(splitBotText('hello')).toEqual(['hello']);
    expect(splitBotText('')).toEqual([]);
  });

  it('splits long multiline under safe limit', () => {
    const lines = Array.from({ length: 80 }, (_, i) => `${i + 1}. Group name rất dài — id=9045123456789012345`);
    const text = lines.join('\n');
    expect(text.length).toBeGreaterThan(ZALO_BOT_TEXT_LIMIT);
    const parts = splitBotText(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(1900);
    }
    expect(parts.join('\n')).toBe(text);
  });
});
