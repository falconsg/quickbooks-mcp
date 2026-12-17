/** `npm run demo`: what Claude can do, what it can't, and what happens when things go wrong. */
import { DEMO_PERSON, demoEnvironment } from './environment';
import { DEMO_COMPANY } from './fake-quickbooks';
import { connectClient } from './mcp-client';

const heading = (text: string) => console.log(`\n${text}\n${'-'.repeat(text.length)}`);
const money = (value: number) => `$${value.toFixed(2)}`;
const say = (text: string) => console.log(`  ${text}`);

export async function run(): Promise<void> {
  const demo = await demoEnvironment();
  const { client, call } = await connectClient(demo);
  const { proposals } = demo.services;
  const saved = () => demo.books.records.Purchase.length;
  const fuel = {
    date: '2026-12-15',
    bank_account_id: '35',
    vendor_id: '12',
    memo: 'Van 2, week 50',
    lines: [{ account_id: '61', amount: 86.4, description: 'Fuel' }],
  };

  console.log(`QuickBooks company: ${DEMO_COMPANY}. Everything here is made up and runs on this computer.`);

  heading('1. What Claude can use');
  for (const tool of (await client.listTools()).tools) say(tool.name);
  say('There is no tool to approve, post, edit or delete.');

  heading('2. Claude proposes a fuel expense');
  const before = saved();
  const first = await call('propose_expense', fuel);
  const id = first.data.proposal.id as string;
  say(`${id}: ${money(first.data.proposal.total)} to ${first.data.proposal.vendor} from ${first.data.proposal.bankAccount}`);
  say(`${first.data.message}`);
  say(`New transactions in QuickBooks: ${saved() - before}`);

  heading('3. Claude repeats itself');
  const repeat = await call('propose_expense', fuel);
  say(`${repeat.data.message} (${repeat.data.proposal.id})`);

  heading('4. A person approves, and clicks twice');
  const clicks = await Promise.all([proposals.approve(id, DEMO_PERSON), proposals.approve(id, DEMO_PERSON)]);
  for (const click of clicks) say(click.outcome === 'posted' ? `Posted as record ${click.recordId}` : `Second click: ${click.message}`);
  say(`New transactions in QuickBooks: ${saved() - before}`);

  heading('5. A purchase that is already in the books');
  const twice = await call('propose_expense', {
    date: '2026-12-10',
    bank_account_id: '35',
    vendor_id: '11',
    lines: [{ account_id: '60', amount: 412.5 }],
  });
  for (const d of twice.data.proposal.possible_duplicates) say(`Warning shown to the person: looks like record ${d.recordId}, ${d.date}, ${money(d.amount)}, ${d.who}, "${d.memo}"`);
  await proposals.reject(twice.data.proposal.id, DEMO_PERSON);
  say('The person rejects it.');

  heading('6. The connection drops while posting');
  const tools = await call('propose_expense', { date: '2026-12-16', bank_account_id: '35', lines: [{ account_id: '62', amount: 129.99, description: 'Torque wrench' }] });
  const other = await call('propose_expense', { date: '2026-12-16', bank_account_id: '35', lines: [{ account_id: '61', amount: 40 }] });
  demo.books.nextCreate = 'saved_but_no_answer';
  const lost = await proposals.approve(tools.data.proposal.id, DEMO_PERSON);
  if (lost.outcome !== 'posted') say(lost.message);
  const blocked = await proposals.approve(other.data.proposal.id, DEMO_PERSON);
  if (blocked.outcome !== 'posted') say(`Next approval: ${blocked.message}`);
  await proposals.resolveUncertain(tools.data.proposal.id, true, DEMO_PERSON);
  say('The person finds it in QuickBooks and confirms it.');
  const resumed = await proposals.approve(other.data.proposal.id, DEMO_PERSON);
  say(`Posting works again: ${resumed.outcome}`);

  heading('7. Result');
  say(`Claude made 5 proposals. The person approved 3 and rejected 1 (one was a repeat).`);
  say(`New transactions in QuickBooks: ${saved() - before}`);
  console.log('\nTo click through the approval page yourself: npm run demo:web');
  await client.close();
}
