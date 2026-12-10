// src/smart/transferSyntax.js
//
// The transfer syntaxes `patient-access` asks WADO-RS for.
//
// SMART Imaging Access (Retrieving images) has the client name the
// transfer syntaxes it accepts in the Accept header, one media range per
// syntax, with q weights for the order of preference (DICOM PS3.18
// §8.7.3 and §8.7.5). The server chooses for each instance. A request
// that names no transfer syntax gets uncompressed Explicit VR Little
// Endian. `transfer-syntax=*` gets each instance as the server stores it,
// with no new lossy compression. A server adds lossy compression only
// when a lossy syntax is named.

import {
  EXPLICIT_LITTLE_ENDIAN,
  JPEG_LS_LOSSLESS,
} from "../pixel/transferSyntaxes.js";

const JPEG_2000_LOSSLESS = "1.2.840.10008.1.2.4.90";
const JPEG_LOSSLESS_SV1 = "1.2.840.10008.1.2.4.70";

const MEDIA_RANGE = 'multipart/related; type="application/dicom"';
const range = (syntax, q) =>
  `${MEDIA_RANGE}; transfer-syntax=${syntax}${q === undefined ? "" : `; q=${q.toFixed(1)}`}`;

/** Each instance as the server stores it. */
export const AS_STORED = range("*");

/** The names `--transfer-syntax` takes besides a list of UIDs. */
export const TRANSFER_SYNTAX_PRESETS = {
  "as-stored": AS_STORED,
  // The guide's "lossless preferred, uncompressed fallback" request.
  lossless: [
    range(JPEG_2000_LOSSLESS, 1.0),
    range(JPEG_LS_LOSSLESS, 0.9),
    range(JPEG_LOSSLESS_SV1, 0.8),
    range(EXPLICIT_LITTLE_ENDIAN, 0.5),
  ].join(", "),
  uncompressed: range(EXPLICIT_LITTLE_ENDIAN),
};

const UID = /^[0-9]+(\.[0-9]+)+$/;

/**
 * The Accept header for a `--transfer-syntax` value.
 * @param {string} [preference] - `as-stored` (the default), `lossless`,
 *   `uncompressed`, or transfer syntax UIDs separated by commas, most
 *   wanted first; `*` in the list stands for any syntax
 * @returns {string}
 * @throws {Error} when the value is none of these
 */
export function acceptFor(preference) {
  if (preference === undefined) {
    return AS_STORED;
  }
  if (Object.hasOwn(TRANSFER_SYNTAX_PRESETS, preference)) {
    return TRANSFER_SYNTAX_PRESETS[preference];
  }
  const syntaxes = preference.split(",").map((syntax) => syntax.trim());
  if (!syntaxes.every((syntax) => syntax === "*" || UID.test(syntax))) {
    throw new Error(
      `unknown --transfer-syntax "${preference}" — the server would not ` +
        `know what to send; use as-stored, lossless, uncompressed, or ` +
        `transfer syntax UIDs separated by commas, most wanted first ` +
        `(e.g. 1.2.840.10008.1.2.4.201,1.2.840.10008.1.2.1)`
    );
  }
  if (syntaxes.length === 1) {
    return range(syntaxes[0]);
  }
  return syntaxes
    .map((syntax, i) => range(syntax, Math.max(0.1, 1 - i / 10)))
    .join(", ");
}

/** How the summary names what was asked for. */
export function transferSyntaxLabel(preference) {
  return acceptFor(preference) === AS_STORED
    ? "as stored"
    : `asked for ${preference}`;
}

// JPEG Baseline and Extended, JPEG-LS Near-Lossless, JPEG 2000 and its
// multi-component form, HTJ2K, JPEG XL, and the video syntaxes (MPEG-2,
// MPEG-4 AVC, HEVC). JPEG 2000 (.91), HTJ2K (.203) and JPEG XL (.112) can
// also hold lossless data; (0028,2110) of the instance says which.
const CAN_BE_LOSSY =
  /^1\.2\.840\.10008\.1\.2\.4\.(50|51|81|91|93|10[0-8]|112|203|205)$/;

/** True when pixel data in this transfer syntax can be lossy-compressed. */
export function canBeLossy(uid) {
  return CAN_BE_LOSSY.test(uid);
}
