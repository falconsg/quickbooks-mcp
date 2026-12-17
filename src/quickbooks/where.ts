/**
 * QuickBooks has its own query language and no bound parameters, so text from
 * Claude is never pasted into a query. It is parsed against a small grammar and
 * rebuilt: `Field op value AND Field op value ...`.
 */
import { badInput } from './errors';

type Token = { type: 'text' | 'number' | 'symbol' | 'word'; value: string };

const TOKEN =
  /\s*(?:('(?:[^'\\\n\r]|\\')*')|(-?\d+(?:\.\d+)?)|(<=|>=|=|<|>|\(|\)|,)|([A-Za-z][A-Za-z0-9.]{0,60}))/y;

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < source.length) {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(source);
    if (!match) throw badInput(`The filter has an unexpected character at position ${at + 1}`);
    at = TOKEN.lastIndex;
    const [, text, number, symbol, word] = match;
    if (text) tokens.push({ type: 'text', value: text });
    else if (number) tokens.push({ type: 'number', value: number });
    else if (symbol) tokens.push({ type: 'symbol', value: symbol });
    else tokens.push({ type: 'word', value: word });
  }
  return tokens;
}

/** Operators: = < > <= >= LIKE IN. Values: 'text' (\' for a quote), numbers, true, false. */
export function parseWhere(input: string | undefined): string {
  const source = (input ?? '').trim();
  if (!source) return '';
  if (source.length > 500) throw badInput('The filter is longer than 500 characters');

  const tokens = tokenize(source);
  let i = 0;
  const next = (): Token | undefined => tokens[i++];
  const isWord = (token: Token | undefined, word: string) => token?.type === 'word' && token.value.toUpperCase() === word;

  const value = (): string => {
    const token = next();
    if (token?.type === 'text' || token?.type === 'number') return token.value;
    if (isWord(token, 'TRUE') || isWord(token, 'FALSE')) return token!.value.toLowerCase();
    throw badInput('The filter expects quoted text, a number, true or false after an operator');
  };

  const conditions: string[] = [];
  do {
    const field = next();
    if (field?.type !== 'word' || /^(and|in|like|true|false|or)$/i.test(field.value)) {
      throw badInput('The filter expects a field name');
    }
    const operator = next();
    if (operator?.type === 'symbol' && ['=', '<', '>', '<=', '>='].includes(operator.value)) {
      conditions.push(`${field.value} ${operator.value} ${value()}`);
    } else if (isWord(operator, 'LIKE')) {
      const pattern = next();
      if (pattern?.type !== 'text') throw badInput('LIKE needs quoted text');
      conditions.push(`${field.value} LIKE ${pattern.value}`);
    } else if (isWord(operator, 'IN')) {
      if (next()?.value !== '(') throw badInput('IN needs a list in parentheses');
      const list = [value()];
      while (tokens[i]?.value === ',') {
        i += 1;
        list.push(value());
      }
      if (next()?.value !== ')') throw badInput('The IN list is not closed');
      conditions.push(`${field.value} IN (${list.join(', ')})`);
    } else {
      throw badInput('The filter supports =, <, >, <=, >=, LIKE and IN');
    }
    if (i === tokens.length) break;
    if (!isWord(next(), 'AND')) throw badInput('Join conditions with AND (QuickBooks has no OR)');
  } while (true);

  if (conditions.length > 10) throw badInput('The filter has more than 10 conditions');
  return conditions.join(' AND ');
}

export function parseOrderBy(input: string | undefined): string {
  const source = (input ?? '').trim();
  if (!source) return '';
  const match = /^([A-Za-z][A-Za-z0-9.]{0,60})(?:\s+(ASC|DESC))?$/i.exec(source);
  if (!match) throw badInput('Sort by one field name, optionally followed by ASC or DESC');
  return match[2] ? `${match[1]} ${match[2].toUpperCase()}` : match[1];
}
