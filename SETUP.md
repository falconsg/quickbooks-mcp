# Setup

Start with a QuickBooks **sandbox** company. Move to your real books only after you have approved, rejected and posted a few test transactions.

You need a Cloudflare account, a Google Cloud project, and an Intuit developer account. The Workers Paid plan is recommended: the Free plan allows only 10 ms of CPU time per request.

## 1. Cloudflare

```bash
npm install
npx wrangler login
npx wrangler kv namespace create OAUTH_KV
```

Paste the ID it prints into `wrangler.jsonc`. Then deploy once, to learn your server's address:

```bash
npx wrangler deploy
```

Below, `https://YOUR-SERVER` stands for that address.

## 2. Google sign-in

In [Google Cloud](https://console.cloud.google.com), set up the OAuth consent screen and create an OAuth client of type **Web application** with these redirect addresses:

- `https://YOUR-SERVER/callback` (connecting Claude)
- `https://YOUR-SERVER/login/callback` (the approval page)

## 3. QuickBooks

1. In the [Intuit developer portal](https://developer.intuit.com), create an app with the **Accounting** permission.
2. Add the redirect address `https://YOUR-SERVER/quickbooks/callback`.
3. Open your sandbox company and note its company ID.
4. Use the app's **Development** keys. Production keys work only with real companies.

## 4. Settings

In `wrangler.jsonc`:

| Setting | Value |
| --- | --- |
| `ALLOWED_EMAILS` | Google accounts that may connect Claude |
| `APPROVER_EMAILS` | Google accounts that may approve |
| `QB_ENVIRONMENT` | `sandbox` |
| `QB_REALM_ID` | The company ID |
| `MAX_AMOUNT` | Largest total per proposal, in dollars |
| `POSTING_ENABLED` | `true` when you are ready to post |

Set the secrets one at a time; each command asks for the value:

```bash
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put QB_CLIENT_ID
npx wrangler secret put QB_CLIENT_SECRET
npx wrangler secret put TOKEN_ENCRYPTION_KEY
```

Make the encryption key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

Then run `npx wrangler deploy` again.

## 5. Connect

1. Open `https://YOUR-SERVER/approvals`, sign in, and choose **Connect QuickBooks**.
2. In Claude, add a custom connector with the address `https://YOUR-SERVER/mcp`.
3. Ask Claude: "Propose a $12.34 test expense from Checking, dated today."
4. Approve it, then look it up in QuickBooks. Its memo contains the proposal number.

## Done when

- [ ] A test expense and a test deposit show up in the sandbox exactly as approved.
- [ ] A rejected proposal doesn't show up.
- [ ] Proposing the same transaction again shows the duplicate warning.
- [ ] An account that isn't on the lists is refused, both in Claude and on the approval page.
