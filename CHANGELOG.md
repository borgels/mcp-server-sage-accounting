# Changelog

## 0.1.0

First version, built from `mcp-server-template` 0.8.1.

- OAuth with Sage's rotating refresh tokens: the access token is renewed once at a time, a 401 renews it once, and
  each new refresh token is handed to the host (`onRefreshToken`) or written back to `SAGE_REFRESH_TOKEN_FILE`.
- `X-Business` on every request; `sage_list_businesses`, `sage_select_business` and `sage_get_business`.
- Aggregates over the financial year from `financial_settings` (a first year up to 18 months):
  `sage_receivables_aging`, `sage_customer_balances`, `sage_supplier_balances`, `sage_get_trial_balance`,
  `sage_list_ledger_entries`, `sage_list_unreconciled`.
- Reads of contacts, quotes, sales and purchase invoices, credit notes, bank accounts, ledger accounts, tax rates,
  products and VAT returns, most in a fixed form.
- Changes (with `SAGE_ENABLE_WRITES`): contacts, quotes, sales invoices and credit notes (draft, release),
  purchase invoices and credit notes, recording a payment against open invoices, journals, products, attachments.
  Every create carries an `idempotency_id`.
- Only drafts are deleted, after the status is read right before; nothing is voided. A fixed list of write paths, and
  any bank-detail field in a write body is refused.
- `sage_check_connection` gives the reason a connection fails (`MultiUserAccessDenied` and others).
- When a change is made for a person (`actAs`), the connection's Sage user must have that person's email.

