// src/smart/patientContext.js
//
// Which Patient to search for at one imaging FHIR endpoint.
//
// A FHIR id such as "123" means something only at the server that issued
// it. A deployment can have several servers, and each imaging endpoint
// says in discovery (`patient_reference_base`) which server owns its
// Patient records:
// - the endpoint itself: search with that server's own id;
// - another server (an imaging facade in front of the clinical server):
//   search with the absolute URL of the Patient at that other server.
// The grant says which Patient is authorized at each endpoint, in the
// `authorization_details` of the token response (SMART 2.2). The
// top-level `patient` of the token response belongs to the server the
// authorization was requested against. An id is never carried from one
// server to another as a fact: equal ids at two servers can be two people.
// When nothing names the Patient at an endpoint, the launch id is tried
// there and marked unverified, and the server decides.

import { stripTrailingSlash } from "./discovery.js";

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i;

/** `Patient/123` or `123`, as the absolute URL of that Patient at `base`. */
function absolutePatient(base, patient) {
  return `${stripTrailingSlash(base)}/Patient/${patient.replace(/^Patient\//, "")}`;
}

/** The Patient that the grant binds to `url`, from authorization_details. */
function boundPatient(token, url) {
  const details = token?.authorization_details;
  for (const entry of Array.isArray(details) ? details : []) {
    const locations = [entry?.locations ?? []].flat().map(stripTrailingSlash);
    if (
      entry?.type === "smart_on_fhir" &&
      typeof entry.patient === "string" &&
      locations.includes(url)
    ) {
      return entry.patient;
    }
  }
  return undefined;
}

/**
 * The `patient` search value for one imaging endpoint.
 * @param {Object} args
 * @param {{url: string, patientReferenceBase: string|null}} args.endpoint -
 *   `patientReferenceBase` is null when discovery does not describe the
 *   endpoint; the launch patient is then used as it is
 * @param {string} [args.explicitPatient] - --patient: an id of the
 *   endpoint's Patient namespace, or an absolute Patient URL
 * @param {Object} [args.token] - the token response
 * @param {string} [args.authorizedBase] - the FHIR base named as `aud` in
 *   the authorization request; the top-level `patient` belongs to it
 * @returns {{patient: string, source: string, verified: boolean}}
 *   `verified` is false when the launch id is used at an endpoint that
 *   nothing ties it to; that server can refuse it (403)
 * @throws {Error} when there is no Patient at all to search for
 */
export function patientForEndpoint({
  endpoint,
  explicitPatient,
  token,
  authorizedBase,
}) {
  const url = stripTrailingSlash(endpoint.url);
  // patientReferenceBase is null when the endpoint was named by hand
  // (--imaging-url) and discovery does not list it.
  const namespace = stripTrailingSlash(endpoint.patientReferenceBase || url);
  const anchored = namespace !== url;

  if (explicitPatient) {
    const patient =
      anchored && !ABSOLUTE_URL.test(explicitPatient)
        ? absolutePatient(namespace, explicitPatient)
        : explicitPatient;
    return { patient, source: "--patient", verified: true };
  }

  const bound = boundPatient(token, url);
  if (bound) {
    return { patient: bound, source: "authorization_details", verified: true };
  }

  const launchPatient = token?.patient;
  if (!launchPatient) {
    throw new Error(
      `the token response carried no patient launch context — the ` +
        `ImagingStudy search has no one to search for; add --patient ` +
        `<id>, or request a patient-context scope (e.g. launch/patient)`
    );
  }
  const authorized = authorizedBase && stripTrailingSlash(authorizedBase);
  if (authorized && namespace === authorized) {
    return {
      patient: anchored
        ? absolutePatient(namespace, launchPatient)
        : launchPatient,
      source: "launch context",
      verified: true,
    };
  }
  // Nothing says which Patient this endpoint knows the person as: the
  // grant names none for it, and its Patient records are not those of the
  // authorized server (or discovery does not describe the endpoint). The
  // launch id is tried as it is. The imaging server checks the patient
  // of every search against the grant and refuses another patient.
  return { patient: launchPatient, source: "launch context", verified: false };
}
