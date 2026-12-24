import { describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadResume } from "../src/resume.js";

// Generate a real, inert PDF using ASCII-only content and byte-accurate xref offsets.
// The file contains no personal information, external resources, or executable content.
function createSyntheticPdf() {
  const stream = (line) => {
    const text = `BT /F1 12 Tf 72 720 Td (${line}) Tj ET\n`;
    return `<< /Length ${Buffer.byteLength(text)} >>\nstream\n${text}endstream`;
  };
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
      "/Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] " +
      "/Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("Synthetic experience marker"),
    stream("Synthetic education marker"),
  ];
  let document = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(document);
    document += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(document);
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    document += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n`;
  return Buffer.from(`${document}${xref}\n%%EOF\n`, "ascii");
}

async function withPdf(extension, content, fn) {
  const directory = await fs.mkdtemp(
    path.join(os.tmpdir(), "resume-real-pdf-"),
  );
  const file = path.join(directory, `fixture${extension}`);
  try {
    await fs.writeFile(file, content);
    return await fn(file);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

const expected = "Synthetic experience marker\n\nSynthetic education marker";

describe("loadResume with real PDF parser", () => {
  it("extracts both pages, without synthetic page-number markers", async () => {
    const pdf = createSyntheticPdf();
    expect(await withPdf(".pdf", pdf, loadResume)).toBe(expected);
  });

  it("returns actual extracted text and metadata for uppercase PDF extensions", async () => {
    const pdf = createSyntheticPdf();
    const result = await withPdf(".PDF", pdf, (file) =>
      loadResume(file, { withMetadata: true }),
    );
    expect(result.text).toBe(expected);
    expect(result.metadata).toMatchObject({
      extension: ".pdf",
      format: "pdf",
      bytes: pdf.length,
      characters: expected.length,
      lineCount: 3,
      wordCount: 6,
    });
    expect(result.metadata.ambiguities).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "metrics" })]),
    );
  });
});
