import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEMO_PERSON, type DemoEnvironment, demoEnvironment } from '../demo/environment';
import type { Misbehavior } from '../demo/fake-quickbooks';
import { buildPayload, depositFrom, DepositInput, expenseFrom, ExpenseInput, matchesPayload } from '../src/proposals/transaction';
import { ProposalService } from '../src/proposals/service';

const fuel = expenseFrom({
  date: '2026-12-15',
  bank_account_id: '35',
  vendor_id: '12',
  memo: 'Van 2',
  lines: [
    { account_id: '61', amount: 86.4, description: 'Fuel' },
    { account_id: '62', amount: 21.99 },
  ],
});
const income = depositFrom({ date: '2026-12-16', bank_account_id: '35', lines: [{ account_id: '80', amount: 325, customer_id: '21' }] });

let demo: DemoEnvironment;
let proposals: ProposalService;
beforeEach(async () => {
  vi.useRealTimers();
  demo = await demoEnvironment();
  proposals = demo.services.proposals;
});
const propose = async (tx = fuel) => (await proposals.propose(tx, DEMO_PERSON)).proposal;
const approve = (id: string) => proposals.approve(id, DEMO_PERSON);
const statusOf = async (id: string) => (await proposals.list()).find((p) => p.id === id)!.status;

describe('proposing', () => {
  it('shows names and sends nothing to QuickBooks', async () => {
    const proposal = await propose();
    expect(proposal).toMatchObject({
      status: 'pending',
      summary: { bankAccount: 'Checking', vendor: 'Corner Fuel Example', total: 108.39, lines: [{ account: 'Vehicle Fuel' }, { account: 'Tools' }] },
    });
    expect(demo.books.creates).toHaveLength(0);
  });

  it('returns the open proposal when the same one comes again', async () => {
    const first = await propose();
    const second = await proposals.propose(fuel, DEMO_PERSON);
    expect(second).toMatchObject({ existing: true, proposal: { id: first.id } });
    expect(await proposals.list()).toHaveLength(1);
  });

  it.each([
    ['an unknown account', { lines: [{ ...fuel.lines[0], accountId: '999' }] }, /no account with id 999/],
    ['an inactive account', { lines: [{ ...fuel.lines[0], accountId: '63' }] }, /inactive/],
    ['an income account on an expense', { lines: [{ ...fuel.lines[0], accountId: '80' }] }, /of type Income/],
    ['a category used as the bank account', { bankAccountId: '61' }, /not Bank/],
    ['an unknown vendor', { vendorId: '99' }, /no vendor/],
    ['more than the limit', { lines: [{ ...fuel.lines[0], cents: 1_000_001 }] }, /limit of \$10,000/],
  ])('refuses %s', async (_, change, reason) => {
    await expect(propose({ ...fuel, ...change })).rejects.toThrow(reason);
    expect(await proposals.list()).toHaveLength(0);
  });

  it('checks the input strictly', () => {
    const good = { date: '2026-12-15', bank_account_id: '35', lines: [{ account_id: '61', amount: 5 }] };
    expect(ExpenseInput.safeParse(good).success).toBe(true);
    const line = good.lines[0];
    for (const bad of [
      { ...good, date: '2026-02-30' },
      { ...good, bank_account_id: "35' OR" },
      { ...good, lines: [] },
      { ...good, lines: [{ ...line, amount: -5 }] },
      { ...good, lines: [{ ...line, amount: 1.234 }] },
      { ...good, memo: 'visible\u202Ehidden' },
      { ...good, memo: 'two\nlines' },
      { ...good, approved: true },
    ]) {
      expect(ExpenseInput.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(DepositInput.safeParse({ ...good, lines: [{ ...line, customer_id: '21' }] }).success).toBe(true);
  });
});

describe('approving', () => {
  it('posts once and reads the record back', async () => {
    const { id } = await propose();
    const result = await approve(id);
    expect(result).toEqual({ outcome: 'posted', recordId: '200' });
    expect(demo.books.creates).toHaveLength(1);
    expect(demo.books.creates[0]).toMatchObject({ type: 'Purchase', body: { TxnDate: '2026-12-15', PrivateNote: `Van 2 | ${id}`, AccountRef: { value: '35' } } });
    expect(await statusOf(id)).toBe('posted');
  });

  it('posts deposits with their customer', async () => {
    const { id } = await propose(income);
    await approve(id);
    expect(demo.books.creates[0]).toMatchObject({
      type: 'Deposit',
      body: { DepositToAccountRef: { value: '35' }, Line: [{ Amount: 325, DepositLineDetail: { Entity: { value: '21', type: 'Customer' } } }] },
    });
  });

  it('posts once when many approvals arrive together', async () => {
    const { id } = await propose();
    const results = await Promise.all(Array.from({ length: 6 }, () => approve(id)));
    expect(results.filter((r) => r.outcome === 'posted')).toHaveLength(1);
    expect(demo.books.creates).toHaveLength(1);
  });

  it('does not post a rejected, posted or unknown proposal', async () => {
    const { id } = await propose();
    expect(await proposals.reject(id, DEMO_PERSON)).toBe(true);
    for (const target of [id, 'QBP-0000000000']) expect((await approve(target)).outcome).toBe('not_pending');
    expect(await proposals.reject(id, DEMO_PERSON)).toBe(false);
    expect(demo.books.creates).toHaveLength(0);
  });

  it('cannot claim a proposal that was decided a moment earlier', async () => {
    // Two requests can both see "pending"; only the vault's own check settles it.
    const claim = (id: string) => demo.vault.claimForPosting(id, DEMO_PERSON, Date.now());
    const rejected = (await propose()).id;
    await proposals.reject(rejected, DEMO_PERSON);
    expect(await claim(rejected)).toBe(false);
    const posted = (await propose(income)).id;
    await approve(posted);
    expect(await claim(posted)).toBe(false);
  });

  it('does not post when posting is switched off', async () => {
    const off = await demoEnvironment({ POSTING_ENABLED: 'false' });
    const { proposal } = await off.services.proposals.propose(fuel, DEMO_PERSON);
    expect((await off.services.proposals.approve(proposal.id, DEMO_PERSON)).outcome).toBe('blocked');
    expect(off.books.creates).toHaveLength(0);
  });

  it('does not post to another company', async () => {
    const { id } = await propose();
    const other = new ProposalService(demo.services.quickbooks, demo.vault, { company: 'production:1', postingEnabled: true, maxAmount: 10_000 });
    expect((await other.approve(id, DEMO_PERSON)).outcome).toBe('not_pending');
    expect(await other.reject(id, DEMO_PERSON)).toBe(false);
    expect(await other.list()).toHaveLength(0);
  });

  it('stops when a name changed since the person saw it', async () => {
    const { id } = await propose();
    demo.books.records.Vendor[1].DisplayName = 'Someone Else';
    expect(await approve(id)).toMatchObject({ outcome: 'blocked', message: expect.stringMatching(/renamed/) });
    expect(demo.books.creates).toHaveLength(0);
  });
});

describe('possible duplicates', () => {
  const parts = expenseFrom({ date: '2026-12-10', bank_account_id: '35', lines: [{ account_id: '60', amount: 412.5 }] });

  it('warns about the same amount from the same account within five days', async () => {
    expect((await propose(parts)).duplicates.found).toMatchObject([{ recordId: '140', who: 'Sample Supply House' }]);
  });

  it('does not warn about other dates, amounts or accounts', async () => {
    for (const change of [{ date: '2026-12-20' }, { bankAccountId: '36' }, { lines: [{ ...parts.lines[0], cents: 41251 }] }]) {
      expect((await propose({ ...parts, ...change })).duplicates.found).toEqual([]);
    }
  });

  it('asks again when a look-alike appears after proposing', async () => {
    const { id } = await propose();
    demo.books.records.Purchase.push({ Id: '190', TxnDate: '2026-12-14', TotalAmt: 108.39, AccountRef: { value: '35' } });
    expect((await approve(id)).outcome).toBe('review_again');
    expect(demo.books.creates).toHaveLength(0);
    expect((await proposals.list())[0].duplicates.found).toMatchObject([{ recordId: '190' }]);
    expect((await approve(id)).outcome).toBe('posted');
  });

  it('warns when the same proposal was posted before, even if QuickBooks no longer lists it nearby', async () => {
    const { id } = await propose();
    await approve(id);
    demo.books.records.Purchase.length = 0;
    const again = await propose();
    expect(again.id).not.toBe(id);
    expect(again.duplicates.found).toMatchObject([{ recordId: '200', memo: `Posted earlier as ${id}` }]);
  });
});

describe('when QuickBooks misbehaves', () => {
  const attempt = async (behavior: Misbehavior) => {
    const { id } = await propose();
    demo.books.nextCreate = behavior;
    return { id, result: await approve(id) };
  };

  it('marks a refusal as failed and lets other proposals through', async () => {
    const { id, result } = await attempt('refuses');
    expect(result).toMatchObject({ outcome: 'failed', message: expect.stringMatching(/closed accounting period/) });
    expect(await statusOf(id)).toBe('failed');
    expect((await approve((await propose(income)).id)).outcome).toBe('posted');
  });

  it('keeps the proposal waiting when QuickBooks was too busy', async () => {
    const { id, result } = await attempt('too_busy');
    expect(result.outcome).toBe('try_again');
    expect((await approve(id)).outcome).toBe('posted');
  });

  it.each(['saved_but_no_answer', 'saves_wrong_amount'] as const)('blocks all posting after "%s" until a person checks', async (behavior) => {
    const { id, result } = await attempt(behavior);
    expect(result.outcome).toBe('uncertain');
    const next = await propose(income);
    expect((await approve(next.id)).outcome).toBe('blocked');
    expect(await proposals.resolveUncertain(id, true, DEMO_PERSON)).toBe(true);
    expect((await approve(next.id)).outcome).toBe('posted');
  });

  it('posts after a person confirms it was never saved', async () => {
    const { id } = await attempt('not_saved_no_answer');
    await proposals.resolveUncertain(id, false, DEMO_PERSON);
    expect((await approve(id)).outcome).toBe('posted');
    expect(demo.books.records.Purchase.filter((p) => String(p.PrivateNote).includes(id))).toHaveLength(1);
  });

  it('catches a person who says "not there" when it is', async () => {
    const { id } = await attempt('saved_but_no_answer');
    await proposals.resolveUncertain(id, false, DEMO_PERSON);
    expect((await approve(id)).outcome).toBe('review_again'); // it shows up as a look-alike
    expect((await approve(id)).outcome).toBe('posted'); // and QuickBooks gets the same request id
    expect(demo.books.records.Purchase.filter((p) => String(p.PrivateNote).includes(id))).toHaveLength(1);
  });

  it('lets a person settle a post whose request died, but not while it may still be running', async () => {
    const { id } = await propose();
    await demo.vault.claimForPosting(id, DEMO_PERSON, Date.now());
    expect(await proposals.resolveUncertain(id, false, DEMO_PERSON)).toBe(false);
    vi.useFakeTimers({ now: Date.now() + 121_000, toFake: ['Date'] });
    const later = new ProposalService(demo.services.quickbooks, demo.vault, { company: (await demo.vault.proposal(id))!.company, postingEnabled: true, maxAmount: 10_000 });
    expect(await later.resolveUncertain(id, false, DEMO_PERSON)).toBe(true);
    expect(await statusOf(id)).toBe('pending');
  });

  it('compares every part of the saved record', () => {
    const sent = buildPayload(fuel, 'QBP-1');
    const saved = { ...structuredClone(sent), Id: '5', TotalAmt: 108.39 } as any;
    expect(matchesPayload(saved, sent)).toBe(true);
    const changes: ((r: any) => void)[] = [
      (r) => (r.TxnDate = '2026-12-14'),
      (r) => (r.PrivateNote = 'x'),
      (r) => (r.AccountRef.value = '36'),
      (r) => (r.EntityRef.value = '11'),
      (r) => (r.TotalAmt = 1),
      (r) => (r.Line[0].Amount = 1),
      (r) => (r.Line[0].AccountBasedExpenseLineDetail.AccountRef.value = '62'),
      (r) => r.Line.reverse(),
      (r) => r.Line.pop(),
      (r) => delete r.Id,
    ];
    for (const change of changes) {
      const copy = structuredClone(saved);
      change(copy);
      expect(matchesPayload(copy, sent), String(change)).toBe(false);
    }
  });
});
