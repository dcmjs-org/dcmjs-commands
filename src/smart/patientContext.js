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
// server to another: equal ids at two servers can be two people. When the
// grant names no Patient for an endpoint that keeps its own records, that
// endpoint is not searched, and the error says to pass --patient.

import { stripTrailingSlash } from "./discovery.js";

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:/i;

/** `Patient/123` or `123`, as the absolute URL of that Patient at `base`. */
function absolutePatient(base, patient) {
  return `${stripTrailingSlash(base)}/Patient/${patient.replace(/^Patient\//, "")}`;
}

/**
 * The grant's entry for `url` in authorization_details: `{patient}` when
 * an entry lists that FHIR base, with `patient` undefined when the entry
 * names none (it then inherits the top-level one). Undefined when no
 * entry lists the base.
 */
function grantEntry(token, url) {
  const details = token?.authorization_details;
  let found;
  for (const entry of Array.isArray(details) ? details : []) {
    const locations = [entry?.locations ?? []].flat().map(stripTrailingSlash);
    if (entry?.type !== "smart_on_fhir" || !locations.includes(url)) {
      continue;
    }
    if (typeof entry.patient === "string" && entry.patient) {
      return { patient: entry.patient };
    }
    found = { patient: undefined };
  }
  return found;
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
 *   `verified` is false when the grant does not name the Patient used;
 *   that server can refuse it (403)
 * @throws {Error} when there is no Patient to search for at this endpoint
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

  const entry = grantEntry(token, url);
  if (entry?.patient) {
    return {
      patient: entry.patient,
      source: "authorization_details",
      verified: true,
    };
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
  if (url === authorized) {
    // The top-level patient belongs to the server that was authorized.
    return { patient: launchPatient, source: "launch context", verified: true };
  }
  if (entry && !anchored) {
    // The grant lists this server and names no other Patient for it.
    return {
      patient: launchPatient,
      source: "authorization_details",
      verified: true,
    };
  }
  if (anchored && namespace === authorized) {
    // The endpoint searches the Patient records of the authorized server,
    // so the launch Patient has a URL there. The grant should have named
    // that URL for this endpoint and did not: the server decides.
    return {
      patient: absolutePatient(namespace, launchPatient),
      source: "launch context",
      verified: false,
    };
  }
  // The Patient records of this endpoint are not those of the authorized
  // server, and the grant names no Patient for it. The launch id means
  // nothing here.
  throw new Error(
    `the token response names no Patient for ${url}, which keeps its ` +
      `Patient records at ${endpoint.patientReferenceBase ? namespace : "a server that discovery does not describe"}` +
      ` — the launch patient "${launchPatient}" is an id of ` +
      `${authorized ?? "another server"} and is not sent there; add ` +
      `--imaging-url ${url} and --patient <that server's id, or an ` +
      `absolute Patient URL>`
  );
}
