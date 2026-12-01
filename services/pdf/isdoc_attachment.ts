import { inflateSync } from "node:zlib";
import {
  AFRelationship,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  type PDFObject,
  PDFRawStream,
  PDFString,
} from "pdf-lib";

const key = PDFName.of;
const MAX_XML_BYTES = 4 * 1024 * 1024;

export async function attachInvoiceIsdoc(
  document: PDFDocument,
  xml: Uint8Array,
) {
  await document.attach(xml, "invoice.isdoc", {
    mimeType: "text/xml",
    description: "Faktura ISDOC 6.0.2",
    modificationDate: document.getModificationDate(),
    afRelationship: AFRelationship.Alternative,
  });
  await document.flush();
  // pdf-lib sets EF/F. ISDOC also requires EF/UF to reference the same stream.
  const files = document.catalog.lookup(key("AF"), PDFArray);
  const embedded = files.lookup(files.size() - 1, PDFDict).lookup(
    key("EF"),
    PDFDict,
  );
  embedded.set(key("UF"), embedded.get(key("F"))!);
}

function filename(value: PDFObject | undefined): string {
  return value instanceof PDFString || value instanceof PDFHexString
    ? value.decodeText()
    : "";
}

function readXml(stream: PDFRawStream): string {
  const filter = stream.dict.lookup(key("Filter"));
  const encoding = filter instanceof PDFArray && filter.size() === 1
    ? filter.lookup(0)
    : filter;
  let bytes = stream.contents;
  if (encoding === key("FlateDecode") || encoding === key("Fl")) {
    bytes = inflateSync(bytes, { maxOutputLength: MAX_XML_BYTES });
  } else if (encoding) {
    throw new Error("Nepodporovaná komprese přílohy.");
  }
  if (bytes.length > MAX_XML_BYTES) throw new Error("Příloha je příliš velká.");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Inspect only files linked to the active PDF catalog or its pages. */
export async function readEmbeddedIsdoc(
  bytes: Uint8Array,
): Promise<string | null> {
  const document = await PDFDocument.load(bytes, { updateMetadata: false });
  const streams = new Set<PDFRawStream>();
  function collect(spec: PDFObject | undefined, treeName = "") {
    if (!(spec instanceof PDFDict)) return;
    if (
      ![
        treeName,
        filename(spec.lookup(key("UF"))),
        filename(spec.lookup(key("F"))),
      ]
        .some((name) => /\.isdoc$/i.test(name))
    ) return;
    const embedded = spec.lookup(key("EF"), PDFDict);
    const stream = embedded.lookup(key("UF")) ?? embedded.lookup(key("F"));
    if (!(stream instanceof PDFRawStream)) {
      throw new Error("Chybí obsah přílohy ISDOC.");
    }
    streams.add(stream);
  }

  const associated = document.catalog.lookupMaybe(key("AF"), PDFArray);
  associated?.asArray().forEach((ref) => collect(document.context.lookup(ref)));

  const names = document.catalog.lookupMaybe(key("Names"), PDFDict);
  const tree = names?.lookupMaybe(key("EmbeddedFiles"), PDFDict);
  const pending = tree ? [tree] : [];
  const visited = new Set<PDFDict>();
  while (pending.length) {
    const node = pending.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    const entries = node.lookupMaybe(key("Names"), PDFArray);
    if (entries) {
      for (let i = 0; i + 1 < entries.size(); i += 2) {
        collect(entries.lookup(i + 1), filename(entries.lookup(i)));
      }
    }
    const kids = node.lookupMaybe(key("Kids"), PDFArray);
    kids?.asArray().forEach((ref) =>
      pending.push(document.context.lookup(ref, PDFDict))
    );
  }
  for (const page of document.getPages()) {
    const annotations = page.node.Annots();
    annotations?.asArray().forEach((ref) => {
      const annotation = document.context.lookup(ref);
      if (
        annotation instanceof PDFDict &&
        annotation.lookup(key("Subtype")) === key("FileAttachment")
      ) {
        collect(annotation.lookup(key("FS")));
      }
    });
  }
  if (streams.size > 1) throw new Error("PDF obsahuje více faktur ISDOC.");
  const [stream] = streams;
  return stream ? readXml(stream) : null;
}
