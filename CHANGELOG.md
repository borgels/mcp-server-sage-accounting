# Changelog

## 0.1.0

First version, built from `mcp-server-template` 0.8.1.

- OAuth with Sage's rotating refresh tokens: the access token is renewed once at a time, a 401 renews it once, and
  nothing is sent until the host has kept the new refresh token (`onRefreshToken`, or `SAGE_REFRESH_TOKEN_FILE`); when
  it cannot, the call fails. A host can keep and pass back the access token (`onAccessToken`, `accessToken`).
- `X-Business` on every request; `sage_list_businesses`, `sage_select_business` and `sage_get_business`.
- Aggregates over the financial year from `financial_settings` (a first year up to 18 months):
  `sage_receivables_aging`, `sage_customer_balances`, `sage_supplier_balances`, `sage_get_trial_balance`,
  `sage_list_ledger_entries`, `sage_list_unreconciled`.
- Reads of contacts, quotes, sales and purchase invoices, credit notes, bank accounts, ledger accounts, tax rates,
  products and VAT returns, most in a fixed form.
- Changes (with `SAGE_ENABLE_WRITES`): customers and suppliers as separate tools, quotes (accept, decline, turn into
  a draft invoice), sales invoices and credit notes (draft, release), purchase invoices (posted or draft, never twice
  with the same supplier reference) and credit notes, recording a payment against open invoices, journals, products,
  attachments, and choosing the business.
- Every create carries an `idempotency_id`, sent again after a timeout or a 5xx. A change with no answer says it may
  have been carried out and gives a `retryKey`; repeating the call with it sends the same id.
- VAT on lines from the ledger account's own rate in Sage, and none guessed when the VAT scheme cannot be read.
- Users without access to Settings in Sage are connected; balances leave out the currency.
- Only drafts are deleted, after the status is read right before; nothing is voided. A fixed list of write paths, and
  any bank-detail field in a write body is refused.
- `sage_check_connection` gives the reason a connection fails (`MultiUserAccessDenied` and others).
- When a change is made for a person (`actAs`), the connection's Sage user must have that person's email.

