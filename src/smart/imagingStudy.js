// src/smart/imagingStudy.js
//
// The IG's finding-studies step: search the imaging FHIR endpoint for the
// patient's ImagingStudy resources with their Endpoints included, then
// resolve where each study (and each series) is retrieved from. An
// Endpoint can come back three ways — a Bundle entry (matched by fullUrl,
// also a response-local `urn:uuid:`, or by relative reference), a
// contained resource (`#id`), or an absolute fullUrl — so resolution
// tries all three.
//
// Only an Endpoint of connection type `dicom-wado-rs` is a retrieval
// target. A study can also list a viewer or a QIDO-RS Endpoint; those are
// not retrieved from and never get the access token. A study can have no
// retrieval Endpoint at all (metadata only, or not yet retrievable).

import { stripTrailingSlash } from "./discovery.js";

const CONNECTION_TYPE_SYSTEM =
  "http://terminology.hl7.org/CodeSystem/endpoint-connection-type";
const WADO_RS_CONNECTION_CODE = "dicom-wado-rs";
const DICOM_UID_SYSTEM = "urn:dicom:uid";
const ACCESSION_TYPE_SYSTEM = "http://terminology.hl7.org/CodeSystem/v2-0203";
const ACCESSION_TYPE_CODE = "ACSN";

/** `_lastUpdated` takes a FHIR search prefix; a bare date means "since". */
const FHIR_DATE_PREFIX = /^(eq|ne|gt|ge|lt|le|sa|eb|ap)/;

/**
 * Build the ImagingStudy search path per the IG:
 * `ImagingStudy?patient=<patient>&_include=ImagingStudy:endpoint` plus the
 * optional narrowers: `_lastUpdated`, and `identifier` for a
 * StudyInstanceUID (`urn:dicom:uid|urn:oid:<uid>`) or an accession number
 * (`<value>` or `<system>|<value>`). `patient` is an id of the server's
 * own Patient namespace, or an absolute Patient URL.
 */
export function buildImagingStudyQuery({
  patient,
  lastUpdated,
  studyUid,
  accession,
}) {
  const params = new URLSearchParams();
  params.set("patient", patient);
  if (lastUpdated) {
    params.set(
      "_lastUpdated",
      FHIR_DATE_PREFIX.test(lastUpdated) ? lastUpdated : `gt${lastUpdated}`
    );
  }
  if (studyUid) {
    const value = studyUid.startsWith("urn:oid:")
      ? studyUid
      : `urn:oid:${studyUid}`;
    params.append("identifier", `${DICOM_UID_SYSTEM}|${value}`);
  }
  if (accession) {
    params.append("identifier", accession);
  }
  params.set("_include", "ImagingStudy:endpoint");
  return `/ImagingStudy?${params.toString()}`;
}

/**
 * The DICOM StudyInstanceUID of an ImagingStudy: the identifier with
 * system `urn:dicom:uid` (value `urn:oid:<uid>`), with the urn:oid:
 * prefix stripped. An identifier with no system counts only when its
 * value is a `urn:oid:`; any other identifier (an accession number, an
 * order number) is not a UID.
 */
export function extractStudyInstanceUID(study) {
  const identifiers = study?.identifier ?? [];
  const preferred =
    identifiers.find((id) => id?.system === DICOM_UID_SYSTEM && id.value) ??
    identifiers.find(
      (id) => !id?.system && String(id?.value).startsWith("urn:oid:")
    );
  return preferred?.value.replace(/^urn:oid:/, "");
}

/**
 * The accession numbers of an ImagingStudy: the identifiers whose type
 * has the code ACSN of the HL7 v2-0203 code system (the guide's
 * `identifier[accession]`). A coding with no system counts too; ACSN of
 * another code system does not. A study can have several, and `system`
 * (the issuer) is present only when the server knows it.
 * @returns {Array<{system: string|undefined, value: string}>}
 */
export function extractAccessions(study) {
  return (study?.identifier ?? [])
    .filter(
      (id) =>
        id?.value &&
        (id.type?.coding ?? []).some(
          (c) =>
            c?.code === ACCESSION_TYPE_CODE &&
            (!c.system || c.system === ACCESSION_TYPE_SYSTEM)
        )
    )
    .map(({ system, value }) => ({ system, value }));
}

/**
 * Whether an ImagingStudy has the identifier of an `identifier` search
 * token: `<value>` (any system), `<system>|<value>`, or `|<value>` (an
 * identifier with no system). It looks at the identifiers of the study
 * and of the orders it is based on, whatever their type: a server may
 * match an accession number it keeps in either place.
 */
export function matchesIdentifier(study, token) {
  const bar = token.indexOf("|");
  const system = bar < 0 ? undefined : token.slice(0, bar);
  const value = bar < 0 ? token : token.slice(bar + 1);
  const identifiers = [
    ...(study?.identifier ?? []),
    ...(study?.basedOn ?? []).map((reference) => reference?.identifier),
  ];
  return identifiers.some(
    (id) =>
      id?.value === value &&
      (system === undefined || (id.system ?? "") === system)
  );
}

function endpointFromBundle(bundle, reference) {
  const entries = bundle?.entry ?? [];
  // Shape: absolute reference matching an entry fullUrl exactly
  for (const entry of entries) {
    if (entry.fullUrl && entry.fullUrl === reference) {
      return entry.resource;
    }
  }
  // Shape: relative reference (Endpoint/<id>) — match resource type/id,
  // or a fullUrl that ends with the reference
  const parts = reference.split("/");
  const [type, id] = parts.slice(-2);
  for (const entry of entries) {
    const resource = entry.resource;
    if (resource?.resourceType === type && resource?.id === id) {
      return resource;
    }
    if (entry.fullUrl?.endsWith(`/${type}/${id}`)) {
      return resource;
    }
  }
  return undefined;
}

/** The codings of connectionType: a Coding (R4) or CodeableConcepts (R5). */
function connectionCodings(endpoint) {
  return [endpoint?.connectionType ?? []]
    .flat()
    .flatMap((ct) => (ct?.coding ? ct.coding : [ct]));
}

function isWadoRs(endpoint) {
  return connectionCodings(endpoint).some(
    (c) =>
      c?.code === WADO_RS_CONNECTION_CODE &&
      (!c.system || c.system === CONNECTION_TYPE_SYSTEM)
  );
}

function resolveReference(bundle, reference, study) {
  if (reference.startsWith("#")) {
    // Shape: contained resource
    return (study?.contained ?? []).find((c) => c?.id === reference.slice(1));
  }
  return endpointFromBundle(bundle, reference);
}

/**
 * The WADO-RS Endpoint among `references` (the `endpoint` list of a study
 * or of a series), resolved against the Bundle and the study's contained
 * resources. An Endpoint of another connection type is not a retrieval
 * target and is ignored.
 * @returns {Object|undefined} the FHIR Endpoint resource (with .address)
 */
export function findWadoEndpoint(bundle, references, study) {
  for (const ref of references ?? []) {
    const resource = ref?.reference
      ? resolveReference(bundle, ref.reference, study)
      : undefined;
    if (
      resource?.resourceType === "Endpoint" &&
      resource.address &&
      isWadoRs(resource)
    ) {
      return resource;
    }
  }
  return undefined;
}

/**
 * Resolve a study's WADO-RS Endpoint resource from the search Bundle.
 * @returns {Object} the FHIR Endpoint resource (with .address)
 * @throws when the study has no resolvable dicom-wado-rs Endpoint
 */
export function resolveEndpoint(bundle, study) {
  const chosen = findWadoEndpoint(bundle, study?.endpoint, study);
  if (!chosen) {
    const label = study?.id ? `ImagingStudy/${study.id}` : "an ImagingStudy";
    throw new Error(
      `${label} came back without a resolvable dicom-wado-rs Endpoint ` +
        `(no contained resource, Bundle entry, or absolute reference ` +
        `matched) — without Endpoint.address there is no WADO-RS base ` +
        `to retrieve from; the imaging server did not honor ` +
        `_include=ImagingStudy:endpoint, so report it or try another ` +
        `--imaging-url`
    );
  }
  return chosen;
}

/** Upper bound on followed `next` links, so a looping server cannot hang a run. */
const MAX_SEARCH_PAGES = 100;
/** How many times a 503 with Retry-After is waited out, per page. */
const MAX_RETRIES = 5;
/** The longest single wait a Retry-After can ask for. */
const MAX_RETRY_AFTER_MS = 120_000;

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Search the imaging endpoint for the patient's studies and resolve where
 * each is retrieved from. Follows the Bundle `next` links, so a paged
 * result returns every study. A `next` link to a different origin is
 * refused, because each page request carries the access token. Endpoints
 * resolve against the entries of all pages (a server may include a shared
 * Endpoint only once), and a study repeated across pages is kept once.
 * A 503 with Retry-After (the server is still collecting the answer) is
 * waited out and the identical request repeated.
 * @returns {Promise<{url, bundle, studies: Array<{study, studyInstanceUID,
 *   accessions, wadoBase, seriesWadoBases}>, outcomes}>} `url` is the first
 *   page; `bundle` holds the entries of every page. `wadoBase` is the
 *   study-level WADO-RS base, or undefined when the study has none;
 *   `seriesWadoBases` maps a series UID to the WADO-RS base that replaces
 *   it for that series. `outcomes` lists the issues of OperationOutcome
 *   entries, e.g. `code: "incomplete"` when a source did not answer.
 */
export async function searchImagingStudies({
  imagingBase,
  token,
  patient,
  lastUpdated,
  studyUid,
  accession,
  fetchFn,
  sleep = defaultSleep,
}) {
  const url =
    stripTrailingSlash(imagingBase) +
    buildImagingStudyQuery({ patient, lastUpdated, studyUid, accession });
  const headers = { Accept: "application/fhir+json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const doFetch = fetchFn ?? globalThis.fetch;
  const origin = new URL(url).origin;

  let firstBundle;
  const entries = [];
  let pageUrl = url;
  for (let page = 1; pageUrl; page++) {
    if (page > MAX_SEARCH_PAGES) {
      throw new Error(
        `ImagingStudy search ${url} returned more than ` +
          `${MAX_SEARCH_PAGES} pages — narrow it with --last-updated, ` +
          `--study-uid or --accession`
      );
    }
    const bundle = await fetchSearchPage(
      doFetch,
      pageUrl,
      headers,
      imagingBase,
      sleep
    );
    firstBundle ??= bundle;
    entries.push(...(bundle.entry ?? []));
    pageUrl = nextPageUrl(bundle, pageUrl, origin);
  }
  const bundle = { ...firstBundle, entry: entries };
  const seen = new Set();
  const studies = studiesFromBundle(bundle).filter(({ studyInstanceUID }) => {
    if (seen.has(studyInstanceUID)) {
      return false;
    }
    seen.add(studyInstanceUID);
    return true;
  });
  return { url, bundle, studies, outcomes: outcomesFromBundle(bundle) };
}

/** The absolute `next` link of a search Bundle, or null on the last page. */
function nextPageUrl(bundle, pageUrl, origin) {
  const next = (bundle.link ?? []).find((l) => l?.relation === "next")?.url;
  if (!next) {
    return null;
  }
  const absolute = new URL(next, pageUrl);
  if (absolute.origin !== origin) {
    throw new Error(
      `ImagingStudy search page link ${absolute.href} is on a different ` +
        `origin than ${origin} — refusing to send the access token there`
    );
  }
  return absolute.href;
}

/**
 * The wait a Retry-After header asks for, in milliseconds (seconds or an
 * HTTP date), capped; undefined when the header is absent or unreadable.
 */
function retryAfterMs(response) {
  const value = response.headers?.get?.("retry-after");
  if (!value) {
    return undefined;
  }
  const ms = /^\s*\d+\s*$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - Date.now();
  if (!Number.isFinite(ms)) {
    return undefined;
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

async function fetchSearchPage(doFetch, url, headers, imagingBase, sleep) {
  let response;
  for (let attempt = 0; ; attempt++) {
    response = await doFetch(url, { headers });
    const wait = response.status === 503 ? retryAfterMs(response) : undefined;
    if (wait === undefined) {
      break;
    }
    if (attempt >= MAX_RETRIES) {
      throw new Error(
        `ImagingStudy search ${url} answered HTTP 503 with Retry-After ` +
          `${MAX_RETRIES + 1} times and is still not ready — the imaging ` +
          `server is collecting the studies; run the command again later`
      );
    }
    await sleep(wait);
  }
  if (response.status === 401 || response.status === 403) {
    throw Object.assign(
      new Error(
        `the imaging server at ${imagingBase} rejected the request with ` +
          `HTTP ${response.status} — the token does not grant ` +
          `patient/ImagingStudy access there for this patient; re-run the ` +
          `authorization (tokens expire), or check --scope, --patient, and ` +
          `that --imaging-url belongs to the same trust network as --fhir-url`
      ),
      { status: response.status }
    );
  }
  if (!response.ok) {
    throw new Error(
      `ImagingStudy search ${url} failed with HTTP ${response.status} — ` +
        `no study list means nothing to retrieve; check --imaging-url ` +
        `and --patient`
    );
  }
  const bundle = await response.json();
  if (bundle?.resourceType !== "Bundle") {
    throw new Error(
      `${url} answered with ${bundle?.resourceType ?? "no resourceType"} ` +
        `instead of a Bundle — this does not look like a FHIR search ` +
        `endpoint; check --imaging-url points at the imaging FHIR base ` +
        `(not the WADO-RS root)`
    );
  }
  return bundle;
}

/** The issues of the OperationOutcome entries of a search Bundle. */
function outcomesFromBundle(bundle) {
  return (bundle.entry ?? [])
    .filter((entry) => entry?.resource?.resourceType === "OperationOutcome")
    .flatMap((entry) => entry.resource.issue ?? [])
    .map((issue) => ({
      severity: issue.severity,
      code: issue.code,
      text: issue.diagnostics ?? issue.details?.text,
    }));
}

function studiesFromBundle(bundle) {
  const studies = [];
  for (const entry of bundle.entry ?? []) {
    const study = entry?.resource;
    if (study?.resourceType !== "ImagingStudy") {
      continue; // included Endpoints, OperationOutcomes, ...
    }
    const studyInstanceUID = extractStudyInstanceUID(study);
    if (!studyInstanceUID) {
      const label = study.id ? `ImagingStudy/${study.id}` : "an ImagingStudy";
      throw new Error(
        `${label} carries no identifier to derive a StudyInstanceUID ` +
          `from — WADO-RS retrieval is addressed by study UID, so this ` +
          `study cannot be fetched; the imaging server should populate ` +
          `identifier with system urn:dicom:uid`
      );
    }
    const address = (endpoint) =>
      endpoint ? stripTrailingSlash(endpoint.address) : undefined;
    const seriesWadoBases = new Map();
    for (const series of study.series ?? []) {
      const base = address(findWadoEndpoint(bundle, series?.endpoint, study));
      if (series?.uid && base) {
        seriesWadoBases.set(series.uid, base);
      }
    }
    studies.push({
      study,
      studyInstanceUID,
      accessions: extractAccessions(study),
      wadoBase: address(findWadoEndpoint(bundle, study.endpoint, study)),
      seriesWadoBases,
    });
  }
  return studies;
}
