import { money } from "@/database/d1.ts";
import type { Sql } from "@/database/d1.ts";
import { getDb } from "@/database/client.ts";
import type {
  ExpensePayment,
  PaymentExpenseCandidate,
} from "@/domain/banking/types.ts";

interface ExpensePaymentRow {
  id: string;
  organization_id: string;
  expense_id: string;
  expense_supplier_name: string;
  expense_document_number: string | null;
  bank_transaction_id: string;
  amount: string;
  match_type: ExpensePayment["matchType"];
  created_by: string | null;
  created_at: Date;
}

interface ExpenseCandidateRow {
  id: string;
  supplier_name: string;
  supplier_invoice_number: string | null;
  variable_symbol: string | null;
  description: string;
  currency: string;
  total_amount: string;
  paid_amount: string;
  remaining_amount: string;
}

function paymentFromRow(row: ExpensePaymentRow): ExpensePayment {
  return {
    id: row.id,
    organizationId: row.organization_id,
    expenseId: row.expense_id,
    expenseSupplierName: row.expense_supplier_name,
    expenseDocumentNumber: row.expense_document_number,
    bankTransactionId: row.bank_transaction_id,
    amount: row.amount,
    matchType: row.match_type,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function candidateFromRow(row: ExpenseCandidateRow): PaymentExpenseCandidate {
  return {
    id: row.id,
    supplierName: row.supplier_name,
    supplierInvoiceNumber: row.supplier_invoice_number,
    variableSymbol: row.variable_symbol,
    description: row.description,
    currency: row.currency,
    totalAmount: row.total_amount,
    paidAmount: row.paid_amount,
    remainingAmount: row.remaining_amount,
  };
}

export type ManualExpenseMatchResult =
  | { kind: "matched"; payment: ExpensePayment }
  | { kind: "not_found" }
  | { kind: "not_matchable" };

export interface ExpensePaymentRepository {
  autoMatchForUser(input: {
    organizationId: string;
    userId: string;
    bankAccountId: string;
  }): Promise<number>;
  manualMatchForUser(input: {
    organizationId: string;
    userId: string;
    bankTransactionId: string;
    expenseId: string;
  }): Promise<ManualExpenseMatchResult>;
  unmatchForUser(input: {
    organizationId: string;
    userId: string;
    paymentId: string;
  }): Promise<boolean>;
  listForTransactionIdsForUser(
    organizationId: string,
    transactionIds: string[],
    userId: string,
  ): Promise<ExpensePayment[]>;
  listForExpenseForUser(
    organizationId: string,
    expenseId: string,
    userId: string,
  ): Promise<ExpensePayment[]>;
  listOpenExpenseCandidatesForUser(
    organizationId: string,
    userId: string,
  ): Promise<PaymentExpenseCandidate[]>;
}

const PAYMENT_SELECT = `
  expense_payments.id, expense_payments.organization_id,
  expense_payments.expense_id,
  expenses.supplier_name AS expense_supplier_name,
  expenses.supplier_invoice_number AS expense_document_number,
  expense_payments.bank_transaction_id, expense_payments.amount, expense_payments.match_type,
  expense_payments.created_by, expense_payments.created_at
`;

export class D1ExpensePaymentRepository implements ExpensePaymentRepository {
  constructor(private readonly sql: Sql = getDb()) {}

  async autoMatchForUser(input: {
    organizationId: string;
    userId: string;
    bankAccountId: string;
  }): Promise<number> {
    return await this.sql.begin(async (tx) => {
      // Group each side before joining: a repeated payment or document is ambiguous.
      const pairs = await tx<
        { movement_id: string; expense_id: string; amount: string }[]
      >`
        WITH movements AS (
          SELECT MIN(b.id) AS movement_id, MIN(b.bank_account_id) AS bank_account_id,
            -b.amount AS debit, b.currency, LTRIM(b.variable_symbol, '0') AS symbol
          FROM bank_transactions b
          WHERE b.organization_id = ${input.organizationId} AND b.amount < 0
            AND LENGTH(b.variable_symbol) BETWEEN 1 AND 10
            AND b.variable_symbol NOT GLOB '*[^0-9]*'
            AND NOT EXISTS (SELECT 1 FROM expense_payments p WHERE p.bank_transaction_id = b.id)
          GROUP BY debit, b.currency, symbol
          HAVING COUNT(*) = 1
        ), documents AS (
          SELECT MIN(e.id) AS expense_id, e.total_amount, e.currency,
            LTRIM(COALESCE(NULLIF(json_extract(e.invoice_details, '$.variableSymbol'), ''),
              CASE WHEN LENGTH(e.supplier_invoice_number) BETWEEN 1 AND 10
                AND e.supplier_invoice_number NOT GLOB '*[^0-9]*'
                THEN e.supplier_invoice_number END), '0') AS symbol
          FROM expenses e
          WHERE e.organization_id = ${input.organizationId}
            AND NOT EXISTS (SELECT 1 FROM expense_payments p WHERE p.expense_id = e.id)
          GROUP BY e.total_amount, e.currency, symbol
          HAVING COUNT(*) = 1
        )
        SELECT movements.movement_id, documents.expense_id, movements.debit AS amount
        FROM movements JOIN documents USING (currency, symbol)
        WHERE movements.debit = documents.total_amount AND movements.symbol <> ''
          AND movements.bank_account_id = ${input.bankAccountId}
          AND EXISTS (SELECT 1 FROM organization_memberships
            WHERE organization_id = ${input.organizationId} AND user_id = ${input.userId})
      `;
      for (const pair of pairs) {
        tx.queue(tx`
          INSERT INTO expense_payments (id, organization_id, expense_id, bank_transaction_id, amount, match_type)
          VALUES (${crypto.randomUUID()}, ${input.organizationId}, ${pair.expense_id},
            ${pair.movement_id}, ${money(pair.amount)}, 'AUTO')
        `);
      }
      return pairs.length;
    });
  }

  async manualMatchForUser(input: {
    organizationId: string;
    userId: string;
    bankTransactionId: string;
    expenseId: string;
  }): Promise<ManualExpenseMatchResult> {
    return await this.sql.begin<ManualExpenseMatchResult>(
      async (transaction) => {
        const access = await transaction<{ allowed: boolean }[]>`
        SELECT EXISTS (
          SELECT 1 FROM organization_memberships
          WHERE organization_id = ${input.organizationId}
            AND user_id = ${input.userId}
        ) AS allowed
      `;
        if (!access[0].allowed) return { kind: "not_found" };

        const bankTransactions = await transaction<
          Array<{ amount: string; currency: string }>
        >`
        SELECT (-amount) AS amount, currency
        FROM bank_transactions
        WHERE id = ${input.bankTransactionId}
          AND organization_id = ${input.organizationId}
          AND amount < 0

      `;
        const expenses = await transaction<
          Array<{
            total_amount: string;
            currency: string;
            supplier_name: string;
            supplier_invoice_number: string | null;
          }>
        >`
        SELECT total_amount, currency, supplier_name,
          supplier_invoice_number
        FROM expenses
        WHERE id = ${input.expenseId}
          AND organization_id = ${input.organizationId}

      `;
        const bankTransaction = bankTransactions[0];
        const expense = expenses[0];
        if (!bankTransaction || !expense) return { kind: "not_found" };
        if (bankTransaction.currency !== expense.currency) {
          return { kind: "not_matchable" };
        }

        const amounts = await transaction<
          Array<{ transaction_remaining: string; expense_remaining: string }>
        >`
        SELECT
          (${money(bankTransaction.amount)} - COALESCE((
            SELECT SUM(amount) FROM expense_payments
            WHERE bank_transaction_id = ${input.bankTransactionId}
          ), 0)) AS transaction_remaining,
          (${money(expense.total_amount)} - COALESCE((
            SELECT SUM(amount) FROM expense_payments
            WHERE expense_id = ${input.expenseId}
          ), 0)) AS expense_remaining
      `;
        const inserted = transaction.queue(transaction<ExpensePaymentRow[]>`
        INSERT INTO expense_payments (
          id, organization_id, expense_id, bank_transaction_id, amount,
          created_by
        )
        SELECT ${crypto.randomUUID()}, ${input.organizationId},
          ${input.expenseId}, ${input.bankTransactionId},
          MIN(
            ${money(amounts[0].transaction_remaining)},
            ${money(amounts[0].expense_remaining)}
          ), ${input.userId}
        WHERE ${money(amounts[0].transaction_remaining)} > 0
          AND ${money(amounts[0].expense_remaining)} > 0
        ON CONFLICT (expense_id, bank_transaction_id) DO NOTHING
        RETURNING id, organization_id, expense_id,
          ${expense.supplier_name} AS expense_supplier_name,
          ${expense.supplier_invoice_number} AS expense_document_number,
          bank_transaction_id, amount, match_type, created_by, created_at
      `);
        return transaction.after(() =>
          inserted.value[0]
            ? {
              kind: "matched" as const,
              payment: paymentFromRow(inserted.value[0]),
            }
            : { kind: "not_matchable" as const }
        );
      },
    );
  }

  async unmatchForUser(input: {
    organizationId: string;
    userId: string;
    paymentId: string;
  }): Promise<boolean> {
    return await this.sql.begin(async (transaction) => {
      const paymentReferences = await transaction<
        Array<{
          id: string;
          expense_id: string;
          bank_transaction_id: string;
        }>
      >`
        SELECT expense_payments.id, expense_payments.expense_id,
          expense_payments.bank_transaction_id
        FROM expense_payments
        JOIN organization_memberships AS memberships
          ON memberships.organization_id = expense_payments.organization_id
        WHERE expense_payments.id = ${input.paymentId}
          AND expense_payments.organization_id = ${input.organizationId}
          AND memberships.user_id = ${input.userId}
      `;
      const payment = paymentReferences[0];
      if (!payment) return false;
      await transaction`
        SELECT id FROM bank_transactions
        WHERE id = ${payment.bank_transaction_id}
          AND organization_id = ${input.organizationId}

      `;
      await transaction`
        SELECT id FROM expenses
        WHERE id = ${payment.expense_id}
          AND organization_id = ${input.organizationId}

      `;
      const lockedPayments = await transaction<{ id: string }[]>`
        SELECT id FROM expense_payments
        WHERE id = ${payment.id}
          AND organization_id = ${input.organizationId}

      `;
      if (!lockedPayments[0]) return false;
      transaction.queue(transaction`
        DELETE FROM expense_payments
        WHERE id = ${payment.id}
          AND organization_id = ${input.organizationId}
      `);
      return true;
    });
  }

  async listForTransactionIdsForUser(
    organizationId: string,
    transactionIds: string[],
    userId: string,
  ): Promise<ExpensePayment[]> {
    if (transactionIds.length === 0) return [];
    const placeholders = transactionIds.map((_, index) => `$${index + 3}`)
      .join(", ");
    const rows = await this.sql.unsafe<ExpensePaymentRow[]>(
      `
        SELECT ${PAYMENT_SELECT}
        FROM expense_payments
        JOIN expenses
          ON expenses.id = expense_payments.expense_id
          AND expenses.organization_id = expense_payments.organization_id
        JOIN organization_memberships AS memberships
          ON memberships.organization_id = expense_payments.organization_id
        WHERE expense_payments.organization_id = $1
          AND memberships.user_id = $2
          AND expense_payments.bank_transaction_id IN (${placeholders})
        ORDER BY expense_payments.created_at, expense_payments.id
      `,
      [organizationId, userId, ...transactionIds],
    );
    return rows.map(paymentFromRow);
  }

  async listForExpenseForUser(
    organizationId: string,
    expenseId: string,
    userId: string,
  ): Promise<ExpensePayment[]> {
    const rows = await this.sql.unsafe<ExpensePaymentRow[]>(
      `
        SELECT ${PAYMENT_SELECT}
        FROM expense_payments
        JOIN expenses
          ON expenses.id = expense_payments.expense_id
          AND expenses.organization_id = expense_payments.organization_id
        JOIN organization_memberships AS memberships
          ON memberships.organization_id = expense_payments.organization_id
        WHERE expense_payments.organization_id = $1
          AND expense_payments.expense_id = $2
          AND memberships.user_id = $3
        ORDER BY expense_payments.created_at, expense_payments.id
      `,
      [organizationId, expenseId, userId],
    );
    return rows.map(paymentFromRow);
  }

  async listOpenExpenseCandidatesForUser(
    organizationId: string,
    userId: string,
  ): Promise<PaymentExpenseCandidate[]> {
    const rows = await this.sql<ExpenseCandidateRow[]>`
      SELECT expenses.id, expenses.supplier_name,
        expenses.supplier_invoice_number, expenses.description,
        NULLIF(json_extract(expenses.invoice_details, '$.variableSymbol'), '') AS variable_symbol,
        expenses.currency, expenses.total_amount,
        COALESCE(SUM(expense_payments.amount), 0) AS paid_amount,
        (expenses.total_amount - COALESCE(SUM(expense_payments.amount), 0))
          AS remaining_amount
      FROM expenses
      JOIN organization_memberships AS memberships
        ON memberships.organization_id = expenses.organization_id
      LEFT JOIN expense_payments
        ON expense_payments.expense_id = expenses.id
        AND expense_payments.organization_id = expenses.organization_id
      WHERE expenses.organization_id = ${organizationId}
        AND memberships.user_id = ${userId}
      GROUP BY expenses.id
      HAVING expenses.total_amount > COALESCE(SUM(expense_payments.amount), 0)
      ORDER BY expenses.due_date NULLS LAST, expenses.issue_date NULLS LAST,
        expenses.created_at, expenses.id
      LIMIT 500
    `;
    return rows.map(candidateFromRow);
  }
}
