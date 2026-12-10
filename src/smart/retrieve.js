// src/smart/retrieve.js
//
// The IG's retrieving-images step. The ImagingStudy from the search says
// what was released (its series and instances) and where each series is
// retrieved (a WADO-RS Endpoint on the study, or one on the series that
// replaces it). So retrieval asks WADO-RS for each released series, and
// needs nothing else from the server:
// - no QIDO-RS: the SMART token covers WADO-RS retrieval, not search;
// - no frames, no metadata: a server only has to offer series and
//   instance retrieval.
// By default each instance is asked for as the server stores it
// (`transfer-syntax=*`). Without that parameter a server converts to
// uncompressed Explicit VR Little Endian, which is larger and is not what
// a copy of the study should hold. The caller can name other transfer
// syntaxes (see transferSyntax.js).

import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { DicomWebFetch, PART10_ACCEPT } from "../access/DicomWebFetch.js";

/** How many times a 503 with Retry-After is waited out, per request. */
const MAX_RETRIES = 5;
/** The longest single wait a Retry-After can ask for. */
const MAX_RETRY_AFTER_MS = 120_000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The WADO-RS requests that retrieve one study of the search result.
 * @param {Object} entry - a study of searchImagingStudies
 * @returns {{requests: Array<{wadoBase: string, seriesUID?: string,
 *   instanceUIDs: string[]}>, expectedInstances: number|undefined,
 *   unreachableSeries: string[]}} one request per released series, at
 *   the series Endpoint when it has one, else at the study Endpoint; a
 *   single whole-study request when the study lists no series.
 *   `unreachableSeries` are series with no WADO-RS Endpoint at either
 *   level. No requests when the study is entered in error or has no
 *   WADO-RS Endpoint.
 */
export function retrievalPlan({ study, wadoBase, seriesWadoBases }) {
  const plan = {
    requests: [],
    expectedInstances: undefined,
    unreachableSeries: [],
  };
  if (study?.status === "entered-in-error") {
    return plan;
  }
  const series = (study?.series ?? []).filter((s) => s?.uid);
  if (series.length === 0) {
    if (wadoBase) {
      plan.requests.push({ wadoBase, instanceUIDs: [] });
    }
    return plan;
  }
  plan.expectedInstances = 0;
  for (const s of series) {
    const base = seriesWadoBases?.get(s.uid) ?? wadoBase;
    if (!base) {
      plan.unreachableSeries.push(s.uid);
      continue;
    }
    const instanceUIDs = (s.instance ?? []).map((i) => i?.uid).filter(Boolean);
    plan.expectedInstances += instanceUIDs.length;
    plan.requests.push({ wadoBase: base, seriesUID: s.uid, instanceUIDs });
  }
  return plan;
}

/** The wait a Retry-After value asks for, in milliseconds, capped. */
function retryAfterMs(value) {
  if (!value) {
    return undefined;
  }
  const ms = /^\s*\d+\s*$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(ms)
    ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS)
    : undefined;
}

/**
 * Download one study into `directory` as Part 10 files, one per instance,
 * with the bytes the server sent.
 *
 * A 503 with Retry-After (the server is still fetching the study from its
 * archive) is waited out and the identical request repeated. A 406 (the
 * server cannot give every instance in an accepted transfer syntax) is
 * asked again more narrowly, then more widely:
 * - a series: its instances one by one, with the same Accept;
 * - an instance, or a request with no instances to fall back to: once
 *   more as stored (`transfer-syntax=*`), unless that was the Accept.
 *   What then came is listed in `widened`.
 * Any other refusal is recorded in `failed` and the rest of the study
 * still comes. The count of files can differ from what the ImagingStudy
 * lists; that alone is not a failure.
 *
 * @param {Object} args
 * @param {Object} args.entry - a study of searchImagingStudies
 * @param {string} [args.token] - the SMART access token
 * @param {string} args.directory - an existing directory for the files
 * @param {string} [args.accept] - the Accept header; as stored by default
 * @param {Function} [args.sleep] - waits a number of milliseconds
 * @returns {Promise<{files: number, expected: number|undefined,
 *   failed: Array<{seriesUID?: string, sopInstanceUID?: string,
 *   status: number}>, widened: Array<{seriesUID?: string,
 *   sopInstanceUID?: string}>, transferSyntaxes: Object<string, number>,
 *   unreachableSeries: string[]}>} `widened` are the requests that the
 *   server refused in the transfer syntaxes of `accept` and answered as
 *   stored
 */
export async function downloadStudy({
  entry,
  token,
  directory,
  accept = PART10_ACCEPT,
  sleep = defaultSleep,
}) {
  const plan = retrievalPlan(entry);
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const clients = new Map();
  const clientFor = (wadoBase) => {
    if (!clients.has(wadoBase)) {
      clients.set(wadoBase, new DicomWebFetch({ url: wadoBase, headers }));
    }
    return clients.get(wadoBase);
  };
  const result = {
    files: 0,
    expected: plan.expectedInstances,
    failed: [],
    widened: [],
    transferSyntaxes: {},
    unreachableSeries: plan.unreachableSeries,
  };

  /** One WADO-RS request; saves every part. Returns an HTTP error status. */
  const retrieve = async (wadoBase, seriesUID, sopInstanceUID, as = accept) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const parts = await clientFor(wadoBase).retrieveInstance(
          entry.studyInstanceUID,
          seriesUID,
          sopInstanceUID,
          { accept: as }
        );
        for await (const { headers: partHeaders, body } of parts) {
          result.files++;
          const name = `${String(result.files).padStart(6, "0")}.dcm`;
          await pipeline(
            Readable.fromWeb(body),
            fs.createWriteStream(path.join(directory, name))
          );
          const syntax =
            /transfer-syntax="?([^;\s"]+)/i.exec(
              partHeaders.get("content-type") || ""
            )?.[1] ?? "not stated";
          result.transferSyntaxes[syntax] =
            (result.transferSyntaxes[syntax] ?? 0) + 1;
        }
        return undefined;
      } catch (err) {
        if (!err.status) {
          throw err;
        }
        const wait = err.status === 503 ? retryAfterMs(err.retryAfter) : null;
        if (wait === null || wait === undefined || attempt >= MAX_RETRIES) {
          return err.status;
        }
        await sleep(wait);
      }
    }
  };

  /**
   * One request that has nothing narrower to fall back to. A 406 is asked
   * again as stored. Records what happened; returns nothing.
   */
  const retrieveOrWiden = async (wadoBase, seriesUID, sopInstanceUID) => {
    const what = {
      ...(seriesUID && { seriesUID }),
      ...(sopInstanceUID && { sopInstanceUID }),
    };
    let status = await retrieve(wadoBase, seriesUID, sopInstanceUID);
    if (status === 406 && accept !== PART10_ACCEPT) {
      status = await retrieve(
        wadoBase,
        seriesUID,
        sopInstanceUID,
        PART10_ACCEPT
      );
      if (status === undefined) {
        result.widened.push(what);
      }
    }
    if (status !== undefined) {
      result.failed.push({ ...what, status });
    }
  };

  for (const { wadoBase, seriesUID, instanceUIDs } of plan.requests) {
    if (instanceUIDs.length === 0) {
      await retrieveOrWiden(wadoBase, seriesUID);
      continue;
    }
    const status = await retrieve(wadoBase, seriesUID);
    if (status === undefined) {
      continue;
    }
    if (status !== 406) {
      result.failed.push({ seriesUID, status });
      continue;
    }
    for (const sopInstanceUID of instanceUIDs) {
      await retrieveOrWiden(wadoBase, seriesUID, sopInstanceUID);
    }
  }
  return result;
}
