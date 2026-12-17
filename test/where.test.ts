import { describe, expect, it } from 'vitest';
import { parseOrderBy, parseWhere } from '../src/quickbooks/where';

describe('filters from Claude', () => {
  it('rebuilds valid filters in a fixed form', () => {
    expect(parseWhere("TxnDate>='2026-03-01'  and TotalAmt > 500")).toBe("TxnDate >= '2026-03-01' AND TotalAmt > 500");
    expect(parseWhere("DisplayName like 'O\\'Brien%'")).toBe("DisplayName LIKE 'O\\'Brien%'");
    expect(parseWhere("Id in ('1','2') AND Active = TRUE")).toBe("Id IN ('1', '2') AND Active = true");
    expect(parseWhere('  ')).toBe('');
    expect(parseWhere(undefined)).toBe('');
  });

  it.each([
    ["Name = 'a' OR Name = 'b'", /AND/],
    ["Name = 'a' MAXRESULTS 1000", /AND/],
    ["Name = 'a'; DELETE", /unexpected character/],
    ["Name = 'a", /unexpected character/],
    ["Name = 'a' AND", /field name/],
    ['Name LIKE 5', /quoted text/],
    ["Name IN ('a'", /not closed/],
    ["= 'a'", /field name/],
    ['x'.repeat(501), /longer than 500/],
    [Array(11).fill('A = 1').join(' AND '), /more than 10/],
  ])('refuses %s', (filter, reason) => {
    expect(() => parseWhere(filter)).toThrow(reason);
  });

  it('allows one sort field', () => {
    expect(parseOrderBy('TxnDate desc')).toBe('TxnDate DESC');
    expect(() => parseOrderBy('TxnDate DESC, Id')).toThrow(/one field/);
  });
});
