// test/smartTransferSyntax.test.js
//
// The Accept header that `patient-access --transfer-syntax` sends to
// WADO-RS, per the transfer-syntax negotiation of SMART Imaging Access
// (DICOM PS3.18 §8.7.3: one media range per transfer syntax, with q
// weights for the order of preference).

import {
  AS_STORED,
  acceptFor,
  canBeLossy,
  transferSyntaxLabel,
} from "../src/smart/transferSyntax.js";

const RANGE = 'multipart/related; type="application/dicom"; transfer-syntax=';

describe("acceptFor", () => {
  test("as-stored is the default, and asks for any transfer syntax", () => {
    expect(acceptFor()).toBe(`${RANGE}*`);
    expect(acceptFor("as-stored")).toBe(`${RANGE}*`);
    expect(acceptFor("*")).toBe(`${RANGE}*`);
    expect(AS_STORED).toBe(`${RANGE}*`);
  });

  test("lossless prefers the lossless syntaxes, then uncompressed", () => {
    expect(acceptFor("lossless")).toBe(
      [
        `${RANGE}1.2.840.10008.1.2.4.90; q=1.0`,
        `${RANGE}1.2.840.10008.1.2.4.80; q=0.9`,
        `${RANGE}1.2.840.10008.1.2.4.70; q=0.8`,
        `${RANGE}1.2.840.10008.1.2.1; q=0.5`,
      ].join(", ")
    );
  });

  test("uncompressed asks for Explicit VR Little Endian", () => {
    expect(acceptFor("uncompressed")).toBe(`${RANGE}1.2.840.10008.1.2.1`);
  });

  test("a list of UIDs is weighted in the order given", () => {
    expect(acceptFor("1.2.840.10008.1.2.4.201, 1.2.840.10008.1.2.1,*")).toBe(
      [
        `${RANGE}1.2.840.10008.1.2.4.201; q=1.0`,
        `${RANGE}1.2.840.10008.1.2.1; q=0.9`,
        `${RANGE}*; q=0.8`,
      ].join(", ")
    );
    expect(acceptFor("1.2.840.10008.1.2.4.50")).toBe(
      `${RANGE}1.2.840.10008.1.2.4.50`
    );
  });

  test("a long list never weighs below 0.1", () => {
    const uids = Array.from({ length: 12 }, (_, i) => `1.2.${i}`);
    const ranges = acceptFor(uids.join(",")).split(", ");
    expect(ranges).toHaveLength(12);
    expect(ranges[9]).toMatch(/q=0\.1$/);
    expect(ranges[11]).toMatch(/q=0\.1$/);
  });

  test("anything else is refused, naming the choices", () => {
    for (const bad of ["jpeg", "1.2.840.", "lossless,1.2.3", ",", ""]) {
      expect(() => acceptFor(bad)).toThrow(
        /--transfer-syntax.*as-stored.*lossless.*uncompressed/s
      );
    }
  });
});

describe("canBeLossy", () => {
  test("syntaxes that can hold lossy pixel data", () => {
    for (const uid of [
      "1.2.840.10008.1.2.4.50",
      "1.2.840.10008.1.2.4.51",
      "1.2.840.10008.1.2.4.81",
      "1.2.840.10008.1.2.4.91",
      "1.2.840.10008.1.2.4.203",
      "1.2.840.10008.1.2.4.102",
    ]) {
      expect(canBeLossy(uid)).toBe(true);
    }
  });

  test("lossless and uncompressed syntaxes, and unknown ones", () => {
    for (const uid of [
      "1.2.840.10008.1.2.1",
      "1.2.840.10008.1.2.4.70",
      "1.2.840.10008.1.2.4.80",
      "1.2.840.10008.1.2.4.90",
      "1.2.840.10008.1.2.4.201",
      "1.2.840.10008.1.2.5",
      "not stated",
      "1.2.3",
    ]) {
      expect(canBeLossy(uid)).toBe(false);
    }
  });
});

describe("transferSyntaxLabel", () => {
  test("names the preference for the summary", () => {
    expect(transferSyntaxLabel()).toBe("as stored");
    expect(transferSyntaxLabel("as-stored")).toBe("as stored");
    expect(transferSyntaxLabel("lossless")).toBe("asked for lossless");
    expect(transferSyntaxLabel("1.2.3")).toBe("asked for 1.2.3");
  });
});
