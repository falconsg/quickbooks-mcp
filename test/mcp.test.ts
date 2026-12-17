import { describe, expect, it } from 'vitest';
import { demoEnvironment } from '../demo/environment';
import { connectClient } from '../demo/mcp-client';
import type { ToolCallLog } from '../src/log';

const setUp = async () => {
  const demo = await demoEnvironment();
  const log: ToolCallLog[] = [];
  return { demo, log, ...(await connectClient(demo, (entry) => log.push(entry))) };
};
const expense = { date: '2026-12-15', bank_account_id: '35', memo: 'secret memo', lines: [{ account_id: '61', amount: 40 }] };

describe('tools for Claude', () => {
  it('offers reading and proposing, and nothing that posts', async () => {
    const { client } = await setUp();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(
      ['company_info', 'get_proposals', 'get_record', 'list_records', 'propose_deposit', 'propose_expense', 'run_report'].sort(),
    );
    expect(tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name).sort()).toEqual(['propose_deposit', 'propose_expense']);
  });

  it('reads records and reports', async () => {
    const { call } = await setUp();
    expect((await call('company_info')).data).toEqual({ name: 'Example Heating & Air (demo)', environment: 'sandbox' });
    const banks = await call('list_records', { type: 'Account', where: "AccountType = 'Bank'", order_by: 'Name DESC' });
    expect(banks.data.records.map((r: { Name: string }) => r.Name)).toEqual(['Savings', 'Checking']);
    expect((await call('get_record', { type: 'Purchase', id: '140' })).data.TotalAmt).toBe(412.5);
    const report = await call('run_report', { report: 'ProfitAndLoss', start_date: '2026-12-01', end_date: '2026-12-31' });
    expect(report.data.rows).toContainEqual({ section: 'Expenses', kind: 'total', values: ['Total Expenses', '412.50'] });
    // An amount booked directly on an account that has sub-accounts must not disappear.
    expect(report.data.rows).toContainEqual({ section: 'Expenses / Automobile', kind: 'line', values: ['Automobile', '113.96'] });
    expect(report.data.rows).toContainEqual({ section: 'Expenses / Automobile', kind: 'line', values: ['Fuel', '349.41'] });
  });

  it('proposes without touching QuickBooks, and reports the decision later', async () => {
    const { demo, call } = await setUp();
    const { data } = await call('propose_expense', expense);
    expect(data.message).toMatch(/Nothing is in QuickBooks yet/);
    expect(data.approve_at).toMatch(/\/approvals$/);
    expect(demo.books.creates).toHaveLength(0);
    await demo.services.proposals.approve(data.proposal.id, 'owner@example.com');
    expect((await call('get_proposals')).data.proposals[0]).toMatchObject({ status: 'posted', quickbooks_record: '200' });
  });

  it('gives clear errors', async () => {
    const { call } = await setUp();
    expect((await call('propose_expense', { ...expense, bank_account_id: '61' })).error).toMatch(/not Bank/);
    expect((await call('list_records', { type: 'Account', where: 'a OR b' })).error).toMatch(/supports/);
    expect((await call('get_record', { type: 'Vendor', id: '999' })).error).toMatch(/no such record/);
  });

  it('logs who used which tool, never what they typed', async () => {
    const { log, call } = await setUp();
    await call('propose_expense', expense);
    expect(log).toMatchObject([{ user: 'owner@example.com', tool: 'propose_expense', outcome: 'ok' }]);
    expect(JSON.stringify(log)).not.toContain('secret memo');
  });
});
