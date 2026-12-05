import { describe, expect, it } from 'vitest';
import { parseClientRequestId } from './request-id.js';

describe('parseClientRequestId', () => {
  describe('happy paths', () => {
    it('returns a valid id as it is', () => {
      expect(parseClientRequestId('client-req_12345678')).toBe('client-req_12345678');
    });
  });

  describe('edge cases', () => {
    it('accepts exactly 8 and exactly 64 characters', () => {
      expect(parseClientRequestId('a'.repeat(8))).toBe('a'.repeat(8));
      expect(parseClientRequestId('Z'.repeat(64))).toBe('Z'.repeat(64));
    });

    it('returns null for a missing or empty header', () => {
      expect(parseClientRequestId(undefined)).toBeNull();
      expect(parseClientRequestId(null)).toBeNull();
      expect(parseClientRequestId('')).toBeNull();
    });
  });

  describe('error cases', () => {
    it.each([
      ['7 characters', 'abcdefg'],
      ['65 characters', 'a'.repeat(65)],
      ['a space', 'abcd efgh'],
      ['a slash', 'abcd/efgh'],
      ['a dot', 'abcd.efgh'],
      ['a line break (log injection)', 'abcdefgh\nlevel=error'],
      ['CRLF', 'abcdefgh\r\nx-evil: 1'],
      ['non-ASCII letters', 'অনুরোধ-আইডি-১২৩৪'],
    ])('rejects an id with %s', (_label, value) => {
      expect(parseClientRequestId(value)).toBeNull();
    });
  });
});
