import { strict as assert } from "node:assert";
import {
  ExpensePdfError,
  ExpensePdfService,
} from "@/services/expense_pdf_service.ts";
import { invoicePdfFile } from "./invoice_pdf_test_helper.ts";

const company = { ico: "00123456", dic: "CZ00123456" };
const invoice =
  `<i:Invoice xmlns:i="http://isdoc.cz/namespace/2013" version="6.0.2">
  <i:DocumentType>1</i:DocumentType><i:ID>FV/0007</i:ID>
  <i:IssueDate>2026-03-01</i:IssueDate><i:TaxPointDate>2026-02-28</i:TaxPointDate>
  <i:VATApplicable>true</i:VATApplicable><i:LocalCurrencyCode>CZK</i:LocalCurrencyCode>
  <i:AccountingSupplierParty><i:Party>
    <i:PartyIdentification><i:ID>87654321</i:ID></i:PartyIdentification>
    <i:PartyName><i:Name>Díly &amp; servis</i:Name></i:PartyName>
    <i:PostalAddress><i:StreetName>Dlouhá</i:StreetName><i:BuildingNumber>2</i:BuildingNumber></i:PostalAddress>
  </i:Party></i:AccountingSupplierParty>
  <i:AccountingCustomerParty><i:Party>
    <i:PartyIdentification><i:ID>00123456</i:ID></i:PartyIdentification>
    <i:PartyName><i:Name>Odběratel</i:Name></i:PartyName>
    <i:PartyTaxScheme><i:CompanyID>CZ00123456</i:CompanyID><i:TaxScheme>VAT</i:TaxScheme></i:PartyTaxScheme>
  </i:Party></i:AccountingCustomerParty>
  <i:InvoiceLines><i:InvoiceLine>
    <i:InvoicedQuantity unitCode="hod">1.0000</i:InvoicedQuantity>
    <i:UnitPrice>0100.1000</i:UnitPrice><i:LineExtensionAmountTaxInclusive>121.12</i:LineExtensionAmountTaxInclusive>
    <i:Item><i:Description>Servis</i:Description></i:Item>
    <i:ClassifiedTaxCategory><i:Percent>21</i:Percent></i:ClassifiedTaxCategory>
  </i:InvoiceLine></i:InvoiceLines>
  <i:TaxTotal><i:TaxSubTotal>
    <i:TaxableAmount>100.10</i:TaxableAmount><i:TaxAmount>21.02</i:TaxAmount>
    <i:TaxCategory><i:Percent>21</i:Percent></i:TaxCategory>
  </i:TaxSubTotal></i:TaxTotal>
  <i:LegalMonetaryTotal>
    <i:TaxInclusiveAmount>121.12</i:TaxInclusiveAmount><i:PayableRoundingAmount>-0.12</i:PayableRoundingAmount>
    <i:PaidDepositsAmount>50</i:PaidDepositsAmount><i:PayableAmount>71</i:PayableAmount>
  </i:LegalMonetaryTotal>
  <i:PaymentMeans><i:Payment><i:PaymentMeansCode>42</i:PaymentMeansCode><i:Details>
    <i:PaymentDueDate>2026-03-15</i:PaymentDueDate><i:ID>2114736912</i:ID><i:BankCode>2700</i:BankCode>
    <i:IBAN>CZ4027000000002114736912</i:IBAN><i:VariableSymbol>0007</i:VariableSymbol>
  </i:Details></i:Payment></i:PaymentMeans>
</i:Invoice>`;

Deno.test("Embedded supplier ISDOC verifies the buyer and imports VAT, gross total, rounding and payment without AI", async () => {
  const service = new ExpensePdfService({ apiKey: "", model: "" }, () => {
    throw new Error("Unexpected fetch");
  });
  const result = await service.extract(
    await invoicePdfFile(
      { name: "metadata-invoice-nsessl.xml", xml: "<metadata/>" },
      { name: "FV-0007.ISDOC", xml: invoice },
    ),
    company,
  );
  assert.equal(result.source, "isdoc");
  assert.equal(result.recipientVerification, "identifier");
  assert.equal(result.recipient.ico, "00123456");
  assert.equal(result.values.supplierInvoiceNumber, "FV/0007");
  assert.equal(result.supplier.name, "Díly & servis");
  assert.equal(result.supplier.street, "Dlouhá 2");
  assert.equal(result.values.dueDate, "2026-03-15");
  assert.equal(result.values.taxableSupplyDate, "2026-02-28");
  assert.equal(result.values.details?.accountNumber, "2114736912/2700");
  assert.equal(result.values.details?.variableSymbol, "0007");
  assert.equal(result.values.details?.items[0].unitPrice, "100.10");
  assert.equal(result.values.totalAmount, "121.00");
  assert.equal(result.values.vatLines[0].vatAmount, "21.02");
  assert.equal(result.itemTotalCheck.status, "match");
  assert.deepEqual(result.warnings, []);
});

Deno.test("Foreign currency ISDOC keeps VAT, gross prices and rounding in the invoice currency", async () => {
  const foreign = invoice
    .replace(
      "</i:LocalCurrencyCode>",
      "</i:LocalCurrencyCode><i:ForeignCurrencyCode>EUR</i:ForeignCurrencyCode><i:CurrRate>250</i:CurrRate><i:RefCurrRate>10</i:RefCurrRate>",
    )
    .replace("0100.1000", "100")
    .replace(
      "</i:LineExtensionAmountTaxInclusive>",
      "</i:LineExtensionAmountTaxInclusive><i:LineExtensionAmountTaxInclusiveCurr>4.84</i:LineExtensionAmountTaxInclusiveCurr>",
    )
    .replace(
      "</i:TaxSubTotal>",
      "<i:TaxableAmountCurr>4</i:TaxableAmountCurr><i:TaxAmountCurr>.84</i:TaxAmountCurr></i:TaxSubTotal>",
    )
    .replace(
      "</i:LegalMonetaryTotal>",
      "<i:TaxInclusiveAmountCurr>4.84</i:TaxInclusiveAmountCurr><i:PayableRoundingAmountCurr>-.04</i:PayableRoundingAmountCurr></i:LegalMonetaryTotal>",
    );
  const result = await new ExpensePdfService({ apiKey: "", model: "" }).extract(
    await invoicePdfFile({ name: "invoice.isdoc", xml: foreign }),
    company,
  );
  assert.equal(result.values.currency, "EUR");
  assert.equal(result.values.totalAmount, "4.80");
  assert.equal(result.values.details?.items[0].unitPrice, "4.00");
  assert.equal(result.values.vatLines[0].vatAmount, "0.84");
  assert.equal(result.itemTotalCheck.status, "match");
  assert.deepEqual(result.warnings, []);
});

Deno.test("Unusable, ambiguous or mismatched ISDOC is never sent to AI", async () => {
  let calls = 0;
  const service = new ExpensePdfService(
    { apiKey: "test", model: "test" },
    () => {
      calls++;
      throw new Error("Unexpected fetch");
    },
  );
  const documents = [
    [invoice.replace("CZ00123456", "CZ87654321")],
    [invoice.replace("</i:Invoice>", "")],
    ["<!DOCTYPE Invoice>" + invoice],
    [invoice.replace(">1</i:DocumentType>", ">2</i:DocumentType>")],
    [invoice, invoice],
  ];
  for (const xmls of documents) {
    const file = await invoicePdfFile(
      ...xmls.map((xml, i) => ({ name: `fv${i}.isdoc`, xml })),
    );
    await assert.rejects(() => service.extract(file, company), ExpensePdfError);
  }
  assert.equal(calls, 0);
});
