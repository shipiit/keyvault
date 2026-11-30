import { describe, it, expect } from 'vitest';
import { parseCsv, parseCsvObjects, toCsv } from '../../src/core/csv.js';
import { ParseError } from '../../src/core/errors.js';

describe('parseCsv', () => {
  it('splits plain rows and fields', () => {
    expect(parseCsv('a,b,c\n1,2,3')).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
    ]);
  });

  it('keeps commas inside quoted fields', () => {
    expect(parseCsv('"pass,word",x')).toEqual([['pass,word', 'x']]);
  });

  it('unescapes doubled quotes', () => {
    expect(parseCsv('"say ""hi""",x')).toEqual([['say "hi"', 'x']]);
  });

  it('keeps newlines inside quoted fields', () => {
    expect(parseCsv('"line1\nline2",x\ny,z')).toEqual([
      ['line1\nline2', 'x'],
      ['y', 'z'],
    ]);
  });

  it('treats CRLF, LF and CR as single line endings', () => {
    expect(parseCsv('a,b\r\nc,d\ne,f\rg,h')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
      ['e', 'f'],
      ['g', 'h'],
    ]);
  });

  it('strips a leading UTF-8 BOM', () => {
    expect(parseCsv('﻿name,url')[0][0]).toBe('name');
  });

  it('handles a missing trailing newline and a present one alike', () => {
    expect(parseCsv('a,b\n')).toEqual([['a', 'b']]);
    expect(parseCsv('a,b')).toEqual([['a', 'b']]);
  });

  it('preserves empty fields', () => {
    expect(parseCsv('a,,c\n,,')).toEqual([
      ['a', '', 'c'],
      ['', '', ''],
    ]);
  });

  it('skips blank lines', () => {
    expect(parseCsv('a,b\n\n\nc,d\n')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('returns no rows for empty input', () => {
    expect(parseCsv('')).toEqual([]);
  });

  it('rejects non-string input with a ParseError', () => {
    expect(() => parseCsv(null)).toThrow(ParseError);
    expect(() => parseCsv(42)).toThrow('CSV input must be a string');
  });
});

describe('parseCsvObjects', () => {
  it('keys rows by lower-cased, trimmed headers', () => {
    expect(parseCsvObjects(' Name ,URL\nbank,https://b.example')).toEqual([
      { name: 'bank', url: 'https://b.example' },
    ]);
  });

  it('fills short rows with empty strings and ignores extra fields', () => {
    expect(parseCsvObjects('a,b\n1\n1,2,3')).toEqual([
      { a: '1', b: '' },
      { a: '1', b: '2' },
    ]);
  });

  it('returns an empty list when there is only a header or nothing', () => {
    expect(parseCsvObjects('a,b')).toEqual([]);
    expect(parseCsvObjects('')).toEqual([]);
  });
});

describe('toCsv', () => {
  it('joins with CRLF and no trailing newline', () => {
    expect(toCsv(['a', 'b'], [['1', '2']])).toBe('a,b\r\n1,2');
  });

  it('quotes fields containing commas, quotes or line breaks', () => {
    expect(toCsv(['x'], [['a,b'], ['say "hi"'], ['l1\nl2'], ['l1\rl2']])).toBe(
      'x\r\n"a,b"\r\n"say ""hi"""\r\n"l1\nl2"\r\n"l1\rl2"',
    );
  });

  it('writes null and undefined as empty and stringifies other values', () => {
    expect(toCsv(['a', 'b', 'c'], [[null, undefined, 7]])).toBe('a,b,c\r\n,,7');
  });

  it('round-trips awkward values through parseCsv', () => {
    const rows = [['p,w', 'say "hi"', 'a\r\nb', '']];
    expect(parseCsv(toCsv(['a', 'b', 'c', 'd'], rows)).slice(1)).toEqual(rows);
  });
});
