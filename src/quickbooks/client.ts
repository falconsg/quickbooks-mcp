/** The QuickBooks Online accounting API for one company: allow-listed reads, and create for the two record types we post. */
import { defaultFetcher, type Fetcher, limitedJson } from '../http';
import type { Vault } from '../vault/store';
import { apiBase, getAccessToken, type QuickBooksConfig } from './connection';
import { badInput, QuickBooksError } from './errors';
import { flattenReport, type FlatReport } from './report';
import { parseOrderBy, parseWhere } from './where';

/** Record types Claude may read. */
export const READABLE = [
  'Account', 'Bill', 'Customer', 'Deposit', 'Invoice', 'Item', 'Payment', 'Purchase', 'SalesReceipt', 'Vendor',
] as const;
export type Readable = (typeof READABLE)[number];

export const REPORTS = ['ProfitAndLoss', 'BalanceSheet', 'TransactionList', 'GeneralLedger'] as const;
export type ReportName = (typeof REPORTS)[number];

export type QbRecord = { Id: string; SyncToken?: string; Active?: boolean } & Record<string, any>;

const MINOR_VERSION = 'minorversion=75';
const MAX_BYTES = 8 * 1024 * 1024;

/** QuickBooks bookkeeping fields that only add noise for Claude. */
const NOISE = new Set(['MetaData', 'domain', 'sparse', 'PurchaseEx', 'V4IDPseudonym', 'CustomExtensions', 'Lat', 'Long']);

export function tidy<T>(value: T): T {
  if (Array.isArray(value)) return value.map(tidy) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !NOISE.has(key))
      .map(([key, v]) => [key, tidy(v)]),
  ) as T;
}

export class QuickBooksClient {
  constructor(
    private readonly config: QuickBooksConfig,
    private readonly vault: Vault,
    private readonly fetcher: Fetcher = defaultFetcher,
  ) {}

  async company(): Promise<{ name: string; environment: string }> {
    const data = await this.request(`/companyinfo/${this.config.QB_REALM_ID}?${MINOR_VERSION}`);
    return { name: String(data.CompanyInfo?.CompanyName ?? ''), environment: this.config.QB_ENVIRONMENT };
  }

  async list(
    type: Readable,
    options: { where?: string; orderBy?: string; limit?: number; start?: number } = {},
  ): Promise<{ records: QbRecord[]; next: number | null }> {
    const { limit = 25, start = 1 } = options;
    const where = parseWhere(options.where);
    const orderBy = parseOrderBy(options.orderBy);
    const records = await this.query(
      type,
      `${where ? ` WHERE ${where}` : ''}${orderBy ? ` ORDERBY ${orderBy}` : ''} STARTPOSITION ${start} MAXRESULTS ${limit}`,
    );
    return { records: records.map(tidy), next: records.length === limit ? start + limit : null };
  }

  /** Records by id, including inactive ones, as a map. */
  async byIds(type: Readable, ids: (string | null | undefined)[]): Promise<Map<string, QbRecord>> {
    const wanted = [...new Set(ids.filter((id): id is string => !!id))];
    if (!wanted.length) return new Map();
    if (wanted.some((id) => !/^\d+$/.test(id))) throw badInput('QuickBooks ids are digits only');
    const list = wanted.map((id) => `'${id}'`).join(', ');
    const rows = await this.query(type, ` WHERE Id IN (${list}) AND Active IN (true, false) MAXRESULTS 1000`);
    return new Map(rows.map((row) => [String(row.Id), row]));
  }

  /** Purchases or deposits dated between two days (inclusive). */
  async transactionsBetween(type: 'Purchase' | 'Deposit', from: string, to: string): Promise<{ rows: QbRecord[]; complete: boolean }> {
    const rows = await this.query(type, ` WHERE TxnDate >= '${from}' AND TxnDate <= '${to}' MAXRESULTS 1000`);
    return { rows, complete: rows.length < 1000 };
  }

  async get(type: Readable, id: string): Promise<QbRecord> {
    if (!/^\d{1,20}$/.test(id)) throw badInput('QuickBooks ids are digits only');
    const data = await this.request(`/${type.toLowerCase()}/${id}?${MINOR_VERSION}`);
    if (!data[type]) throw new QuickBooksError('quickbooks_error', 'QuickBooks sent an unexpected answer');
    return tidy(data[type]);
  }

  async report(name: ReportName, params: Record<string, string | undefined>): Promise<FlatReport> {
    const query = new URLSearchParams(MINOR_VERSION);
    for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);
    return flattenReport(await this.request(`/reports/${name}?${query}`));
  }

  /**
   * Create one record. QuickBooks treats `requestId` as an idempotency key: sending
   * the same one again returns the first result instead of creating a second record.
   */
  async create(type: 'Purchase' | 'Deposit', payload: object, requestId: string): Promise<QbRecord | undefined> {
    const data = await this.request(`/${type.toLowerCase()}?requestid=${requestId}&${MINOR_VERSION}`, payload);
    return data[type];
  }

  private async query(type: Readable, rest: string): Promise<QbRecord[]> {
    const data = await this.request(`/query?query=${encodeURIComponent(`SELECT * FROM ${type}${rest}`)}&${MINOR_VERSION}`);
    const rows = data.QueryResponse?.[type] ?? [];
    if (!Array.isArray(rows)) throw new QuickBooksError('quickbooks_error', 'QuickBooks sent an unexpected answer');
    return rows;
  }

  /** GET, or POST when there is a body. */
  private async request(path: string, body?: object): Promise<Record<string, any>> {
    const base = apiBase(this.config);
    const token = await getAccessToken(this.config, this.vault, this.fetcher);
    let response: Response;
    try {
      response = await this.fetcher(base + path, {
        method: body ? 'POST' : 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new QuickBooksError('no_answer', 'QuickBooks did not answer', !body);
    }
    if (!response.ok) throw await refusal(response);
    return limitedJson(response, MAX_BYTES);
  }
}

/** Turn an HTTP error into a short message. 5xx answers are not definite: the write may have been saved. */
async function refusal(response: Response): Promise<QuickBooksError> {
  let detail = '';
  try {
    const fault = (await limitedJson(response)).Fault?.Error?.[0];
    if (response.status === 400 && typeof fault?.Detail === 'string') {
      detail = `: ${fault.Detail.replace(/\s+/g, ' ').slice(0, 200)}`;
    }
  } catch {
    // No readable detail; the status is enough.
  }
  if (response.status === 400) return new QuickBooksError('refused', `QuickBooks refused the request${detail}`, true);
  if (response.status === 404) return new QuickBooksError('not_found', 'QuickBooks has no such record', true);
  if (response.status === 429) return new QuickBooksError('busy', 'QuickBooks is busy. Try again in a minute.', true);
  const definite = response.status === 401 || response.status === 403;
  return new QuickBooksError('quickbooks_error', `QuickBooks answered with HTTP ${response.status}`, definite);
}
