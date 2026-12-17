/**
 * A small in-memory QuickBooks company for the demo and the tests. Everything in
 * it is made up. It answers the same URLs as the real API, including `requestid`
 * idempotency, and can be told to misbehave.
 */
import type { Fetcher } from '../src/http';

export const DEMO_COMPANY = 'Example Heating & Air (demo)';
export const DEMO_REALM = '1000000000000001';

type Row = Record<string, any>;

const account = (Id: string, Name: string, AccountType: string, Active = true): Row => ({ Id, Name, FullyQualifiedName: Name, AccountType, Active });

const seed = (): Record<string, Row[]> => ({
  Account: [
    account('35', 'Checking', 'Bank'),
    account('36', 'Savings', 'Bank'),
    account('60', 'Parts and Materials', 'Cost of Goods Sold'),
    account('61', 'Vehicle Fuel', 'Expense'),
    account('62', 'Tools', 'Expense'),
    account('63', 'Old Phone Plan', 'Expense', false),
    account('80', 'Service Income', 'Income'),
    account('81', 'Maintenance Plans', 'Income'),
  ],
  Vendor: [
    { Id: '11', DisplayName: 'Sample Supply House', Active: true },
    { Id: '12', DisplayName: 'Corner Fuel Example', Active: true },
  ],
  Customer: [
    { Id: '21', DisplayName: 'Jordan Example', Active: true },
    { Id: '22', DisplayName: 'Lakeside Example Bakery', Active: true },
  ],
  Item: [{ Id: '1', Name: 'Service call', Type: 'Service', Active: true }],
  Purchase: [
    {
      Id: '140',
      SyncToken: '0',
      TxnDate: '2026-12-08',
      PaymentType: 'Cash',
      TotalAmt: 412.5,
      AccountRef: { value: '35', name: 'Checking' },
      EntityRef: { value: '11', name: 'Sample Supply House', type: 'Vendor' },
      PrivateNote: 'Compressor parts',
      CurrencyRef: { value: 'USD' },
      Line: [{ Amount: 412.5, DetailType: 'AccountBasedExpenseLineDetail', AccountBasedExpenseLineDetail: { AccountRef: { value: '60' } } }],
    },
  ],
  Deposit: [],
  Invoice: [{ Id: '150', TxnDate: '2026-12-01', TotalAmt: 890, Balance: 890, CustomerRef: { value: '22', name: 'Lakeside Example Bakery' } }],
  Bill: [],
  Payment: [],
  SalesReceipt: [],
});

/** Enough of QuickBooks' query language for this server's own queries. */
function matches(row: Row, where: string): boolean {
  return where.split(/ AND (?![^(]*\))/).every((condition) => {
    const match = /^([\w.]+) (<=|>=|=|<|>|LIKE|IN) (.+)$/.exec(condition.trim());
    if (!match) throw new Error(`The fake QuickBooks does not understand: ${condition}`);
    const [, field, operator, raw] = match;
    const read = (text: string) => (text.startsWith("'") ? text.slice(1, -1).replaceAll("\\'", "'") : text);
    const value = field.split('.').reduce<any>((v, key) => v?.[key], row);
    if (operator === 'IN') return raw.slice(1, -1).split(', ').map(read).includes(String(value));
    if (operator === 'LIKE') {
      const pattern = read(raw).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('%', '.*');
      return new RegExp(`^${pattern}$`, 'i').test(String(value));
    }
    const wanted = read(raw);
    const order = typeof value === 'number' ? value - Number(wanted) : String(value) < wanted ? -1 : String(value) > wanted ? 1 : 0;
    return { '=': order === 0, '<': order < 0, '>': order > 0, '<=': order <= 0, '>=': order >= 0 }[operator]!;
  });
}

const fault = (status: number, Detail: string) => Response.json({ Fault: { Error: [{ code: '1', Detail }] } }, { status });

export type Misbehavior =
  /** Saves the record, then the connection drops before the answer arrives. */
  | 'saved_but_no_answer'
  /** The connection drops and nothing was saved. */
  | 'not_saved_no_answer'
  /** Saves something other than what was sent. */
  | 'saves_wrong_amount'
  | 'refuses'
  | 'too_busy';

export class FakeQuickBooks {
  readonly records = seed();
  /** Every create request that reached QuickBooks. */
  readonly creates: { type: string; requestId: string; body: Row }[] = [];
  tokenRefreshes = 0;
  /** How to treat the next create request. */
  nextCreate: Misbehavior | null = null;
  private nextId = 200;
  private readonly answered = new Map<string, Row>();

  constructor(private readonly realm = DEMO_REALM) {}

  readonly fetch: Fetcher = async (input, init = {}) => {
    const url = new URL(input);
    if (url.href === 'https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer') {
      this.tokenRefreshes += 1;
      return Response.json({
        access_token: `demo-access-${this.tokenRefreshes}`,
        refresh_token: `demo-refresh-${this.tokenRefreshes}`,
        expires_in: 3600,
        x_refresh_token_expires_in: 8_640_000,
        token_type: 'bearer',
      });
    }
    if (url.href === 'https://developer.api.intuit.com/v2/oauth2/tokens/revoke') return new Response(null, { status: 200 });

    const prefix = `/v3/company/${this.realm}/`;
    if (url.origin !== 'https://sandbox-quickbooks.api.intuit.com' || !url.pathname.startsWith(prefix)) {
      throw new Error(`Unexpected request in the demo: ${url.origin}${url.pathname}`);
    }
    if (!new Headers(init.headers).get('Authorization')?.startsWith('Bearer demo-access-')) return fault(401, 'Not signed in');
    const [resource, id] = url.pathname.slice(prefix.length).split('/');

    if (init.method === 'POST') return this.create(resource, url.searchParams.get('requestid') ?? '', JSON.parse(String(init.body)));
    if (resource === 'companyinfo') return Response.json({ CompanyInfo: { Id: '1', CompanyName: DEMO_COMPANY } });
    if (resource === 'query') return this.query(url.searchParams.get('query') ?? '');
    if (resource === 'reports') return this.report(id);
    const type = this.typeOf(resource);
    const found = type && this.records[type].find((r) => r.Id === id);
    return found ? Response.json({ [type]: found }) : fault(404, 'Object Not Found');
  };

  private typeOf(resource: string): string | undefined {
    return Object.keys(this.records).find((type) => type.toLowerCase() === resource);
  }

  private query(query: string): Response {
    const match =
      /^SELECT \* FROM (\w+)(?: WHERE (.+?))?(?: ORDERBY ([\w.]+)(?: (ASC|DESC))?)?(?: STARTPOSITION (\d+))? MAXRESULTS (\d+)$/.exec(query);
    if (!match) return fault(400, `Cannot parse: ${query}`);
    const [, type, where, orderBy, direction, start = '1', max] = match;
    let rows = this.records[type].filter((row) => {
      if (where && !matches(row, where)) return false;
      return row.Active !== false || !!where?.includes('Active'); // like the real API, inactive records are hidden by default
    });
    if (orderBy) {
      const sign = direction === 'DESC' ? -1 : 1;
      rows = [...rows].sort((a, b) => sign * (a[orderBy] < b[orderBy] ? -1 : a[orderBy] > b[orderBy] ? 1 : 0));
    }
    const page = rows.slice(Number(start) - 1, Number(start) - 1 + Number(max));
    return Response.json({ QueryResponse: page.length ? { [type]: page } : {} });
  }

  private create(resource: string, requestId: string, body: Row): Response {
    const type = resource === 'purchase' ? 'Purchase' : 'Deposit';
    const behavior = this.nextCreate;
    this.nextCreate = null;
    this.creates.push({ type, requestId, body });
    if (behavior === 'refuses') return fault(400, 'The date is in a closed accounting period');
    if (behavior === 'too_busy') return fault(429, 'Throttled');
    if (behavior === 'not_saved_no_answer') throw new Error('connection lost');

    const before = this.answered.get(requestId);
    if (before) return Response.json({ [type]: before });
    const saved: Row = {
      ...structuredClone(body),
      Id: String(this.nextId++),
      SyncToken: '0',
      TotalAmt: body.Line.reduce((sum: number, l: Row) => sum + Math.round(l.Amount * 100), 0) / 100,
    };
    if (saved.EntityRef) saved.EntityRef.name = this.records.Vendor.find((v) => v.Id === saved.EntityRef.value)?.DisplayName;
    if (behavior === 'saves_wrong_amount') saved.Line[0].Amount += 1;
    this.records[type].push(saved);
    this.answered.set(requestId, saved);
    if (behavior === 'saved_but_no_answer') throw new Error('connection lost');
    return Response.json({ [type]: saved });
  }

  private report(name: string): Response {
    if (name !== 'ProfitAndLoss') return Response.json({ Columns: { Column: [] }, Rows: {} });
    const sum = (type: string) => this.records[type].reduce((total, r) => total + r.TotalAmt, 0);
    const cells = (...values: (string | number)[]) => values.map((value) => ({ value: typeof value === 'number' ? value.toFixed(2) : value }));
    return Response.json({
      Columns: { Column: [{ ColTitle: '', ColType: 'Account' }, { ColTitle: 'Total', ColType: 'Money' }] },
      Rows: {
        Row: [
          { Header: { ColData: cells('Income') }, Rows: { Row: [{ ColData: cells('All income', sum('Deposit')) }] }, Summary: { ColData: cells('Total Income', sum('Deposit')) } },
          { Header: { ColData: cells('Expenses') }, Rows: { Row: [{ Header: { ColData: cells('Automobile', 113.96) }, Rows: { Row: [{ ColData: cells('Fuel', 349.41) }] }, Summary: { ColData: cells('Total Automobile', 463.37) } }, { ColData: cells('All expenses', sum('Purchase')) }] }, Summary: { ColData: cells('Total Expenses', sum('Purchase')) } },
          { Summary: { ColData: cells('Net Income', sum('Deposit') - sum('Purchase')) } },
        ],
      },
    });
  }
}
