// src/commands/patientAccess.js
//
// dcmjs patient-access [options]
//
// The SMART Imaging Access IG (App Launch mode) end to end: discover the
// imaging endpoint from the clinical FHIR server's smart-configuration,
// authorize via SMART App Launch (public client + PKCE, loopback
// redirect), search ImagingStudy?patient=...&_include=ImagingStudy:endpoint,
// and retrieve each study over WADO-RS at the resolved Endpoint.address
// with the same Bearer token. Each released series is downloaded as the
// server stores it (Part 10, transfer-syntax=*) into a temporary
// directory, and the `dicomwebjs download`/`part10` machinery then writes
// the Static-DICOMweb tree or the Part 10 files from that local copy.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DicomAccess } from "../access/DicomAccess.js";
import {
  fetchSmartConfiguration,
  findImagingEndpoints,
  stripTrailingSlash,
  supportsGrantType,
} from "../smart/discovery.js";
import { patientForEndpoint } from "../smart/patientContext.js";
import {
  DEFAULT_REDIRECT_PORT,
  REDIRECT_PATH,
  assertStateMatches,
  buildAuthorizationUrl,
  exchangeCodeForToken,
  generatePkce,
  imagingAccessGranted,
  generateState,
  promptForCode,
  runLoopbackListener,
} from "../smart/appLaunch.js";
import {
  matchesIdentifier,
  searchImagingStudies,
} from "../smart/imagingStudy.js";
import { downloadStudy, retrievalPlan } from "../smart/retrieve.js";
import {
  acceptFor,
  canBeLossy,
  transferSyntaxLabel,
} from "../smart/transferSyntax.js";
import {
  buildFhirLayer,
  writeFhirLayer,
  collectStudyNaturals,
} from "../fhir/publishFhir.js";

export const patientAccessUsage = `usage: dcmjs patient-access [options]

Fetch a patient's imaging studies via SMART Imaging Access: discover the
imaging endpoints from the clinical FHIR server, authorize (SMART App
Launch with PKCE), search ImagingStudy for the patient at each endpoint,
and retrieve each study over WADO-RS with the same Bearer token.

    --fhir-url <base>       clinical FHIR base (SMART discovery + authorization)
    --imaging-url <base>    imaging FHIR base (search only this one)
    --patient <id|url>      FHIR Patient: an id at the server that owns
                            the imaging endpoint's Patient records, or an
                            absolute Patient URL (default: the Patient
                            the token names for each endpoint)
    --token <bearer>        use this access token and skip authorization
    --client-id <id>        OAuth client id for SMART App Launch
    --redirect-port <n>     loopback port for the redirect URI
                            (default ${DEFAULT_REDIRECT_PORT}; URI is
                            http://127.0.0.1:<n>${REDIRECT_PATH})
    --paste-code            paste the authorization code by hand instead
                            of listening on the loopback
    --scope <scope>         OAuth scope (default: launch/patient
                            patient/ImagingStudy.rs)
    --last-updated <date>   only studies updated since this instant
                            (FHIR _lastUpdated; bare dates mean gt<date>)
    --study-uid <uid>       only the study with this StudyInstanceUID
    --accession <value>     only studies with this accession number
                            (<value>, or <system>|<value> for one issuer)
    -o, --output <dir>      destination directory (required unless --dry-run)
    --format <fmt>          part10 | dicomweb (default: dicomweb, the
                            Static-DICOMweb tree)
    --transfer-syntax <ts>  the transfer syntax to ask WADO-RS for:
                              as-stored     each instance as the server
                                            holds it (default)
                              lossless      JPEG 2000 Lossless, JPEG-LS
                                            Lossless or JPEG Lossless,
                                            else uncompressed
                              uncompressed  Explicit VR Little Endian
                              <uid>[,<uid>] these transfer syntax UIDs,
                                            most wanted first
                            an instance the server cannot send that way
                            is asked for as stored, with a warning
    --fhir                  also write the FHIR layer under <output>/fhir
    --dry-run               stop after listing studies and endpoints
    --allow-cross-origin-endpoints
                            permit retrieval from study Endpoints on a
                            different origin than the discovered servers
                            (the access token is sent there; off by default)
`;

/** The patient picked at sign-in, and search and read of ImagingStudy. */
const DEFAULT_SCOPE = "launch/patient patient/ImagingStudy.rs";

const FORMATS = {
  dicomweb: () => DicomAccess.DICOMWEB_OPTIONS,
  part10: () => DicomAccess.PART10_OPTIONS,
};

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * Gate every study Endpoint address before the Bearer token goes near it:
 * the URL must parse, must be https (loopback hostnames exempt, for local
 * development servers), and must share an origin with the servers this
 * run actually authorized against — unless --allow-cross-origin-endpoints
 * explicitly widens the trust, in which case a warning names the host.
 * A server-supplied http:// or third-party address would otherwise leak
 * the patient's access token.
 * @throws {Error} when the endpoint must not receive the token
 */
export function assertEndpointAllowed(
  wadoBase,
  { trustedOrigins, allowCrossOrigin = false, stderr }
) {
  const url = assertSecureAddress(wadoBase, "study Endpoint address");
  if (!trustedOrigins.has(url.origin)) {
    if (!allowCrossOrigin) {
      throw new Error(
        `study Endpoint address ${wadoBase} is on a different origin ` +
          `than the servers this run authorized against ` +
          `(${[...trustedOrigins].join(", ")}) — the access token would ` +
          `go to a third party; pass --allow-cross-origin-endpoints to ` +
          `permit it`
      );
    }
    stderr(
      `patient-access: warning: sending the access token to the ` +
        `cross-origin endpoint ${url.origin} (--allow-cross-origin-endpoints)`
    );
  }
}

/**
 * Require a parseable https address (loopback hostnames exempt) before the
 * access token is sent to it.
 * @returns {URL}
 * @throws {Error} naming `label` when the address must not get the token
 */
export function assertSecureAddress(address, label) {
  let url;
  try {
    url = new URL(address);
  } catch {
    throw new Error(
      `${label} "${address}" is not a valid URL — ` +
        `refusing to send the access token to it`
    );
  }
  if (url.protocol !== "https:" && !LOOPBACK_HOSTNAMES.has(url.hostname)) {
    throw new Error(
      `${label} ${address} is not https — the access ` +
        `token would travel in clear text; refusing to send it there`
    );
  }
  return url;
}

/** Best-effort `open`/`xdg-open`; the printed URL is the real interface. */
function defaultOpenBrowser(url) {
  const bin = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    const child = spawn(bin, [url], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // printing the URL is enough
  }
}

/** Flag validation up front: every miss names the flag to add. */
function validateFlags(values) {
  const format = values.format || "dicomweb";
  if (!FORMATS[format]) {
    throw new Error(
      `unknown --format "${format}" — nothing would be written; use ` +
        `--format dicomweb (Static-DICOMweb tree) or --format part10`
    );
  }
  if (!values.output && !values["dry-run"]) {
    throw new Error(
      `no --output given — retrieved studies need a destination ` +
        `directory; add --output <dir>, or --dry-run to only list studies`
    );
  }
  if (!values["fhir-url"] && !values["imaging-url"]) {
    throw new Error(
      `no server given — there is nowhere to look for studies; add ` +
        `--fhir-url <base> (SMART discovery finds the imaging endpoint) ` +
        `or --imaging-url <base> directly`
    );
  }
  if (!values.token) {
    if (!values["fhir-url"]) {
      throw new Error(
        `--imaging-url without --token needs an authorization server, ` +
          `which only SMART discovery provides — add --fhir-url <base>, ` +
          `or supply a pre-authorized --token <bearer>`
      );
    }
    if (!values["client-id"]) {
      throw new Error(
        `no --client-id given — SMART App Launch cannot start without a ` +
          `registered OAuth client; add --client-id <id> (registered ` +
          `with redirect URI http://127.0.0.1:<port>${REDIRECT_PATH}), ` +
          `or skip authorization with --token <bearer>`
      );
    }
  } else if (!values.patient) {
    throw new Error(
      `--token skips authorization, so there is no launch context to ` +
        `supply the patient — add --patient <id>`
    );
  }
  const port = Number(values["redirect-port"] ?? DEFAULT_REDIRECT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `--redirect-port "${values["redirect-port"]}" is not a port — the ` +
        `loopback listener cannot start; pass a number between 1 and 65535`
    );
  }
  return { format, port, accept: acceptFor(values["transfer-syntax"]) };
}

/** The interactive App Launch leg; returns {token, tokenResponse}. */
async function authorize({
  values,
  config,
  fhirUrl,
  port,
  stdout,
  stderr,
  fetchFn,
  listen,
  prompt,
  openBrowser,
}) {
  const { authorization_endpoint, token_endpoint } = config;
  if (!authorization_endpoint || !token_endpoint) {
    throw new Error(
      `the SMART configuration at ${fhirUrl} lists no ` +
        `authorization_endpoint/token_endpoint — App Launch cannot run ` +
        `against it; use a SMART-enabled --fhir-url, or skip ` +
        `authorization with --token <bearer>`
    );
  }
  if (supportsGrantType(config, "authorization_code") === false) {
    throw new Error(
      `the SMART configuration at ${fhirUrl} does not list ` +
        `authorization_code in grant_types_supported — this server does ` +
        `not offer SMART App Launch; use a --token obtained another way ` +
        `(e.g. SMART Backend Services)`
    );
  }
  // The code, the PKCE verifier, and the token travel to these addresses.
  assertSecureAddress(authorization_endpoint, "authorization_endpoint");
  assertSecureAddress(token_endpoint, "token_endpoint");
  const { codeVerifier, codeChallenge } = generatePkce();
  const state = generateState();
  const redirectUri = `http://127.0.0.1:${port}${REDIRECT_PATH}`;
  const authUrl = buildAuthorizationUrl({
    authorizationEndpoint: authorization_endpoint,
    clientId: values["client-id"],
    redirectUri,
    scope: values.scope || DEFAULT_SCOPE,
    state,
    codeChallenge,
    aud: fhirUrl,
  });

  stdout(`patient-access: open this URL in a browser to authorize:`);
  stdout(`  ${authUrl}`);
  openBrowser(authUrl);

  let redirect;
  if (values["paste-code"]) {
    redirect = await prompt();
  } else {
    stdout(`patient-access: waiting for the redirect on ${redirectUri} ...`);
    redirect = await listen({ port });
  }
  assertStateMatches({
    redirect,
    state,
    pasteCode: Boolean(values["paste-code"]),
  });

  const token = await exchangeCodeForToken({
    tokenEndpoint: token_endpoint,
    code: redirect.code,
    clientId: values["client-id"],
    redirectUri,
    codeVerifier,
    fetchFn,
  });
  // The scopes granted can be fewer than the scopes asked for.
  const granted = imagingAccessGranted(token.scope);
  if (granted && !(granted.search && granted.read)) {
    const missing = !granted.search
      ? granted.read
        ? "search of ImagingStudy: the search can be refused"
        : "search or read of ImagingStudy: the search can be refused"
      : "read of ImagingStudy: the search can work and the WADO-RS " +
        "retrieval be refused";
    stderr(
      `patient-access: warning: the server granted the scope ` +
        `"${token.scope}", which does not include ${missing}; approve ` +
        `the imaging permission at sign-in, or ask for another with ` +
        `--scope (e.g. "${DEFAULT_SCOPE}")`
    );
  }
  return { token: token.access_token, tokenResponse: token };
}

/**
 * The imaging endpoints of this run: the one --imaging-url names, or all
 * that discovery advertises. --imaging-url takes its Patient namespace
 * from discovery when the server is listed there, else it is not known.
 */
function imagingEndpoints(values, config, fhirUrl) {
  const discovered = config ? findImagingEndpoints(config, fhirUrl) : [];
  if (!values["imaging-url"]) {
    return discovered;
  }
  const url = stripTrailingSlash(values["imaging-url"]);
  return [
    discovered.find((endpoint) => endpoint.url === url) ?? {
      url,
      patientReferenceBase: null,
    },
  ];
}

/** `ACC-1`, or `ACC-1, ACC-2`, for the study listing. */
function accessionLabel(accessions) {
  return accessions.map((accession) => accession.value).join(", ");
}

/**
 * What the transfer syntaxes of a download say that the user should know:
 * instances that came as stored because the server could not send what
 * was asked for, instances in a syntax that can be lossy when a lossy
 * one was not what the server holds, and parts with no syntax stated.
 */
function reportTransferSyntaxes({
  result,
  studyInstanceUID,
  asStored,
  stderr,
}) {
  const count = (n) => `${n} ${n === 1 ? "instance" : "instances"}`;
  const widened = result.widened?.length ?? 0;
  if (widened > 0) {
    // A widened whole-study or whole-series request has no instance count.
    const some = result.widened.every((w) => w.sopInstanceUID);
    stderr(
      `patient-access: warning: ` +
        `${some ? `${widened} of the ${count(result.files)}` : "instances"} ` +
        `of ${studyInstanceUID} came as stored: the server could not send ` +
        `them in --transfer-syntax, so they are not in a transfer syntax ` +
        `that was asked for`
    );
  }
  let lossy = 0;
  for (const [uid, n] of Object.entries(result.transferSyntaxes)) {
    lossy += canBeLossy(uid) ? n : 0;
  }
  // As stored, a lossy syntax is what the server holds, and is expected.
  if (lossy > 0 && !asStored) {
    stderr(
      `patient-access: warning: ${count(lossy)} of ${studyInstanceUID} ` +
        `${lossy === 1 ? "is" : "are"} in a transfer syntax that can be ` +
        `lossy; (0028,2110) Lossy Image Compression of each says whether ` +
        `it is`
    );
  }
  const unstated = result.transferSyntaxes["not stated"] ?? 0;
  if (unstated > 0) {
    stderr(
      `patient-access: note: the server did not state the transfer ` +
        `syntax of ${count(unstated)} of ` +
        `${studyInstanceUID}; the file meta information of each has it`
    );
  }
}

export async function runPatientAccess({
  dcmjs: _dcmjs,
  positionals: _positionals,
  values,
  stdout,
  stderr,
  createAccess = DicomAccess.createInstance,
  fetchFn,
  listen = runLoopbackListener,
  prompt = promptForCode,
  openBrowser = defaultOpenBrowser,
  download = downloadStudy,
}) {
  let flags;
  try {
    flags = validateFlags(values);
  } catch (err) {
    stderr(`patient-access: ${err.message}`);
    stderr(patientAccessUsage);
    return 2;
  }

  try {
    const fhirUrl = values["fhir-url"];

    // 1. Discovery — needed for the imaging endpoints (unless --imaging-url)
    //    and for the authorization endpoints (unless --token).
    let config;
    if (fhirUrl && (!values["imaging-url"] || !values.token)) {
      config = await fetchSmartConfiguration(fhirUrl, { fetchFn });
    }
    const endpoints = imagingEndpoints(values, config, fhirUrl);
    if (endpoints.length === 0) {
      stderr(
        `patient-access: ${fhirUrl} advertises no smart-imaging-access ` +
          `endpoint (neither top-level capabilities nor ` +
          `associated_endpoints) — there is no imaging server to search; ` +
          `pass the imaging FHIR base explicitly with --imaging-url`
      );
      return 1;
    }
    if (!values["imaging-url"]) {
      // The search sends the token to the discovered servers, so each
      // server-supplied address gets the same https gate as Endpoints.
      for (const endpoint of endpoints) {
        assertSecureAddress(endpoint.url, "discovered imaging server");
      }
    }

    // 2. Authorization — skipped entirely with --token.
    let token = values.token;
    let tokenResponse;
    if (!token) {
      ({ token, tokenResponse } = await authorize({
        values,
        config,
        fhirUrl,
        port: flags.port,
        stdout,
        stderr,
        fetchFn,
        listen,
        prompt,
        openBrowser,
      }));
    }

    // 3. Find studies (+ their WADO-RS Endpoints) at each imaging
    //    endpoint, with the Patient of that endpoint. A study that two
    //    endpoints both return is kept once.
    let studies = [];
    const searched = [];
    const skipped = [];
    const seen = new Set();
    // A bare --patient id is an id at one server. When the endpoints
    // keep their Patient records at different servers, it is used only
    // where the records are those of --fhir-url.
    const namespaces = new Set(endpoints.map((e) => e.patientReferenceBase));
    const bareExplicitPatient =
      values.patient && !/^[a-z][a-z0-9+.-]*:/i.test(values.patient);
    const explicitNamespace =
      bareExplicitPatient && namespaces.size > 1 && fhirUrl
        ? stripTrailingSlash(fhirUrl)
        : undefined;
    for (const endpoint of endpoints) {
      let patient;
      let verified;
      try {
        if (
          explicitNamespace &&
          endpoint.patientReferenceBase !== explicitNamespace
        ) {
          throw new Error(
            `${endpoint.url} keeps its own Patient records ` +
              `(${endpoint.patientReferenceBase}), so the --patient id ` +
              `"${values.patient}" of ${explicitNamespace} does not name ` +
              `anyone there; search it with --imaging-url ${endpoint.url} ` +
              `and that server's --patient id`
          );
        }
        ({ patient, verified } = patientForEndpoint({
          endpoint,
          explicitPatient: values.patient,
          token: tokenResponse,
          authorizedBase: fhirUrl,
        }));
      } catch (err) {
        skipped.push(err.message);
        continue;
      }
      let result;
      try {
        result = await searchImagingStudies({
          imagingBase: endpoint.url,
          token,
          patient,
          lastUpdated: values["last-updated"],
          studyUid: values["study-uid"],
          accession: values.accession,
          fetchFn,
        });
      } catch (err) {
        if (verified || err.status !== 403) {
          throw err;
        }
        // The grant did not name this Patient for the server, and it said no.
        skipped.push(
          `${endpoint.url} refused the launch patient "${patient}" ` +
            `(HTTP 403), and the token response names no Patient for that ` +
            `server; if the person has another id there, search it with ` +
            `--imaging-url ${endpoint.url} and --patient <id>`
        );
        continue;
      }
      if (!verified) {
        stderr(
          `patient-access: warning: the token response names no Patient ` +
            `for ${endpoint.url}; it was searched with the launch patient ` +
            `${patient}`
        );
      }
      searched.push({ endpoint, patient, url: result.url });
      for (const outcome of result.outcomes) {
        stderr(
          `patient-access: warning: ${endpoint.url} reported ` +
            `${outcome.code ?? outcome.severity}` +
            `${outcome.text ? ` — ${outcome.text}` : ""}` +
            `${outcome.code === "incomplete" ? " (the study list may be incomplete)" : ""}`
        );
      }
      for (const study of result.studies) {
        if (!seen.has(study.studyInstanceUID)) {
          seen.add(study.studyInstanceUID);
          studies.push(study);
        }
      }
    }
    if (searched.length === 0) {
      // No endpoint had a Patient to search for: every reason is an error.
      throw new Error(skipped.join("; "));
    }
    for (const reason of skipped) {
      stderr(`patient-access: warning: skipped an imaging endpoint: ${reason}`);
    }
    if (values["study-uid"]) {
      // Servers may ignore the identifier search parameter (the Argonaut
      // reference server does), so the narrowing is enforced here too.
      const want = values["study-uid"].replace(/^urn:oid:/, "");
      studies = studies.filter((s) => s.studyInstanceUID === want);
    }
    if (values.accession) {
      // The same for an accession number. It is looked for among all the
      // identifiers of the study and its orders, as a server may do.
      studies = studies.filter((s) =>
        matchesIdentifier(s.study, values.accession)
      );
    }
    const patientLabel = [...new Set(searched.map((s) => s.patient))].join(
      ", "
    );
    const serverLabel = searched.map((s) => s.endpoint.url).join(", ");
    if (studies.length === 0) {
      stdout(
        `patient-access: 0 studies for patient ${patientLabel} ` +
          `(${searched.map((s) => s.url).join(", ")}) — ` +
          `nothing to retrieve; check --patient, or loosen ` +
          `--last-updated/--study-uid/--accession`
      );
      return 0;
    }

    stdout(
      `patient-access: ${studies.length} ` +
        `${studies.length === 1 ? "study" : "studies"} for patient ` +
        `${patientLabel} at ${serverLabel}`
    );
    // A series is retrieved from its own WADO-RS Endpoint, or from the
    // study's. Another Endpoint type (a viewer, QIDO-RS) is not a
    // retrieval target, and a study can have none: metadata only, or not
    // retrievable yet.
    const retrievable = [];
    for (const entry of studies) {
      const { study, studyInstanceUID, accessions } = entry;
      const description = study.description || study.modality?.[0]?.code || "";
      const accession = accessionLabel(accessions);
      const wadoBases = [
        ...new Set(retrievalPlan(entry).requests.map((r) => r.wadoBase)),
      ];
      let where;
      if (study.status === "entered-in-error") {
        where = "not retrievable (entered in error)";
      } else if (wadoBases.length > 0) {
        where = `endpoint=${wadoBases.join(", ")}`;
        retrievable.push({ ...entry, wadoBases });
      } else {
        where = "not retrievable (no WADO-RS endpoint)";
      }
      stdout(
        `  ${studyInstanceUID}` +
          `${description ? `  [${description}]` : ""}` +
          `${accession ? `  accession=${accession}` : ""}  ${where}`
      );
    }
    if (values["dry-run"]) {
      stdout(
        `patient-access: dry run — stopping before retrieval ` +
          `(drop --dry-run to download)`
      );
      return 0;
    }
    if (retrievable.length === 0) {
      stdout(
        `patient-access: none of the ${studies.length} ` +
          `${studies.length === 1 ? "study" : "studies"} can be ` +
          `retrieved — nothing was written`
      );
      return 0;
    }

    // 4. Retrieve each study over WADO-RS with the same Bearer token —
    //    but first gate every Endpoint address, before anything is
    //    written or any token is sent.
    const trustedOrigins = new Set();
    for (const base of [...searched.map((s) => s.endpoint.url), fhirUrl]) {
      try {
        trustedOrigins.add(new URL(base).origin);
      } catch {
        // absent or non-URL base; the other one carries the trust
      }
    }
    for (const wadoBase of new Set(retrievable.flatMap((r) => r.wadoBases))) {
      assertEndpointAllowed(wadoBase, {
        trustedOrigins,
        allowCrossOrigin: Boolean(values["allow-cross-origin-endpoints"]),
        stderr,
      });
    }
    const destination = await createAccess(values.output, {
      scheme: "file",
      isDestination: true,
    });
    let incomplete = 0;
    for (const entry of retrievable) {
      const { studyInstanceUID } = entry;
      // The download holds patient data: it goes to a private temporary
      // directory, and that is removed whatever happens next.
      const stage = fs.mkdtempSync(path.join(os.tmpdir(), "patient-access-"));
      try {
        const result = await download({
          entry,
          token,
          directory: stage,
          accept: flags.accept,
        });
        const syntaxes = Object.entries(result.transferSyntaxes)
          .map(([uid, count]) => `${count} × ${uid}`)
          .join(", ");
        stdout(
          `patient-access: study ${studyInstanceUID}: ${result.files} ` +
            `${result.files === 1 ? "instance" : "instances"}, ` +
            `${transferSyntaxLabel(values["transfer-syntax"])}` +
            `${syntaxes ? ` (transfer syntax ${syntaxes})` : ""}`
        );
        reportTransferSyntaxes({
          result,
          studyInstanceUID,
          asStored: flags.accept === acceptFor(),
          stderr,
        });
        if (result.expected !== undefined && result.expected !== result.files) {
          stderr(
            `patient-access: note: the ImagingStudy lists ` +
              `${result.expected} instances for ${studyInstanceUID} and ` +
              `the server sent ${result.files}`
          );
        }
        for (const seriesUID of result.unreachableSeries) {
          stderr(
            `patient-access: warning: series ${seriesUID} has no WADO-RS ` +
              `endpoint and was not retrieved`
          );
        }
        for (const failure of result.failed) {
          const what = failure.sopInstanceUID
            ? `instance ${failure.sopInstanceUID}`
            : failure.seriesUID
              ? `series ${failure.seriesUID}`
              : `study ${studyInstanceUID}`;
          stderr(
            `patient-access: warning: ${what} was not retrieved ` +
              `(HTTP ${failure.status}` +
              `${failure.status === 406 ? ": the server cannot send it in any transfer syntax" : ""})`
          );
        }
        if (result.failed.length > 0 || result.unreachableSeries.length > 0) {
          incomplete++;
        }
        if (result.files === 0) {
          continue;
        }
        const source = await createAccess(stage, { scheme: "file" });
        const srcStudy = await source.queryStudy(studyInstanceUID);
        await destination.store(srcStudy, { ...FORMATS[flags.format]() });
        stdout(
          `patient-access: study ${studyInstanceUID} → ` +
            `${values.output}/studies/${studyInstanceUID}`
        );

        if (values.fhir) {
          // The Patient here is rebuilt from instance tags — the FHIR
          // server's Patient resource is a reference in
          // ImagingStudy.subject, not part of the search Bundle.
          const layer = buildFhirLayer({
            naturals: collectStudyNaturals(srcStudy),
            wadoRoot: entry.wadoBases[0],
          });
          for (const warning of layer.warnings) {
            stderr(`patient-access: warning: ${warning}`);
          }
          const fhirDir = writeFhirLayer(values.output, layer);
          stdout(
            `patient-access: fhir: Patient/${layer.patient.id}, ` +
              `ImagingStudy/${layer.imagingStudy.id} → ${fhirDir}`
          );
        }
      } finally {
        fs.rmSync(stage, { recursive: true, force: true });
      }
    }
    if (incomplete > 0) {
      stderr(
        `patient-access: ${incomplete} of ${retrievable.length} ` +
          `${retrievable.length === 1 ? "study" : "studies"} came back ` +
          `incomplete — see the warnings above`
      );
      return 1;
    }
    stdout(
      `patient-access: ${retrievable.length} ` +
        `${retrievable.length === 1 ? "study" : "studies"} retrieved to ` +
        `${values.output} (${flags.format})`
    );
    return 0;
  } catch (err) {
    stderr(`patient-access: ${err.message}`);
    return 1;
  }
}
