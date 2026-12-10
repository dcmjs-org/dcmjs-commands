// test/smartImagingDec10.test.js
//
// Client behaviour for the December 2026 draft of the SMART Imaging
// Access IG (branch dec-10): several imaging endpoints and their Patient
// namespaces, the Patient that a grant binds to each endpoint, WADO-RS as
// the only Endpoint type that gets the token, accession numbers, and a
// search that is delayed or incomplete.

import {
  findImagingEndpoints,
  supportsGrantType,
} from "../src/smart/discovery.js";
import { patientForEndpoint } from "../src/smart/patientContext.js";
import { imagingAccessGranted } from "../src/smart/appLaunch.js";
import {
  buildImagingStudyQuery,
  extractAccessions,
  matchesIdentifier,
  extractStudyInstanceUID,
  findWadoEndpoint,
  searchImagingStudies,
} from "../src/smart/imagingStudy.js";

const CONNECTION_TYPE_SYSTEM =
  "http://terminology.hl7.org/CodeSystem/endpoint-connection-type";
const WADO = { system: CONNECTION_TYPE_SYSTEM, code: "dicom-wado-rs" };
const QIDO = { system: CONNECTION_TYPE_SYSTEM, code: "dicom-qido-rs" };

const CLINICAL = "https://clinical.example.org/fhir";
const FACADE = "https://imaging.example.org/fhir";
const RIS = "https://ris.example.org/fhir";

function response(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function queryParams(args) {
  return new URLSearchParams(buildImagingStudyQuery(args).split("?")[1]);
}

describe("findImagingEndpoints", () => {
  const config = {
    capabilities: ["launch-standalone"],
    associated_endpoints: [
      {
        url: `${FACADE}/`,
        capabilities: ["smart-imaging-access"],
        patient_reference_base: `${CLINICAL}/`,
      },
      { url: RIS, capabilities: ["smart-imaging-access"] },
      { url: "https://other.example.org/fhir", capabilities: ["x"] },
    ],
  };

  test("returns every smart-imaging-access endpoint with its Patient namespace", () => {
    expect(findImagingEndpoints(config, CLINICAL)).toEqual([
      { url: FACADE, patientReferenceBase: CLINICAL },
      // patient_reference_base omitted: the endpoint's own base
      { url: RIS, patientReferenceBase: RIS },
    ]);
  });

  test("a top-level capability adds the clinical base itself", () => {
    expect(
      findImagingEndpoints({ capabilities: ["smart-imaging-access"] }, CLINICAL)
    ).toEqual([{ url: CLINICAL, patientReferenceBase: CLINICAL }]);
  });

  test("the top-level patient_reference_base applies to the base itself", () => {
    expect(
      findImagingEndpoints(
        {
          capabilities: ["smart-imaging-access"],
          patient_reference_base: CLINICAL,
        },
        FACADE
      )
    ).toEqual([{ url: FACADE, patientReferenceBase: CLINICAL }]);
  });

  test("an endpoint listed twice is returned once; none gives an empty list", () => {
    expect(
      findImagingEndpoints(
        {
          capabilities: ["smart-imaging-access"],
          associated_endpoints: [
            { url: CLINICAL, capabilities: ["smart-imaging-access"] },
          ],
        },
        CLINICAL
      )
    ).toHaveLength(1);
    expect(findImagingEndpoints({}, CLINICAL)).toEqual([]);
  });
});

describe("supportsGrantType", () => {
  test("true or false when the server lists its grant types", () => {
    const config = { grant_types_supported: ["authorization_code"] };
    expect(supportsGrantType(config, "authorization_code")).toBe(true);
    expect(supportsGrantType(config, "client_credentials")).toBe(false);
  });

  test("undefined when the server does not list them", () => {
    expect(supportsGrantType({}, "authorization_code")).toBeUndefined();
  });
});

describe("imagingAccessGranted (the scope of the token response)", () => {
  test("search and read of ImagingStudy, in SMART 2 and SMART 1 scopes", () => {
    for (const scope of [
      "launch/patient patient/ImagingStudy.rs",
      "patient/ImagingStudy.read",
      "patient/*.rs offline_access",
      "patient/*.read",
      "patient/*.*",
      "user/ImagingStudy.cruds",
      "system/ImagingStudy.rs",
      "patient/ImagingStudy.r patient/ImagingStudy.s",
      "patient/ImagingStudy.rs?modality=CT",
    ]) {
      expect(imagingAccessGranted(scope)).toEqual({ search: true, read: true });
    }
  });

  test("search without read, read without search, or neither", () => {
    expect(imagingAccessGranted("patient/ImagingStudy.s")).toEqual({
      search: true,
      read: false,
    });
    expect(imagingAccessGranted("patient/ImagingStudy.r")).toEqual({
      search: false,
      read: true,
    });
    expect(
      imagingAccessGranted("launch/patient patient/Observation.rs openid")
    ).toEqual({ search: false, read: false });
    expect(imagingAccessGranted("patient/ImagingStudy.write")).toEqual({
      search: false,
      read: false,
    });
  });

  test("undefined when the token response states no scope", () => {
    expect(imagingAccessGranted(undefined)).toBeUndefined();
    expect(imagingAccessGranted("")).toBeUndefined();
  });
});

describe("patientForEndpoint", () => {
  const facade = { url: FACADE, patientReferenceBase: CLINICAL };
  const ris = { url: RIS, patientReferenceBase: RIS };
  const unified = { url: CLINICAL, patientReferenceBase: CLINICAL };
  const token = {
    patient: "123",
    authorization_details: [
      { type: "smart_on_fhir", locations: [CLINICAL], patient: "123" },
      {
        type: "smart_on_fhir",
        locations: [`${FACADE}/`],
        patient: `${CLINICAL}/Patient/123`,
      },
      { type: "smart_on_fhir", locations: [RIS], patient: "987" },
    ],
  };

  test("uses the Patient that the grant binds to that endpoint", () => {
    const args = { token, authorizedBase: CLINICAL };
    expect(patientForEndpoint({ endpoint: facade, ...args }).patient).toBe(
      `${CLINICAL}/Patient/123`
    );
    expect(patientForEndpoint({ endpoint: ris, ...args }).patient).toBe("987");
  });

  test("the top-level patient is local to the server that was authorized", () => {
    const args = { token: { patient: "123" }, authorizedBase: CLINICAL };
    expect(patientForEndpoint({ endpoint: unified, ...args }).patient).toBe(
      "123"
    );
  });

  test("an endpoint anchored to the authorized server, with no binding, gets the launch Patient's URL, unverified", () => {
    // The grant should name the absolute Patient for an anchored endpoint.
    // The URL of the launch Patient at its own server carries no id to
    // another server, so it is tried, and the server decides.
    expect(
      patientForEndpoint({
        endpoint: facade,
        token: { patient: "123" },
        authorizedBase: `${CLINICAL}/`,
      })
    ).toEqual({
      patient: `${CLINICAL}/Patient/123`,
      source: "launch context",
      verified: false,
    });
    expect(
      patientForEndpoint({
        endpoint: facade,
        token,
        authorizedBase: CLINICAL,
      }).verified
    ).toBe(true);
  });

  test("a launch id is never carried to a server with its own Patient records", () => {
    expect(() =>
      patientForEndpoint({
        endpoint: ris,
        token: { patient: "123" },
        authorizedBase: CLINICAL,
      })
    ).toThrow(
      /names no Patient for https:\/\/ris\.example\.org\/fhir.*--patient/s
    );
  });

  test("a grant entry with no patient inherits the top-level one, at a server with its own records", () => {
    const inherited = {
      patient: "123",
      authorization_details: [
        { type: "smart_on_fhir", locations: [RIS, FACADE] },
      ],
    };
    expect(
      patientForEndpoint({
        endpoint: ris,
        token: inherited,
        authorizedBase: CLINICAL,
      })
    ).toEqual({
      patient: "123",
      source: "authorization_details",
      verified: true,
    });
    // an anchored endpoint needs its absolute Patient named: a bare id is
    // not moved under the anchor on the word of discovery alone
    expect(
      patientForEndpoint({
        endpoint: facade,
        token: inherited,
        authorizedBase: CLINICAL,
      }).verified
    ).toBe(false);
  });

  test("--patient is local to the endpoint, and absolute when it is anchored elsewhere", () => {
    expect(
      patientForEndpoint({ endpoint: ris, explicitPatient: "987" }).patient
    ).toBe("987");
    expect(
      patientForEndpoint({ endpoint: facade, explicitPatient: "123" }).patient
    ).toBe(`${CLINICAL}/Patient/123`);
    expect(
      patientForEndpoint({ endpoint: facade, explicitPatient: "Patient/123" })
        .patient
    ).toBe(`${CLINICAL}/Patient/123`);
    expect(
      patientForEndpoint({
        endpoint: facade,
        explicitPatient: "https://elsewhere.example.org/fhir/Patient/9",
      }).patient
    ).toBe("https://elsewhere.example.org/fhir/Patient/9");
  });

  test("an endpoint that discovery does not describe is not given the launch id", () => {
    expect(() =>
      patientForEndpoint({
        endpoint: { url: RIS, patientReferenceBase: null },
        token: { patient: "123" },
        authorizedBase: CLINICAL,
      })
    ).toThrow(/names no Patient.*--patient/s);
  });

  test("no patient anywhere is a corrective error", () => {
    expect(() =>
      patientForEndpoint({
        endpoint: unified,
        token: {},
        authorizedBase: CLINICAL,
      })
    ).toThrow(/no patient.*--patient.*launch\/patient/s);
  });
});

describe("buildImagingStudyQuery (dec-10)", () => {
  test("--study-uid searches the urn:dicom:uid identifier", () => {
    expect(
      queryParams({ patient: "p1", studyUid: "1.2.3" }).getAll("identifier")
    ).toEqual(["urn:dicom:uid|urn:oid:1.2.3"]);
    expect(
      queryParams({ patient: "p1", studyUid: "urn:oid:1.2.3" }).getAll(
        "identifier"
      )
    ).toEqual(["urn:dicom:uid|urn:oid:1.2.3"]);
  });

  test("--accession passes a value or a system|value", () => {
    expect(
      queryParams({ patient: "p1", accession: "ACC-1" }).getAll("identifier")
    ).toEqual(["ACC-1"]);
    expect(
      queryParams({
        patient: "p1",
        accession: "http://ris.example.org/accession|ACC-1",
      }).getAll("identifier")
    ).toEqual(["http://ris.example.org/accession|ACC-1"]);
  });

  test("an absolute patient reference is percent-encoded", () => {
    expect(
      buildImagingStudyQuery({ patient: `${CLINICAL}/Patient/123` })
    ).toContain(
      "patient=https%3A%2F%2Fclinical.example.org%2Ffhir%2FPatient%2F123"
    );
  });
});

describe("study identifiers (dec-10)", () => {
  const ACSN = {
    coding: [
      { system: "http://terminology.hl7.org/CodeSystem/v2-0203", code: "ACSN" },
    ],
  };

  test("an accession number is never taken for the Study Instance UID", () => {
    expect(
      extractStudyInstanceUID({
        identifier: [{ type: ACSN, value: "ACC-1" }],
      })
    ).toBeUndefined();
  });

  test("a urn:oid: value with no system still gives the UID", () => {
    expect(
      extractStudyInstanceUID({ identifier: [{ value: "urn:oid:5.6.7" }] })
    ).toBe("5.6.7");
  });

  test("extractAccessions lists the ACSN identifiers", () => {
    expect(
      extractAccessions({
        identifier: [
          { system: "urn:dicom:uid", value: "urn:oid:1.2.3" },
          { type: ACSN, system: "http://ris.example.org/acc", value: "ACC-1" },
          { type: ACSN, value: "ACC-2" },
        ],
      })
    ).toEqual([
      { system: "http://ris.example.org/acc", value: "ACC-1" },
      { system: undefined, value: "ACC-2" },
    ]);
  });
});

describe("accession numbers (dec-10 identifier[accession])", () => {
  const V2 = "http://terminology.hl7.org/CodeSystem/v2-0203";
  const type = (...coding) => ({ coding });

  test("ACSN counts in the v2-0203 code system, or with no system", () => {
    expect(
      extractAccessions({
        identifier: [
          { type: type({ system: V2, code: "ACSN" }), value: "A" },
          { type: type({ code: "ACSN" }), value: "B" },
          // dual-coded, as IHE MADO does
          {
            type: type(
              {
                system: "http://dicom.nema.org/resources/ontology/DCM",
                code: "121022",
              },
              { system: V2, code: "ACSN" }
            ),
            value: "C",
          },
          {
            type: type({ system: "http://example.org/codes", code: "ACSN" }),
            value: "D",
          },
          { type: type({ system: V2, code: "MR" }), value: "E" },
        ],
      }).map((a) => a.value)
    ).toEqual(["A", "B", "C"]);
  });

  const study = {
    identifier: [
      { system: "urn:dicom:uid", value: "urn:oid:1.2.3" },
      {
        type: type({ system: V2, code: "ACSN" }),
        system: "http://ris.example.org/acc",
        value: "ACC-1",
      },
      { value: "LOCAL-7" },
    ],
    basedOn: [
      {
        type: "ServiceRequest",
        identifier: { system: "http://ris.example.org/acc", value: "ACC-9" },
      },
    ],
  };

  test("a value matches an identifier of the study with that value", () => {
    expect(matchesIdentifier(study, "ACC-1")).toBe(true);
    // a server may match other study identifiers, and the order's
    expect(matchesIdentifier(study, "LOCAL-7")).toBe(true);
    expect(matchesIdentifier(study, "ACC-9")).toBe(true);
    expect(matchesIdentifier(study, "ACC-2")).toBe(false);
    expect(matchesIdentifier(study, "acc-1")).toBe(false);
  });

  test("system|value needs both, and |value an identifier with no system", () => {
    expect(matchesIdentifier(study, "http://ris.example.org/acc|ACC-1")).toBe(
      true
    );
    expect(matchesIdentifier(study, "http://other.example.org|ACC-1")).toBe(
      false
    );
    expect(matchesIdentifier(study, "|LOCAL-7")).toBe(true);
    expect(matchesIdentifier(study, "|ACC-1")).toBe(false);
  });
});

describe("findWadoEndpoint", () => {
  const endpoint = (id, connectionType, address) => ({
    resourceType: "Endpoint",
    id,
    connectionType,
    address,
  });

  test("only a dicom-wado-rs Endpoint is a retrieval target", () => {
    const study = {
      endpoint: [{ reference: "#q" }, { reference: "#v" }],
      contained: [
        endpoint("q", QIDO, "https://pacs.example.org/qido"),
        endpoint("v", { code: "viewer" }, "https://viewer.example.org"),
      ],
    };
    expect(findWadoEndpoint({ entry: [] }, study.endpoint, study)).toBe(
      undefined
    );
  });

  test("a response-local urn:uuid Endpoint gives its address, not the UUID", () => {
    const uuid = "urn:uuid:5c5b0a6e-6f6e-4f5c-9a51-7a4a2b1d8c11";
    const bundle = {
      entry: [
        {
          fullUrl: uuid,
          resource: endpoint("x", WADO, "https://pacs.example.org/dicom-web"),
        },
      ],
    };
    expect(findWadoEndpoint(bundle, [{ reference: uuid }], {}).address).toBe(
      "https://pacs.example.org/dicom-web"
    );
  });

  test("a dicom-wado-rs code of another code system does not count", () => {
    const study = {
      endpoint: [{ reference: "#a" }],
      contained: [
        endpoint(
          "a",
          { system: "https://other.example.org/codes", code: "dicom-wado-rs" },
          "https://pacs.example.org/x"
        ),
      ],
    };
    expect(findWadoEndpoint({ entry: [] }, study.endpoint, study)).toBe(
      undefined
    );
  });
});

describe("searchImagingStudies (dec-10)", () => {
  const study = (id, uid, extra = {}) => ({
    resource: {
      resourceType: "ImagingStudy",
      id,
      status: "available",
      identifier: [{ system: "urn:dicom:uid", value: `urn:oid:${uid}` }],
      ...extra,
    },
    search: { mode: "match" },
  });
  const wadoEntry = (id, address) => ({
    fullUrl: `${FACADE}/Endpoint/${id}`,
    resource: {
      resourceType: "Endpoint",
      id,
      connectionType: WADO,
      address,
    },
    search: { mode: "include" },
  });
  const search = (bundle, extra = {}) =>
    searchImagingStudies({
      imagingBase: FACADE,
      token: "tok",
      patient: "p1",
      fetchFn: async () => response(bundle),
      ...extra,
    });

  test("a study with no WADO-RS Endpoint is returned as not retrievable", async () => {
    const { studies } = await search({
      resourceType: "Bundle",
      entry: [
        study("s1", "1.2.3", {
          endpoint: [{ reference: "#q" }],
          contained: [
            {
              resourceType: "Endpoint",
              id: "q",
              connectionType: QIDO,
              address: "https://pacs.example.org/qido",
            },
          ],
        }),
      ],
    });
    expect(studies).toHaveLength(1);
    expect(studies[0].wadoBase).toBeUndefined();
    expect(studies[0].seriesWadoBases.size).toBe(0);
  });

  test("a series-level WADO-RS Endpoint is kept for that series", async () => {
    const { studies } = await search({
      resourceType: "Bundle",
      entry: [
        study("s1", "1.2.3", {
          endpoint: [{ reference: "Endpoint/study" }],
          series: [
            { uid: "1.2.3.1" },
            { uid: "1.2.3.2", endpoint: [{ reference: "Endpoint/series" }] },
          ],
        }),
        wadoEntry("study", "https://pacs.example.org/a/"),
        wadoEntry("series", "https://archive.example.org/b"),
      ],
    });
    expect(studies[0].wadoBase).toBe("https://pacs.example.org/a");
    expect([...studies[0].seriesWadoBases]).toEqual([
      ["1.2.3.2", "https://archive.example.org/b"],
    ]);
  });

  test("an OperationOutcome entry is reported, not taken for a study", async () => {
    const { studies, outcomes } = await search({
      resourceType: "Bundle",
      entry: [
        study("s1", "1.2.3"),
        {
          fullUrl: "urn:uuid:ade96430-256a-4775-b520-10bde5b7f404",
          resource: {
            resourceType: "OperationOutcome",
            issue: [
              {
                severity: "warning",
                code: "incomplete",
                diagnostics: "A backing imaging source is unavailable.",
              },
            ],
          },
          search: { mode: "outcome" },
        },
      ],
    });
    expect(studies).toHaveLength(1);
    expect(outcomes).toEqual([
      {
        severity: "warning",
        code: "incomplete",
        text: "A backing imaging source is unavailable.",
      },
    ]);
  });

  test("503 with Retry-After waits, then repeats the identical request", async () => {
    const urls = [];
    const waits = [];
    const fetchFn = async (url) => {
      urls.push(url);
      return urls.length === 1
        ? response({}, { status: 503, headers: { "retry-after": "30" } })
        : response({ resourceType: "Bundle", entry: [study("s1", "1.2.3")] });
    };
    const { studies } = await search(
      {},
      { fetchFn, sleep: async (ms) => waits.push(ms) }
    );
    expect(studies).toHaveLength(1);
    expect(waits).toEqual([30_000]);
    expect(urls[1]).toBe(urls[0]);
  });

  test("503 without Retry-After, or that never ends, is an error", async () => {
    await expect(
      search({}, { fetchFn: async () => response({}, { status: 503 }) })
    ).rejects.toThrow(/503/);
    await expect(
      search(
        {},
        {
          fetchFn: async () =>
            response({}, { status: 503, headers: { "retry-after": "1" } }),
          sleep: async () => {},
        }
      )
    ).rejects.toThrow(/503.*still not ready/s);
  });
});
