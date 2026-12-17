/** The page where a person approves or rejects what Claude proposed. */
import type { DuplicateCheck, Proposal } from '../proposals/service';
import type { AuditRow, ConnectionStatus, ProposalStatus } from '../vault/store';
import { escapeHtml, page } from './html';

export interface ApprovalsView {
  email: string;
  csrf: string;
  environment: string;
  connection: ConnectionStatus;
  postingEnabled: boolean;
  proposals: Proposal[];
  audit: AuditRow[];
  message?: string;
}

const money = (value: number) => value.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const time = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const e = (value: string | null | undefined) => escapeHtml(value ?? '');

const STATUS: Record<ProposalStatus, string> = {
  pending: 'Waiting',
  posting: 'Posting',
  posted: 'Posted',
  rejected: 'Rejected',
  failed: 'Refused by QuickBooks',
  uncertain: 'Needs checking',
};

function buttons(view: ApprovalsView, action: string, options: { value?: string; label: string; primary?: boolean }[], id?: string): string {
  return `<form method="post" action="${action}" class="actions"><input type="hidden" name="csrf" value="${e(view.csrf)}">
${id ? `<input type="hidden" name="id" value="${e(id)}">` : ''}${options
    .map((o) => `<button${o.primary ? ' class="primary"' : ''}${o.value ? ` name="decision" value="${o.value}"` : ''}>${e(o.label)}</button>`)
    .join('')}</form>`;
}

function duplicateNote({ found, complete }: DuplicateCheck): string {
  const incomplete = complete ? '' : '<p>There are too many transactions around this date to check them all.</p>';
  if (!found.length) return incomplete ? `<div class="note">${incomplete}</div>` : '';
  const items = found
    .map((d) => `<li>Record ${e(d.recordId)}, ${e(d.date)}, ${money(d.amount)}${d.who ? `, ${e(d.who)}` : ''}${d.memo ? `: ${e(d.memo)}` : ''}</li>`)
    .join('');
  return `<div class="note"><strong>This may already be in QuickBooks.</strong>
<p>Same bank account and amount, close to this date:</p><ul>${items}</ul>${incomplete}</div>`;
}

function card(view: ApprovalsView, proposal: Proposal): string {
  const { summary: s, id, status } = proposal;
  const hasCustomers = s.lines.some((l) => l.customer);
  const lines = s.lines
    .map(
      (l) =>
        `<tr><td>${e(l.account)}</td>${hasCustomers ? `<td>${e(l.customer)}</td>` : ''}<td>${e(l.description)}</td><td class="num">${money(l.amount)}</td></tr>`,
    )
    .join('');
  const unclear = status === 'uncertain' || status === 'posting';
  const actions = unclear
    ? `<div class="note"><strong>${status === 'posting' ? 'This is being posted.' : 'This may or may not be in QuickBooks.'}</strong>
<p>${e(proposal.note)}</p><p>Nothing else can be posted until this is settled. Look in QuickBooks for a transaction with <strong>${e(id)}</strong> in its memo${proposal.recordId ? ` (record ${e(proposal.recordId)})` : ''}.</p></div>
${buttons(view, '/approvals/resolve', [{ value: 'found', label: 'It is there and correct' }, { value: 'missing', label: 'It is not there' }], id)}`
    : buttons(
        view,
        '/approvals/decide',
        [
          { value: 'approve', label: proposal.duplicates.found.length ? 'Not a duplicate, approve and post' : 'Approve and post', primary: true },
          { value: 'reject', label: 'Reject' },
        ],
        id,
      );
  return `<section class="card" id="${e(id)}">
<div class="top"><h3>${s.kind === 'expense' ? 'Expense' : 'Deposit'}${s.vendor ? `: ${e(s.vendor)}` : ''}</h3><span class="amount">${money(s.total)}</span></div>
<dl><dt>Date</dt><dd>${e(s.date)}</dd><dt>${s.kind === 'expense' ? 'Paid from' : 'Paid into'}</dt><dd>${e(s.bankAccount)}</dd>
${s.memo ? `<dt>Memo</dt><dd>${e(s.memo)}</dd>` : ''}<dt>Proposed</dt><dd>through Claude by ${e(proposal.createdBy)}, ${time(proposal.created)}</dd></dl>
<div class="scroll"><table><tr><th>Category</th>${hasCustomers ? '<th>Customer</th>' : ''}<th>Description</th><th class="num">Amount</th></tr>${lines}</table></div>
${unclear ? '' : duplicateNote(proposal.duplicates)}${actions}
<p class="soft small">${e(id)}</p></section>`;
}

function connectionCard(view: ApprovalsView): string {
  if (view.connection === 'connected') {
    return `<p class="soft small">QuickBooks is connected.</p>${buttons(view, '/quickbooks/disconnect', [{ label: 'Disconnect QuickBooks' }])}`;
  }
  const text = view.connection === 'needs_reconnect' ? 'The QuickBooks connection has ended and needs to be renewed.' : 'QuickBooks is not connected yet.';
  return `<div class="note"><p>${text}</p></div>${buttons(view, '/quickbooks/connect', [{ label: 'Connect QuickBooks', primary: true }])}`;
}

export function approvalsPage(view: ApprovalsView): string {
  const isOpen = (p: Proposal) => ['pending', 'posting', 'uncertain'].includes(p.status);
  const open = view.proposals.filter(isOpen);
  const done = view.proposals.filter((p) => !isOpen(p));
  const history = done
    .map(
      (p) => `<tr><td class="keep">${e(p.summary.date)}</td><td>${p.summary.kind === 'expense' ? 'Expense' : 'Deposit'}${p.summary.vendor ? `, ${e(p.summary.vendor)}` : ''}</td>
<td class="status ${p.status}">${STATUS[p.status]}${p.recordId ? ` (record ${e(p.recordId)})` : ''}</td><td>${e(p.decidedBy)}</td><td class="num">${money(p.summary.total)}</td></tr>`,
    )
    .join('');
  const audit = view.audit
    .map((a) => `<tr><td class="status">${time(a.at)}</td><td>${e(a.who)}</td><td>${e(a.action)}</td><td>${e(a.detail)}</td></tr>`)
    .join('');
  return page(
    'Approvals',
    `<div class="top"><div><h1>Approvals</h1><p class="soft">${view.environment === 'production' ? 'Live QuickBooks company' : 'QuickBooks sandbox'}, signed in as ${e(view.email)}</p></div>
${buttons(view, '/logout', [{ label: 'Sign out' }])}</div>
${view.message ? `<div class="done" role="status"><p>${e(view.message)}</p></div>` : ''}
${view.postingEnabled ? '' : '<div class="note"><p>Posting is switched off on this server, so nothing can be approved right now.</p></div>'}
<h2>Waiting for you</h2>
${open.length ? open.map((p) => card(view, p)).join('') : '<div class="card"><p>Nothing to approve. Proposals from Claude appear here.</p></div>'}
${history ? `<h2>Decided</h2><div class="card scroll"><table><tr><th>Date</th><th>What</th><th>Result</th><th>By</th><th class="num">Amount</th></tr>${history}</table></div>` : ''}
<h2>QuickBooks</h2><div class="card">${connectionCard(view)}</div>
${audit ? `<details><summary>Activity</summary><div class="card scroll small"><table><tr><th>Time</th><th>Who</th><th>Action</th><th>Detail</th></tr>${audit}</table></div></details>` : ''}`,
    false,
  );
}
