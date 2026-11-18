import { describe, expect, it } from "vitest";
import { hasSignatureOf, sniffMediaType } from "@arp/shared-types/file-serving";

/** Audit #14 (2026-11-16): one magic-byte helper for upload sniffing and content-origin previews. */

const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const JPEG = Buffer.from("ffd8ffe000104a464946", "hex");
const PDF = Buffer.from("%PDF-1.7\nsynthetic", "latin1");
const HTML = Buffer.from("<!doctype html><h1>synthetic</h1>");

describe("hasSignatureOf", () => {
  it("accepts bytes that start with the type's signature", () => {
    expect(hasSignatureOf("image/png", PNG)).toBe(true);
    expect(hasSignatureOf("image/jpeg", JPEG)).toBe(true);
    expect(hasSignatureOf("application/pdf", PDF)).toBe(true);
  });

  it("rejects disguised, truncated and empty bytes for signed types", () => {
    for (const type of ["image/png", "image/jpeg", "application/pdf"]) {
      expect(hasSignatureOf(type, HTML)).toBe(false);
      expect(hasSignatureOf(type, Buffer.alloc(0))).toBe(false);
    }
    expect(hasSignatureOf("image/png", PNG.subarray(0, 7))).toBe(false);
    expect(hasSignatureOf("image/png", JPEG)).toBe(false);
    expect(hasSignatureOf("image/jpeg", PNG)).toBe(false);
  });

  it("has no opinion on types without a signature", () => {
    expect(hasSignatureOf("text/html", PNG)).toBe(true);
    expect(hasSignatureOf("image/svg+xml", HTML)).toBe(true);
  });
});

describe("sniffMediaType", () => {
  it("keeps the extension's type only when the bytes match it", () => {
    expect(sniffMediaType("figure.PNG", PNG)).toBe("image/png");
    expect(sniffMediaType("photo.jpeg", JPEG)).toBe("image/jpeg");
    expect(sniffMediaType("paper.pdf", PDF)).toBe("application/pdf");
    expect(sniffMediaType("disguised.png", HTML)).toBe("application/octet-stream");
    expect(sniffMediaType("disguised.pdf", PNG)).toBe("application/octet-stream");
    expect(sniffMediaType("page.html", HTML)).toBe("text/html");
    expect(sniffMediaType("unknown.xyz", PNG)).toBe("application/octet-stream");
  });
});
