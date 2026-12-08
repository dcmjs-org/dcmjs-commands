// src/smart/discovery.js
//
// SMART on FHIR discovery for the SMART Imaging Access IG
// (https://build.fhir.org/ig/argonautproject/smart-imaging/).
// A clinical FHIR server advertises its authorization endpoints — and,
// when it participates in an imaging network, the imaging FHIR endpoint —
// in /.well-known/smart-configuration. The imaging endpoint is either the
// server itself (top-level `capabilities` contains "smart-imaging-access")
// or an entry in `associated_endpoints` carrying that capability.

export const SMART_IMAGING_CAPABILITY = "smart-imaging-access";

/** Trailing slashes make `<base>/.well-known/...` a double-slash 401 on
 * some routers (Medplum), so bases are always normalized. */
export function stripTrailingSlash(url) {
  return String(url).replace(/\/+$/, "");
}

/**
 * GET `<base>/.well-known/smart-configuration`.
 * @returns {Promise<Object>} the parsed SMART configuration document
 */
export async function fetchSmartConfiguration(baseUrl, { fetchFn } = {}) {
  const doFetch = fetchFn ?? globalThis.fetch;
  const url = `${stripTrailingSlash(baseUrl)}/.well-known/smart-configuration`;

  let response;
  try {
    response = await doFetch(url, { headers: { Accept: "application/json" } });
  } catch (err) {
    throw new Error(
      `could not reach ${url} (${err.message}) — without SMART discovery ` +
        `there is no authorization server or imaging endpoint to find; ` +
        `check --fhir-url, or skip discovery with --imaging-url plus --token`
    );
  }
  if (response.status === 404) {
    throw new Error(
      `${url} returned 404 — this server does not publish a SMART ` +
        `configuration, so the authorization server and imaging endpoint ` +
        `cannot be discovered; check --fhir-url, or skip discovery with ` +
        `--imaging-url plus --token`
    );
  }
  if (!response.ok) {
    throw new Error(
      `SMART discovery at ${url} failed with HTTP ${response.status} — ` +
        `the configuration document is required to continue; check ` +
        `--fhir-url, or skip discovery with --imaging-url plus --token`
    );
  }
  return response.json();
}

/**
 * Every imaging FHIR endpoint a SMART configuration advertises, each with
 * the FHIR base that owns its Patient resources. A deployment can list
 * several (separate archives, or a RIS beside a PACS). The Patient
 * namespace is `patient_reference_base`, and the endpoint's own base when
 * that is omitted: an imaging server can refer to the Patient records of
 * the clinical server instead of holding its own.
 * @returns {Array<{url: string, patientReferenceBase: string}>} in the
 *   order advertised; empty when the server advertises none
 */
export function findImagingEndpoints(config, baseUrl) {
  const endpoints = new Map();
  const add = (url, patientReferenceBase) => {
    const key = stripTrailingSlash(url);
    if (!endpoints.has(key)) {
      endpoints.set(key, {
        url: key,
        patientReferenceBase: stripTrailingSlash(patientReferenceBase || key),
      });
    }
  };
  for (const endpoint of config?.associated_endpoints ?? []) {
    if (
      endpoint?.url &&
      endpoint.capabilities?.includes(SMART_IMAGING_CAPABILITY)
    ) {
      add(endpoint.url, endpoint.patient_reference_base);
    }
  }
  if (config?.capabilities?.includes(SMART_IMAGING_CAPABILITY)) {
    add(baseUrl, config.patient_reference_base);
  }
  return [...endpoints.values()];
}

/**
 * The first imaging FHIR endpoint a SMART configuration advertises.
 * @returns {string|null} the imaging base URL, or null when the server
 *   advertises no smart-imaging-access capability (caller falls back to an
 *   explicit --imaging-url).
 */
export function findImagingEndpoint(config, baseUrl) {
  return findImagingEndpoints(config, baseUrl)[0]?.url ?? null;
}

/**
 * Whether the server lists `grantType` in `grant_types_supported`
 * (`authorization_code` for App Launch, `client_credentials` for Backend
 * Services).
 * @returns {boolean|undefined} undefined when the server does not list
 *   its grant types
 */
export function supportsGrantType(config, grantType) {
  const grants = config?.grant_types_supported;
  return Array.isArray(grants) ? grants.includes(grantType) : undefined;
}
