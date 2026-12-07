import { describe, expect, it } from 'vitest';
import { parseInboxCommand } from '../src/bot/parse-inbox.js';

describe('parseInboxCommand', () => {
  it('parses dm inbox on/off/status', () => {
    expect(parseInboxCommand('/inbox on')).toEqual({
      kind: 'dm',
      action: 'on',
    });
    expect(parseInboxCommand('/inbox off')).toEqual({
      kind: 'dm',
      action: 'off',
    });
    expect(parseInboxCommand('/inbox')).toEqual({
      kind: 'dm',
      action: 'status',
    });
  });

  it('parses group inbox', () => {
    expect(parseInboxCommand('/ginbox on')).toEqual({
      kind: 'group',
      action: 'on',
    });
    expect(parseInboxCommand('/groupinbox off')).toEqual({
      kind: 'group',
      action: 'off',
    });
  });
});
