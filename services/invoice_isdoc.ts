import type {
  CustomerSnapshot,
  Invoice,
  InvoiceItem,
  SupplierSnapshot,
} from "@/domain/invoices/types.ts";

export const ISDOC_NAMESPACE = "http://isdoc.cz/namespace/2013";

function escapeXml(value: string): string {
  return value
    // XML 1.0 permits only these Unicode characters.
    .replace(
      /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,
      "\uFFFD",
    )
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

// Keys are schema element names. Null omits an optional element.
interface XmlFields {
  [name: string]: string | null | XmlFields;
}

function fields(values: XmlFields): string {
  return Object.entries(values).map(([name, value]) => {
    if (value === null) return "";
    const content = typeof value === "string"
      ? escapeXml(value)
      : fields(value);
    return `<${name}>${content}</${name}>`;
  }).join("");
}

function party(snapshot: SupplierSnapshot | CustomerSnapshot, name: string) {
  return {
    Party: {
      PartyIdentification: { ID: snapshot.ico ?? "" },
      PartyName: { Name: name },
      PostalAddress: {
        StreetName: snapshot.street ?? "",
        BuildingNumber: "",
        CityName: snapshot.city ?? "",
        PostalZone: snapshot.postalCode ?? "",
        Country: {
          IdentificationCode: snapshot.country,
          Name: new Intl.DisplayNames(["cs"], { type: "region" }).of(
            snapshot.country,
          ) ?? snapshot.country,
        },
      },
      PartyTaxScheme: snapshot.dic
        ? { CompanyID: snapshot.dic, TaxScheme: "VAT" }
        : null,
      Contact: snapshot.email || snapshot.phone
        ? {
          Telephone: snapshot.phone ?? null,
          ElectronicMail: snapshot.email ?? null,
        }
        : null,
    },
  };
}

function invoiceLine(item: InvoiceItem): string {
  const quantity = `<InvoicedQuantity unitCode="${escapeXml(item.unit)}">${
    escapeXml(item.quantity)
  }</InvoicedQuantity>`;
  const pricing = fields({
    LineExtensionAmount: item.total,
    LineExtensionAmountTaxInclusive: item.total,
    LineExtensionTaxAmount: "0",
    UnitPrice: item.unitPrice,
    UnitPriceTaxInclusive: item.unitPrice,
    ClassifiedTaxCategory: {
      Percent: "0",
      VATCalculationMethod: "0",
      VATApplicable: "false",
    },
    Item: { Description: item.description },
  });
  return `<InvoiceLine>${
    fields({ ID: item.id })
  }${quantity}${pricing}</InvoiceLine>`;
}

export function createInvoiceIsdoc(invoice: Invoice, iban: string): Uint8Array {
  const {
    supplierSnapshot: supplier,
    customerSnapshot: customer,
    bankAccountSnapshot: bank,
    subtotal,
    total,
  } = invoice;
  if (
    !supplier || !customer || !bank || !invoice.number ||
    !invoice.variableSymbol
  ) {
    throw new Error("Pro ISDOC chybí údaje vystavené faktury.");
  }
  // Issued invoices have one currency, no VAT and no advance deductions.
  const header = fields({
    DocumentType: "1",
    ID: invoice.number,
    UUID: invoice.id,
    IssuingSystem: "Fakturomat",
    IssueDate: invoice.issueDate,
    VATApplicable: "false",
    ElectronicPossibilityAgreementReference: "",
    Note: invoice.note ?? supplier.invoiceFooter ?? null,
    LocalCurrencyCode: invoice.currency,
    CurrRate: "1",
    RefCurrRate: "1",
    AccountingSupplierParty: party(supplier, supplier.officialName),
    AccountingCustomerParty: party(customer, customer.name),
  });
  const settlement = fields({
    TaxTotal: {
      TaxSubTotal: {
        TaxableAmount: subtotal,
        TaxAmount: "0",
        TaxInclusiveAmount: total,
        AlreadyClaimedTaxableAmount: "0",
        AlreadyClaimedTaxAmount: "0",
        AlreadyClaimedTaxInclusiveAmount: "0",
        DifferenceTaxableAmount: subtotal,
        DifferenceTaxAmount: "0",
        DifferenceTaxInclusiveAmount: total,
        TaxCategory: { Percent: "0", VATApplicable: "false" },
      },
      TaxAmount: "0",
    },
    LegalMonetaryTotal: {
      TaxExclusiveAmount: subtotal,
      TaxInclusiveAmount: total,
      AlreadyClaimedTaxExclusiveAmount: "0",
      AlreadyClaimedTaxInclusiveAmount: "0",
      DifferenceTaxExclusiveAmount: subtotal,
      DifferenceTaxInclusiveAmount: total,
      PaidDepositsAmount: "0",
      PayableAmount: total,
    },
    PaymentMeans: {
      Payment: {
        PaidAmount: total,
        PaymentMeansCode: "42",
        Details: {
          PaymentDueDate: invoice.dueDate,
          ID: [bank.accountPrefix, bank.accountNumber].filter(Boolean).join(
            "-",
          ),
          BankCode: bank.bankCode ?? "",
          Name: bank.bankName ?? "",
          IBAN: iban,
          BIC: bank.bic ?? "",
          VariableSymbol: invoice.variableSymbol,
        },
      },
    },
  });
  return new TextEncoder().encode(`<?xml version="1.0" encoding="UTF-8"?>
<Invoice xmlns="${ISDOC_NAMESPACE}" version="6.0.2">
${header}
<InvoiceLines>${invoice.items.map(invoiceLine).join("\n")}</InvoiceLines>
${settlement}
</Invoice>`);
}
