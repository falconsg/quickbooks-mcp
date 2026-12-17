/** The two things Claude can propose, what they look like in QuickBooks, and how we check what was saved. */
import { z } from 'zod';
import type { QbRecord } from '../quickbooks/client';

const isRealDate = (value: string) => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
const toCents = (value: number) => Math.round(value * 100);
// Control characters have no place in an accounting note and can hide text from the person approving.
const plainText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s), 'Use plain text on one line, without hidden characters');

const id = (what: string) => z.string().regex(/^\d{1,20}$/, 'QuickBooks ids are digits only').describe(`QuickBooks id of ${what}`);
const date = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine(isRealDate, 'That date does not exist')
  .describe('Transaction date, YYYY-MM-DD');
const amount = z
  .number()
  .positive()
  .max(10_000_000)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6, 'Use at most 2 decimals')
  .describe('Dollars, at most 2 decimals');
const description = plainText(1000).optional().describe('What this line is for');
const memo = plainText(1000).optional().describe('Note saved on the transaction');

export const ExpenseInput = z.strictObject({
  date,
  bank_account_id: id('the bank account it was paid from'),
  vendor_id: id('the vendor').optional(),
  memo,
  lines: z
    .array(z.strictObject({ account_id: id('the expense account (category)'), amount, description }))
    .min(1)
    .max(50),
});

export const DepositInput = z.strictObject({
  date,
  bank_account_id: id('the bank account it went into'),
  memo,
  lines: z
    .array(
      z.strictObject({
        account_id: id('the income account (category)'),
        amount,
        description,
        customer_id: id('the customer who paid').optional(),
      }),
    )
    .min(1)
    .max(50),
});

export type Kind = 'expense' | 'deposit';

export interface Transaction {
  kind: Kind;
  date: string;
  bankAccountId: string;
  vendorId: string | null;
  memo: string;
  lines: { accountId: string; cents: number; description: string; customerId: string | null }[];
}

export function expenseFrom(input: z.infer<typeof ExpenseInput>): Transaction {
  return {
    kind: 'expense',
    date: input.date,
    bankAccountId: input.bank_account_id,
    vendorId: input.vendor_id ?? null,
    memo: input.memo ?? '',
    lines: input.lines.map((l) => ({
      accountId: l.account_id,
      cents: toCents(l.amount),
      description: l.description ?? '',
      customerId: null,
    })),
  };
}

export function depositFrom(input: z.infer<typeof DepositInput>): Transaction {
  return {
    kind: 'deposit',
    date: input.date,
    bankAccountId: input.bank_account_id,
    vendorId: null,
    memo: input.memo ?? '',
    lines: input.lines.map((l) => ({
      accountId: l.account_id,
      cents: toCents(l.amount),
      description: l.description ?? '',
      customerId: l.customer_id ?? null,
    })),
  };
}

export const totalCents = (tx: Transaction) => tx.lines.reduce((sum, line) => sum + line.cents, 0);
/** What QuickBooks calls each kind. */
export const recordType = (kind: Kind) => (kind === 'expense' ? 'Purchase' : 'Deposit');

/** The QuickBooks payload. The proposal id goes in the note, so a person can find the record later. */
export function buildPayload(tx: Transaction, proposalId: string): Record<string, any> {
  const detailType = tx.kind === 'expense' ? 'AccountBasedExpenseLineDetail' : 'DepositLineDetail';
  return {
    TxnDate: tx.date,
    CurrencyRef: { value: 'USD' },
    PrivateNote: tx.memo ? `${tx.memo} | ${proposalId}` : proposalId,
    ...(tx.kind === 'expense'
      ? {
          PaymentType: 'Cash',
          AccountRef: { value: tx.bankAccountId },
          ...(tx.vendorId ? { EntityRef: { value: tx.vendorId, type: 'Vendor' } } : {}),
        }
      : { DepositToAccountRef: { value: tx.bankAccountId } }),
    Line: tx.lines.map((line) => ({
      Amount: line.cents / 100,
      ...(line.description ? { Description: line.description } : {}),
      DetailType: detailType,
      [detailType]: {
        AccountRef: { value: line.accountId },
        ...(line.customerId ? { Entity: { value: line.customerId, type: 'Customer' } } : {}),
      },
    })),
  };
}

/** True only when the record in QuickBooks is exactly what was approved. */
export function matchesPayload(saved: QbRecord | undefined, sent: Record<string, any>): boolean {
  if (!saved || !/^\d+$/.test(String(saved.Id))) return false;
  const ref = (value: { value?: string } | undefined) => value?.value ?? null;
  const text = (value: unknown) => String(value ?? '').trim();
  const cents = (value: unknown) => Math.round(Number(value) * 100);

  const detailType = sent.Line[0].DetailType as string;
  const savedLines = (saved.Line ?? []).filter((l: { DetailType?: string }) => l.DetailType === detailType);
  const sentTotal = sent.Line.reduce((sum: number, l: { Amount: number }) => sum + cents(l.Amount), 0);

  return (
    saved.TxnDate === sent.TxnDate &&
    (ref(saved.CurrencyRef) ?? 'USD') === 'USD' &&
    text(saved.PrivateNote) === text(sent.PrivateNote) &&
    ref(saved.AccountRef) === ref(sent.AccountRef) &&
    ref(saved.DepositToAccountRef) === ref(sent.DepositToAccountRef) &&
    ref(saved.EntityRef) === ref(sent.EntityRef) &&
    cents(saved.TotalAmt) === sentTotal &&
    savedLines.length === sent.Line.length &&
    savedLines.every((line: Record<string, any>, i: number) => {
      const expected = sent.Line[i];
      return (
        cents(line.Amount) === cents(expected.Amount) &&
        text(line.Description) === text(expected.Description) &&
        ref(line[detailType]?.AccountRef) === ref(expected[detailType].AccountRef) &&
        ref(line[detailType]?.Entity) === ref(expected[detailType].Entity)
      );
    })
  );
}
