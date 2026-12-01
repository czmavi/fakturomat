import { PDFDocument } from "pdf-lib";

export async function invoicePdfFile(
  ...attachments: { name: string; xml: string }[]
) {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  for (const { name, xml } of attachments) {
    await pdf.attach(new TextEncoder().encode(xml), name, {
      mimeType: "text/xml",
    });
  }
  const bytes = await pdf.save();
  return new File([bytes.slice().buffer], "invoice.pdf", {
    type: "application/pdf",
  });
}
