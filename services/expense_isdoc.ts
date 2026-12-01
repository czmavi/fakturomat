import { SaxesParser } from "saxes";
import { ISDOC_NAMESPACE } from "@/services/invoice_isdoc.ts";
import {
  formatMoneyFromMinorUnits,
  parseMoneyToMinorUnits,
} from "@/domain/invoices/money.ts";
import {
  ExpensePdfError,
  parseImportedRounding,
} from "@/services/expense_import_validation.ts";

interface Element {
  name: string;
  children: Element[];
  text: string;
  unit: string;
}

function readRoot(xml: string): Element {
  const parser = new SaxesParser({ xmlns: true });
  const stack: Element[] = [];
  let root: Element | undefined;
  let namespace: string;
  let count = 0;
  parser.on("doctype", () => {
    throw new Error("DOCTYPE");
  });
  parser.on("opentag", (tag) => {
    if (++count > 50_000 || stack.length >= 64) throw new Error("XML limit");
    if (!root) {
      namespace = tag.uri;
      if (
        tag.local !== "Invoice" ||
        ![ISDOC_NAMESPACE, "http://isdoc.cz/namespace/invoice"].includes(
          namespace,
        )
      ) {
        throw new Error("Unknown ISDOC root");
      }
    }
    const node: Element = {
      name: tag.uri === namespace ? tag.local : "",
      children: [],
      text: "",
      unit: tag.attributes.unitCode?.value ?? "",
    };
    stack.at(-1)?.children.push(node);
    stack.push(node);
    root ??= node;
  });
  const append = (value: string) => {
    const node = stack.at(-1);
    if (node) node.text += value;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", () => {
    stack.pop();
  });
  parser.write(xml).close();
  if (!root) throw new Error("Missing root");
  return root;
}

function children(node: Element | undefined, name: string) {
  return node?.children.filter((child) => child.name === name) ?? [];
}

function child(
  node: Element | undefined,
  ...path: string[]
): Element | undefined {
  for (const name of path) {
    const matches = children(node, name);
    if (matches.length > 1) throw new Error("Ambiguous ISDOC field");
    node = matches[0];
  }
  return node;
}

function value(node: Element | undefined, ...path: string[]) {
  return child(node, ...path)?.text.trim() ?? "";
}

function party(root: Element, role: string) {
  const node = child(root, role, "Party");
  const address = child(node, "PostalAddress");
  const schemes = children(node, "PartyTaxScheme");
  const tax = schemes.find((s) => value(s, "TaxScheme") === "VAT") ??
    schemes.find((s) => value(s, "TaxScheme") === "TIN");
  return {
    name: value(node, "PartyName", "Name"),
    ico: value(node, "PartyIdentification", "ID"),
    dic: value(tax, "CompanyID"),
    street: [value(address, "StreetName"), value(address, "BuildingNumber")]
      .filter(Boolean).join(" "),
    city: value(address, "CityName"),
    postalCode: value(address, "PostalZone"),
    country: value(address, "Country", "IdentificationCode"),
    email: value(node, "Contact", "ElectronicMail"),
    phone: value(node, "Contact", "Telephone"),
  };
}

// Preserve decimal precision while removing insignificant zeros common in XML exports.
function decimal(node: Element | undefined, name: string) {
  const raw = value(node, name);
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(raw);
  if (!match || (!match[2] && !match[3])) return raw;
  const whole = match[2].replace(/^0+/, "") || "0";
  const fraction = (match[3] ?? "").replace(/0+$/, "");
  return (match[1] === "-" ? "-" : "") + whole +
    (fraction ? "." + fraction : "");
}

// Keep a converted unit price only when it fits the expense's two decimal places exactly.
function ratio(decimal: string) {
  if (decimal.length > 32 || !/^\d+(?:\.\d+)?$/.test(decimal)) return null;
  const [whole, fraction = ""] = decimal.split(".");
  return {
    numerator: BigInt(whole + fraction),
    denominator: 10n ** BigInt(fraction.length),
  };
}

function foreignUnitPrice(
  local: string,
  rate: ReturnType<typeof ratio>,
  reference: ReturnType<typeof ratio>,
) {
  const price = ratio(local);
  if (!price || !rate?.numerator || !reference?.numerator) return "";
  const numerator = price.numerator * reference.numerator * rate.denominator *
    100n;
  const denominator = price.denominator * reference.denominator *
    rate.numerator;
  return numerator % denominator === 0n
    ? formatMoneyFromMinorUnits(numerator / denominator)
    : "";
}

export function readIsdocExpense(xml: string) {
  const root = readRoot(xml);
  if (!["1", "4", "5", "7"].includes(value(root, "DocumentType"))) {
    throw new ExpensePdfError(
      "Tento typ dokladu ISDOC nelze načíst jako nákladovou fakturu.",
    );
  }
  const supplier = party(root, "AccountingSupplierParty");
  const recipient = party(root, "AccountingCustomerParty");
  const foreign = value(root, "ForeignCurrencyCode");
  const suffix = foreign ? "Curr" : "";
  const totals = child(root, "LegalMonetaryTotal");
  const roundingAmount = decimal(totals, "PayableRoundingAmount" + suffix);
  let totalAmount = decimal(totals, "TaxInclusiveAmount" + suffix);
  if (roundingAmount) {
    // PayableAmount can already be reduced by advances. Expenses use the gross invoice total.
    try {
      const total = parseMoneyToMinorUnits(totalAmount) +
        parseImportedRounding(roundingAmount);
      totalAmount = total >= 0n ? formatMoneyFromMinorUnits(total) : "";
    } catch {
      totalAmount = "";
    }
  }
  const taxable = !["false", "0"].includes(value(root, "VATApplicable"));
  const rate = ratio(decimal(root, "CurrRate"));
  const reference = ratio(decimal(root, "RefCurrRate"));
  const items = children(child(root, "InvoiceLines"), "InvoiceLine").map((
    line,
  ) => ({
    description: value(line, "Item", "Description") || value(line, "Note"),
    quantity: decimal(line, "InvoicedQuantity"),
    unit: child(line, "InvoicedQuantity")?.unit ?? "",
    // The ISDOC UnitPrice field is always in the local currency.
    unitPrice: foreign
      ? foreignUnitPrice(decimal(line, "UnitPrice"), rate, reference)
      : decimal(line, "UnitPrice"),
    totalAmount: decimal(line, "LineExtensionAmountTaxInclusive" + suffix),
    vatRate: taxable
      ? decimal(child(line, "ClassifiedTaxCategory"), "Percent")
      : "",
  }));
  const payments = children(child(root, "PaymentMeans"), "Payment");
  const payment = payments.length === 1
    ? child(payments[0], "Details")
    : undefined;
  const account = value(payment, "ID");
  const bank = value(payment, "BankCode");
  const invoiceNumber = value(root, "ID");
  const warnings: string[] = [];
  if (payments.length > 1) {
    warnings.push(
      "ISDOC uvádí více plateb. Platební údaje doplňte podle dokladu.",
    );
  }
  if (foreign && items.some((item) => !item.unitPrice)) {
    warnings.push(
      "Některé jednotkové ceny nelze přesně vyjádřit v měně faktury na dvě desetinná místa. Zkontrolujte je podle dokladu.",
    );
  }
  return {
    warnings,
    data: {
      isInvoice: true,
      supplier,
      recipient,
      supplierName: supplier.name,
      supplierInvoiceNumber: invoiceNumber,
      issueDate: value(root, "IssueDate"),
      taxableSupplyDate: value(root, "TaxPointDate"),
      dueDate: value(payment, "PaymentDueDate"),
      description: items[0]?.description || value(root, "Note") ||
        invoiceNumber,
      currency: foreign || value(root, "LocalCurrencyCode"),
      totalAmount,
      roundingAmount,
      items,
      vatLines: taxable
        ? children(child(root, "TaxTotal"), "TaxSubTotal").map((row) => ({
          vatRate: decimal(child(row, "TaxCategory"), "Percent"),
          baseAmount: decimal(row, "TaxableAmount" + suffix),
          vatAmount: decimal(row, "TaxAmount" + suffix),
        }))
        : [],
      payment: {
        accountNumber: account && bank ? `${account}/${bank}` : "",
        iban: value(payment, "IBAN"),
        variableSymbol: value(payment, "VariableSymbol"),
        constantSymbol: value(payment, "ConstantSymbol"),
        specificSymbol: value(payment, "SpecificSymbol"),
      },
    },
  };
}
