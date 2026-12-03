import { describe, expect, it } from 'vitest';
import { BooksValidationError, refundLine, validateRefundAccount, zenginName } from '../../src/shared/books.js';

// 返金先 (2026-12-03): the holder's name as a bank transfer takes it, and the account's checks. Synthetic names only.

describe('refund accounts (返金先)', () => {
  it('writes a holder’s name as a transfer takes it', () => {
    expect(zenginName('ごうせい　たろう')).toBe('ｺﾞｳｾｲ ﾀﾛｳ');
    expect(zenginName('ゴウセイ・パール')).toBe('ｺﾞｳｾｲ ﾊﾟ-ﾙ');
    expect(zenginName('きょうこ')).toBe('ｷﾖｳｺ');
    expect(zenginName('ｶ)ｱｵｿﾞﾗ')).toBe('ｶ)ｱｵｿﾞﾗ');
    expect(zenginName('ヴィ ｓｍｉｔｈ')).toBe('ｳﾞｲ SMITH');
  });

  it('checks the codes, the number and the name, and lets cash go without an account', () => {
    const base = { method: 'transfer', bankCode: '0310', bankName: '', branchCode: '101', branchName: '', accountType: 1, accountNumber: '1234567', holder: 'ｺﾞｳｾｲ ﾀﾛｳ' };
    expect(validateRefundAccount(base)).toMatchObject({ accountNumber: '1234567' });
    expect(refundLine(validateRefundAccount(base))).toBe('0310 / 101 / 普通 1234567 / ｺﾞｳｾｲ ﾀﾛｳ');
    const field = (input: Record<string, unknown>) => {
      try {
        validateRefundAccount(input);
        return null;
      } catch (err) {
        return err instanceof BooksValidationError ? err.field : 'other';
      }
    };
    expect(field({ ...base, bankCode: '310' })).toBe('bankCode');
    expect(field({ ...base, branchCode: '1' })).toBe('branchCode');
    expect(field({ ...base, accountType: 3 })).toBe('accountType');
    expect(field({ ...base, accountNumber: '12345' })).toBe('accountNumber');
    expect(field({ ...base, holder: '合成太郎' })).toBe('holder');
    expect(field({ ...base, holder: 'ｱ'.repeat(31) })).toBe('holder');
    expect(validateRefundAccount({ method: 'cash' })).toMatchObject({ method: 'cash', bankCode: '' });
    expect(field({ method: 'cash', bankCode: '0310' })).toBe('branchCode');
  });
});
