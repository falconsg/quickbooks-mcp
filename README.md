# QuickBooks MCP server, with approval before posting

A remote QuickBooks [MCP](https://modelcontextprotocol.io) server that lets Claude read a QuickBooks Online company and **propose** expenses and deposits. Nothing reaches the books until a person approves it on a web page.

Built by Falcon Software Group ([falconsg.com](https://falconsg.com)), as a public demo. All names and amounts in this repository are made up.

## When this makes sense

Intuit has an [official QuickBooks plugin for Claude](https://free.app.intuit.com/quickbooks-labs) with far more tools. If the person chatting is also the person who approves, start there.

This project shows a stricter setup, for when the controls matter more than the number of tools:

- **The person asking doesn't have to be the person who approves.** Staff can propose; only people on the approver list can post.
- **Claude has no way to post, change or delete.** It isn't a setting someone can switch off in a chat.
- **Limits are enforced on the server:** one company, a maximum amount, two kinds of transactions.

The same pattern works for systems that have no official connector.

## Try it in one minute

No QuickBooks account, keys or cloud account needed. It runs the real server code against a made-up heating company on your computer. Needs Node 22.13 or newer.

```bash
npm install
npm run demo        # a walkthrough in the terminal
npm run demo:web    # the approval page, at http://localhost:8788/approvals
```

![The approval page, with a warning about a possible duplicate](docs/approvals.png)

## What Claude can do

| Tool | What it does |
| --- | --- |
| `company_info`, `list_records`, `get_record`, `run_report` | Read accounts, customers, vendors, transactions and reports |
| `propose_expense`, `propose_deposit` | Put a transaction in front of a person |
| `get_proposals` | See what was approved, rejected or posted |

There is **no tool to approve, post, edit or delete**. A model can misread a request, or be steered by text hidden in an invoice memo. Here, the worst it can do is make a proposal that someone rejects.

## What happens to a proposal

```mermaid
flowchart LR
  A[Claude proposes] --> B[Person reviews]
  B -->|reject| C[Nothing posted]
  B -->|approve| D[Check again, then post]
  D --> E[Read back and compare]
  E -->|matches| F[Posted]
  E -->|unclear| G[All posting stops until a person checks]
```

## How it avoids double entries

- **Repeated requests.** If Claude sends the same proposal twice, the open one is returned.
- **Double clicks.** Only one approval can claim a proposal. The claim is a single database step.
- **Already in the books.** Before and after a person reviews, the server looks for the same amount in the same bank account within five days, and shows what it finds.
- **Lost connections.** If QuickBooks doesn't answer, the transaction may or may not be saved. The server doesn't guess: it stops posting until a person looks. Each proposal always uses the same QuickBooks request ID, so sending it again returns the first result.
- **Read back.** A transaction counts as posted only when the saved record matches what was approved, line by line.

## Security

- People sign in with Google. One list says who may connect Claude, another who may approve. Both are checked on every request.
- Claude connects through OAuth 2.1 with PKCE.
- QuickBooks tokens are encrypted (AES-256-GCM) before they are stored, and never reach Claude.
- The server works with one QuickBooks company, set in its configuration.
- Filters from Claude are parsed and rebuilt, never pasted into a QuickBooks query.
- A limit per proposal (`MAX_AMOUNT`), and a switch that turns posting off (`POSTING_ENABLED`, off by default).
- The approval page runs no scripts, can't be framed, and checks every form.
- Who proposed, approved and rejected what is recorded.

**One thing to know:** if you give an AI assistant control of a browser where an approver is signed in, it could click the button itself. Approve from a browser your assistant doesn't control.

## Limits

- Tested with a QuickBooks Online sandbox company (US), not with a live company.
- US dollar companies only.
- Expenses and deposits only; no invoices, bills or edits to existing records.
- The duplicate check compares amount, account and date. It can miss an entry split into several transactions.
- No class or location tracking yet.

## How it's built

TypeScript on Cloudflare Workers. A Durable Object with SQLite holds the encrypted tokens, proposals and activity log.

| Path | Purpose |
| --- | --- |
| `src/mcp/server.ts` | The tools Claude sees |
| `src/proposals/service.ts` | Propose, approve, post, read back |
| `src/proposals/transaction.ts` | What can be proposed, and how a saved record is compared |
| `src/vault/store.ts` | Storage, with the steps that must happen at once |
| `src/quickbooks/` | Sign-in, token refresh, reads and creates |
| `src/web/` | Sign-in and the approval page |
| `demo/` | The made-up company, the walkthrough and the local page |

```bash
npm run check   # types, unit tests, and one full run in Cloudflare's runtime
```

## Use it with a real QuickBooks company

[SETUP.md](SETUP.md) has the steps. Start with a free QuickBooks sandbox.
