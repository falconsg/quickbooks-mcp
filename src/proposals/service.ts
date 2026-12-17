/**
 * Propose, approve, reject.
 *
 * Claude can only reach `propose`. `approve` is called by the approvals page after
 * a person on the approver list clicks the button.
 */
import { sha256 } from '../crypto';
import type { QbRecord, QuickBooksClient } from '../quickbooks/client';
import { badInput, QuickBooksError } from '../quickbooks/errors';
import type { ProposalRow, ProposalStatus, Vault } from '../vault/store';
import { buildPayload, type Kind, matchesPayload, recordType, totalCents, type Transaction } from './transaction';

/** The proposal as a person reads it: names, not ids. */
export interface Summary {
  kind: Kind;
  date: string;
  bankAccount: string;
  vendor: string | null;
  memo: string;
  total: number;
  lines: { account: string; amount: number; description: string; customer: string | null }[];
}

export interface PossibleDuplicate {
  recordId: string;
  date: string;
  amount: number;
  who: string;
  memo: string;
}

export interface DuplicateCheck {
  found: PossibleDuplicate[];
  /** False when there were too many transactions in the period to check them all. */
  complete: boolean;
}

export interface Proposal {
  id: string;
  status: ProposalStatus;
  summary: Summary;
  duplicates: DuplicateCheck;
  created: number;
  createdBy: string;
  decided: number | null;
  decidedBy: string | null;
  recordId: string | null;
  note: string | null;
}

interface Plan {
  transaction: Transaction;
  summary: Summary;
}

export type ApprovalResult =
  | { outcome: 'posted'; recordId: string }
  | { outcome: 'review_again' | 'blocked' | 'not_pending' | 'failed' | 'try_again' | 'uncertain'; message: string };

const BANK_TYPES = ['Bank'];
const CATEGORY_TYPES: Record<Kind, string[]> = {
  expense: ['Expense', 'Other Expense', 'Cost of Goods Sold'],
  deposit: ['Income', 'Other Income'],
};
const DUPLICATE_WINDOW_DAYS = 5;

export interface ServiceOptions {
  /** Identifies the company, so proposals never cross over to another one. */
  company: string;
  postingEnabled: boolean;
  maxAmount: number;
  now?: () => number;
}

const newId = () =>
  `QBP-${[...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}`;

export function toProposal(row: ProposalRow): Proposal {
  const { company: _company, kind: _kind, plan, duplicates, ...rest } = row;
  return { ...rest, summary: (JSON.parse(plan) as Plan).summary, duplicates: JSON.parse(duplicates) as DuplicateCheck };
}

export class ProposalService {
  private readonly now: () => number;

  constructor(
    private readonly quickbooks: QuickBooksClient,
    private readonly vault: Vault,
    private readonly options: ServiceOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  get postingEnabled(): boolean {
    return this.options.postingEnabled;
  }

  async propose(transaction: Transaction, who: string): Promise<{ proposal: Proposal; existing: boolean }> {
    const total = totalCents(transaction);
    if (total > this.options.maxAmount * 100) {
      throw badInput(`The total is over this server's limit of $${this.options.maxAmount.toLocaleString('en-US')} per proposal`);
    }
    const summary = await this.describe(transaction);
    const fingerprint = await sha256(JSON.stringify(transaction));
    const duplicates = await this.findDuplicates(transaction, fingerprint);

    const id = newId();
    const saved = await this.vault.propose({
      id,
      company: this.options.company,
      fingerprint,
      kind: transaction.kind,
      plan: JSON.stringify({ transaction, summary } satisfies Plan),
      duplicates: JSON.stringify(duplicates),
      createdBy: who,
      now: this.now(),
    });
    if ('full' in saved) throw badInput('Too many proposals are waiting. Someone has to approve or reject some first');
    if (!saved.existing) await this.log(who, 'proposed', id);
    return { proposal: toProposal(saved.proposal), existing: saved.existing };
  }

  async list(limit = 50): Promise<Proposal[]> {
    return (await this.vault.proposals(this.options.company, limit)).map(toProposal);
  }

  async reject(id: string, who: string): Promise<boolean> {
    if (!(await this.load(id))) return false;
    const done = await this.vault.reject(id, who, this.now());
    if (done) await this.log(who, 'rejected', id);
    return done;
  }

  async resolveUncertain(id: string, isInQuickBooks: boolean, who: string): Promise<boolean> {
    if (!(await this.load(id))) return false;
    const done = await this.vault.resolveUncertain(id, isInQuickBooks, who, this.now());
    if (done) await this.log(who, isInQuickBooks ? 'confirmed in QuickBooks' : 'confirmed not in QuickBooks', id);
    return done;
  }

  /**
   * Post an approved proposal exactly once.
   *
   * 1. Check that names and accounts are still what the person saw.
   * 2. Look for new look-alikes. If one appeared, show it and ask again.
   * 3. Claim the proposal in the vault, so a double click cannot post twice.
   * 4. Send it, read it back, and compare.
   */
  async approve(id: string, who: string): Promise<ApprovalResult> {
    if (!this.options.postingEnabled) {
      return { outcome: 'blocked', message: 'Posting is switched off on this server (POSTING_ENABLED).' };
    }
    const row = await this.load(id);
    if (!row || row.status !== 'pending') {
      return { outcome: 'not_pending', message: 'This proposal is no longer waiting for approval.' };
    }
    const { transaction, summary } = JSON.parse(row.plan) as Plan;

    try {
      const current = await this.describe(transaction);
      if (JSON.stringify(current) !== JSON.stringify(summary)) {
        return {
          outcome: 'blocked',
          message: 'An account, vendor or customer was renamed in QuickBooks since this was proposed. Reject it and ask for a new proposal.',
        };
      }
      const shown = JSON.parse(row.duplicates) as DuplicateCheck;
      const found = await this.findDuplicates(transaction, null);
      const known = new Set(shown.found.map((d) => d.recordId));
      if (found.found.some((d) => !known.has(d.recordId))) {
        await this.vault.setDuplicates(id, JSON.stringify(found));
        return { outcome: 'review_again', message: 'A similar transaction has appeared in QuickBooks. Check it below, then approve again if this one is still right.' };
      }
    } catch (error) {
      if (error instanceof QuickBooksError) return { outcome: 'try_again', message: `Nothing was posted. ${error.message}.` };
      throw error;
    }

    if (!(await this.vault.claimForPosting(id, who, this.now()))) {
      return { outcome: 'blocked', message: 'Another posting is in progress or needs checking first. Nothing was posted.' };
    }
    await this.log(who, 'approved', id);
    const result = await this.post(id, transaction);
    await this.log(who, result.outcome === 'posted' ? `posted as record ${result.recordId}` : `posting: ${result.outcome}`, id);
    return result;
  }

  private async post(id: string, transaction: Transaction): Promise<ApprovalResult> {
    const type = recordType(transaction.kind);
    const payload = buildPayload(transaction, id);
    let recordId: string | null = null;
    try {
      // The same proposal always sends the same request id, so even a repeat after
      // an unclear answer cannot create a second record in QuickBooks.
      const requestId = await sha256(`${this.options.company}:${id}`);
      const saved = await this.quickbooks.create(type, payload, requestId);
      recordId = /^\d+$/.test(String(saved?.Id)) ? String(saved!.Id) : null;
      const readBack = recordId ? await this.quickbooks.get(type, recordId) : undefined;
      if (recordId && matchesPayload(readBack, payload)) {
        await this.vault.finishPosting(id, 'posted', recordId, null);
        return { outcome: 'posted', recordId };
      }
      const message = recordId
        ? `QuickBooks saved record ${recordId}, but it does not match what was approved.`
        : 'QuickBooks answered without a record number.';
      await this.vault.finishPosting(id, 'uncertain', recordId, message);
      return { outcome: 'uncertain', message };
    } catch (error) {
      // Once a record exists, no later error can mean "nothing was saved".
      if (!recordId && error instanceof QuickBooksError && error.definite) {
        const refused = error.code === 'refused' || error.code === 'not_found';
        await this.vault.finishPosting(id, refused ? 'failed' : 'pending', null, error.message);
        return { outcome: refused ? 'failed' : 'try_again', message: `Nothing was posted. ${error.message}.` };
      }
      const reason = error instanceof QuickBooksError ? error.message : 'The answer from QuickBooks could not be read';
      const message = `${reason}. The transaction may have been saved.`;
      await this.vault.finishPosting(id, 'uncertain', recordId, message);
      return { outcome: 'uncertain', message };
    }
  }

  private async load(id: string): Promise<ProposalRow | null> {
    const row = await this.vault.proposal(id);
    return row?.company === this.options.company ? row : null;
  }

  private log(who: string, action: string, detail: string): Promise<void> {
    return this.vault.addAudit(this.now(), who, action, detail);
  }

  /** Look up every id, refuse the ones that don't fit, and return names for the person approving. */
  private async describe(tx: Transaction): Promise<Summary> {
    const [accounts, vendors, customers] = await Promise.all([
      this.quickbooks.byIds('Account', [tx.bankAccountId, ...tx.lines.map((l) => l.accountId)]),
      this.quickbooks.byIds('Vendor', [tx.vendorId]),
      this.quickbooks.byIds('Customer', tx.lines.map((l) => l.customerId)),
    ]);
    const nameOf = (record: QbRecord) => String(record.FullyQualifiedName ?? record.DisplayName ?? record.Name ?? record.Id);
    const need = (records: Map<string, QbRecord>, id: string, what: string, types?: string[]): string => {
      const record = records.get(id);
      if (!record) throw badInput(`There is no ${what} with id ${id}`);
      if (record.Active === false) throw badInput(`The ${what} "${nameOf(record)}" is inactive`);
      if (types && !types.includes(record.AccountType)) {
        throw badInput(`"${nameOf(record)}" is of type ${record.AccountType}, not ${types.join(' or ')}`);
      }
      return nameOf(record);
    };
    return {
      kind: tx.kind,
      date: tx.date,
      bankAccount: need(accounts, tx.bankAccountId, 'bank account', BANK_TYPES),
      vendor: tx.vendorId ? need(vendors, tx.vendorId, 'vendor') : null,
      memo: tx.memo,
      total: totalCents(tx) / 100,
      lines: tx.lines.map((line) => ({
        account: need(accounts, line.accountId, 'account', CATEGORY_TYPES[tx.kind]),
        amount: line.cents / 100,
        description: line.description,
        customer: line.customerId ? need(customers, line.customerId, 'customer') : null,
      })),
    };
  }

  /** Same bank account, same total, within a few days: probably the same money entered twice. */
  private async findDuplicates(tx: Transaction, fingerprint: string | null): Promise<DuplicateCheck> {
    const day = (offset: number) => new Date(Date.parse(`${tx.date}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
    const { rows, complete } = await this.quickbooks.transactionsBetween(
      recordType(tx.kind),
      day(-DUPLICATE_WINDOW_DAYS),
      day(DUPLICATE_WINDOW_DAYS),
    );
    const total = totalCents(tx);
    const found = rows
      .filter((row) => {
        const bank = tx.kind === 'expense' ? row.AccountRef?.value : row.DepositToAccountRef?.value;
        return bank === tx.bankAccountId && Math.round(Number(row.TotalAmt) * 100) === total;
      })
      .slice(0, 10)
      .map((row) => ({
        recordId: String(row.Id),
        date: String(row.TxnDate),
        amount: total / 100,
        who: String(row.EntityRef?.name ?? ''),
        memo: String(row.PrivateNote ?? '').slice(0, 200),
      }));
    const twin = fingerprint ? await this.vault.postedTwin(this.options.company, fingerprint) : null;
    if (twin?.recordId && !found.some((d) => d.recordId === twin.recordId)) {
      found.push({ recordId: twin.recordId, date: tx.date, amount: total / 100, who: '', memo: `Posted earlier as ${twin.id}` });
    }
    return { found, complete };
  }
}
