// test/patientAccess.test.js
//
// The patient-access orchestrator: flag validation (every miss names its
// flag), the --token --dry-run end-to-end against a mocked FHIR server
// (global fetch — no network), and the retrieval leg against injected
// DicomAccess fakes carrying the Bearer header.

import fs from "node:fs";
import { runPatientAccess } from "../src/commands/patientAccess.js";
import { runCli } from "../src/cli.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function capture() {
  const lines = [];
  return { lines, write: (text) => lines.push(text) };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const SMART_CONFIG = {
  authorization_endpoint: "https://ehr.example/authorize",
  token_endpoint: "https://ehr.example/token",
  capabilities: ["launch-standalone"],
  associated_endpoints: [
    {
      url: "https://img.example/fhir",
      capabilities: ["smart-imaging-access"],
    },
  ],
};

const BUNDLE = {
  resourceType: "Bundle",
  entry: [
    {
      resource: {
        resourceType: "ImagingStudy",
        id: "s1",
        description: "Upper Extremity",
        identifier: [{ system: "urn:dicom:uid", value: "urn:oid:1.2.3.4" }],
        endpoint: [{ reference: "#e" }],
        contained: [
          {
            resourceType: "Endpoint",
            id: "e",
            connectionType: { code: "dicom-wado-rs" },
            address: "https://img.example/wado/abc",
          },
        ],
      },
    },
    {
      fullUrl: "https://img.example/fhir/Endpoint/ep9",
      resource: {
        resourceType: "Endpoint",
        id: "ep9",
        connectionType: { code: "dicom-wado-rs" },
        address: "https://img.example/wado/xyz",
      },
    },
    {
      resource: {
        resourceType: "ImagingStudy",
        id: "s2",
        identifier: [{ system: "urn:dicom:uid", value: "urn:oid:5.6.7.8" }],
        endpoint: [{ reference: "Endpoint/ep9" }],
      },
    },
  ],
};

/** Route global fetch by substring; record every call. */
function mockGlobalFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    for (const [match, response] of routes) {
      if (url.includes(match)) {
        return response;
      }
    }
    throw new Error(`unrouted fetch: ${url}`);
  };
  return calls;
}

/**
 * A download leg that touches no network: it records what it was asked
 * for and reports one instance, as stored, per study.
 */
function fakeDownload(calls = [], result = {}) {
  return async ({ entry, token, directory, accept }) => {
    calls.push({
      studyInstanceUID: entry.studyInstanceUID,
      wadoBase: entry.wadoBase,
      token,
      accept,
      directory,
      directoryExisted: fs.existsSync(directory),
    });
    return {
      files: 1,
      expected: undefined,
      failed: [],
      widened: [],
      transferSyntaxes: { "1.2.840.10008.1.2.4.70": 1 },
      unreachableSeries: [],
      ...result,
    };
  };
}

async function run(values, overrides = {}) {
  const out = capture();
  const err = capture();
  const code = await runPatientAccess({
    values,
    stdout: out.write,
    stderr: err.write,
    download: fakeDownload(),
    ...overrides,
  });
  return { code, out: out.lines.join("\n"), err: err.lines.join("\n") };
}

describe("flag validation (exit 2, corrective, no network)", () => {
  const cases = [
    [{ "dry-run": true }, /--fhir-url.*--imaging-url/s],
    [{ "fhir-url": "https://x", token: "t", patient: "p" }, /--output/],
    [
      { "fhir-url": "https://x", token: "t", "dry-run": true },
      /--token.*--patient/s,
    ],
    [{ "fhir-url": "https://x", "dry-run": true }, /--client-id/],
    [{ "imaging-url": "https://img", "dry-run": true }, /--fhir-url.*--token/s],
    [
      {
        "fhir-url": "https://x",
        token: "t",
        patient: "p",
        "dry-run": true,
        format: "zip",
      },
      /--format/,
    ],
    [
      {
        "fhir-url": "https://x",
        "client-id": "c",
        "dry-run": true,
        "redirect-port": "not-a-port",
      },
      /--redirect-port|between 1 and 65535/,
    ],
    [
      {
        "fhir-url": "https://x",
        token: "t",
        patient: "p",
        "dry-run": true,
        "transfer-syntax": "jpeg",
      },
      /--transfer-syntax "jpeg".*as-stored, lossless, uncompressed/s,
    ],
  ];

  test.each(cases)("%j", async (values, pattern) => {
    const calls = mockGlobalFetch([]);
    const { code, err } = await run(values);
    expect(code).toBe(2);
    expect(err).toMatch(pattern);
    expect(calls).toHaveLength(0);
  });
});

describe("--token --dry-run end-to-end (mocked server)", () => {
  test("discovers the imaging endpoint, searches, lists, stops", async () => {
    const calls = mockGlobalFetch([
      ["/.well-known/smart-configuration", jsonResponse(SMART_CONFIG)],
      ["/ImagingStudy?", jsonResponse(BUNDLE)],
    ]);

    const { code, out } = await run({
      "fhir-url": "https://ehr.example/fhir/",
      token: "tok-123",
      patient: "p1",
      "dry-run": true,
    });

    expect(code).toBe(0);
    // discovery hit the clinical server, search hit the imaging server
    expect(calls[0].url).toBe(
      "https://ehr.example/fhir/.well-known/smart-configuration"
    );
    expect(calls[1].url).toMatch(
      /^https:\/\/img\.example\/fhir\/ImagingStudy\?patient=p1&/
    );
    expect(calls[1].url).toContain(
      `_include=${encodeURIComponent("ImagingStudy:endpoint")}`
    );
    expect(calls[1].options.headers.Authorization).toBe("Bearer tok-123");

    // both studies listed with both endpoint shapes resolved
    expect(out).toContain("2 studies for patient p1");
    expect(out).toMatch(/1\.2\.3\.4.*\[Upper Extremity\].*wado\/abc/);
    expect(out).toMatch(/5\.6\.7\.8.*wado\/xyz/);
    expect(out).toMatch(/dry run/);
  });

  test("--last-updated and --study-uid reach the query", async () => {
    const calls = mockGlobalFetch([
      ["/.well-known/smart-configuration", jsonResponse(SMART_CONFIG)],
      ["/ImagingStudy?", jsonResponse({ resourceType: "Bundle", entry: [] })],
    ]);
    const { code, out } = await run({
      "fhir-url": "https://ehr.example/fhir",
      token: "t",
      patient: "p1",
      "dry-run": true,
      "last-updated": "2026-01-01",
      "study-uid": "1.2.3.4",
    });
    expect(code).toBe(0);
    const query = new URL(calls[1].url).searchParams;
    expect(query.get("_lastUpdated")).toBe("gt2026-01-01");
    expect(query.get("identifier")).toBe("urn:dicom:uid|urn:oid:1.2.3.4");
    expect(out).toMatch(/0 studies/);
  });

  test("a server without smart-imaging-access says to pass --imaging-url", async () => {
    mockGlobalFetch([
      [
        "/.well-known/smart-configuration",
        jsonResponse({ capabilities: ["launch-standalone"] }),
      ],
    ]);
    const { code, err } = await run({
      "fhir-url": "https://ehr.example/fhir",
      token: "t",
      patient: "p1",
      "dry-run": true,
    });
    expect(code).toBe(1);
    expect(err).toMatch(/smart-imaging-access.*--imaging-url/s);
  });

  test("--imaging-url with --token skips discovery entirely", async () => {
    const calls = mockGlobalFetch([["/ImagingStudy?", jsonResponse(BUNDLE)]]);
    const { code } = await run({
      "imaging-url": "https://img.example/fhir",
      token: "t",
      patient: "p1",
      "dry-run": true,
    });
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("https://img.example/fhir/ImagingStudy?");
  });

  test("--study-uid narrows client-side when the server ignores identifier", async () => {
    // BUNDLE carries two studies — a server that ignores the identifier
    // parameter returns both; only the requested one may be listed.
    mockGlobalFetch([["/ImagingStudy?", jsonResponse(BUNDLE)]]);
    const { code, out } = await run({
      "imaging-url": "https://img.example/fhir",
      token: "t",
      patient: "p1",
      "study-uid": "5.6.7.8",
      "dry-run": true,
    });
    expect(code).toBe(0);
    expect(out).toContain("1 study for patient p1");
    expect(out).toContain("5.6.7.8");
    expect(out).not.toContain("1.2.3.4");
  });
});

describe("retrieval leg (injected DicomAccess fakes)", () => {
  function makeFakes() {
    const calls = { created: [], stored: [], queried: [] };
    const createAccess = async (url, options) => {
      calls.created.push({ url, options });
      if (options?.isDestination) {
        return {
          store: async (study, storeOptions) => {
            calls.stored.push({ study, storeOptions });
          },
        };
      }
      return {
        queryStudy: async (uid) => {
          calls.queried.push(uid);
          return { uid, childrenMap: new Map() };
        },
      };
    };
    return { calls, createAccess };
  }

  test("each study is downloaded from its own WADO base with the token, then stored from the local copy", async () => {
    mockGlobalFetch([["/ImagingStudy?", jsonResponse(BUNDLE)]]);
    const { calls, createAccess } = makeFakes();
    const downloads = [];
    const { code, out } = await run(
      {
        "imaging-url": "https://img.example/fhir",
        token: "tok-9",
        patient: "p1",
        output: "/tmp/pa-out",
      },
      { createAccess, download: fakeDownload(downloads) }
    );
    expect(code).toBe(0);
    expect(
      downloads.map(({ studyInstanceUID, wadoBase, token }) => ({
        studyInstanceUID,
        wadoBase,
        token,
      }))
    ).toEqual([
      {
        studyInstanceUID: "1.2.3.4",
        wadoBase: "https://img.example/wado/abc",
        token: "tok-9",
      },
      {
        studyInstanceUID: "5.6.7.8",
        wadoBase: "https://img.example/wado/xyz",
        token: "tok-9",
      },
    ]);
    // destination first, then one local source per study: the directory
    // the download went to, which is gone when the run ends
    expect(calls.created[0]).toEqual({
      url: "/tmp/pa-out",
      options: { scheme: "file", isDestination: true },
    });
    const sources = calls.created.slice(1);
    expect(sources.map((c) => c.url)).toEqual(
      downloads.map((d) => d.directory)
    );
    for (const { directory, directoryExisted } of downloads) {
      expect(directoryExisted).toBe(true);
      expect(fs.existsSync(directory)).toBe(false);
    }
    // the token never goes into the local source
    for (const source of sources) {
      expect(source.options).toEqual({ scheme: "file" });
    }
    expect(calls.queried).toEqual(["1.2.3.4", "5.6.7.8"]);
    // default format is the Static-DICOMweb tree
    expect(calls.stored[0].storeOptions.part10).toBe(false);
    expect(calls.stored[0].storeOptions.frames).toBe(true);
    expect(out).toMatch(
      /1 instance, as stored \(transfer syntax 1 × 1\.2\.840/
    );
    expect(out).toMatch(/2 studies retrieved to \/tmp\/pa-out \(dicomweb\)/);
  });

  test("a series the server refuses makes the run exit 1, after the rest is stored", async () => {
    mockGlobalFetch([["/ImagingStudy?", jsonResponse(BUNDLE)]]);
    const { calls, createAccess } = makeFakes();
    const { code, err } = await run(
      {
        "imaging-url": "https://img.example/fhir",
        token: "t",
        patient: "p1",
        output: "/tmp/pa-out",
      },
      {
        createAccess,
        download: fakeDownload([], {
          failed: [{ seriesUID: "1.2.3.4.1", status: 406 }],
        }),
      }
    );
    expect(code).toBe(1);
    expect(calls.stored).toHaveLength(2);
    expect(err).toMatch(/series 1\.2\.3\.4\.1 was not retrieved \(HTTP 406/);
    expect(err).toMatch(/2 of 2 studies came back incomplete/);
  });

  test("--transfer-syntax reaches the download as an Accept header, and the summary", async () => {
    mockGlobalFetch([["/ImagingStudy?", jsonResponse(BUNDLE)]]);
    const { createAccess } = makeFakes();
    const downloads = [];
    const { code, out, err } = await run(
      {
        "imaging-url": "https://img.example/fhir",
        token: "t",
        patient: "p1",
        output: "/tmp/pa-out",
        "transfer-syntax": "lossless",
      },
      {
        createAccess,
        download: fakeDownload(downloads, {
          files: 3,
          widened: [{ seriesUID: "1.2.3.4.1", sopInstanceUID: "1.2.3.4.1.1" }],
          transferSyntaxes: {
            "1.2.840.10008.1.2.4.90": 1,
            "1.2.840.10008.1.2.4.50": 1,
            "not stated": 1,
          },
        }),
      }
    );
    expect(code).toBe(0);
    expect(downloads[0].accept).toMatch(
      /transfer-syntax=1\.2\.840\.10008\.1\.2\.4\.90; q=1\.0, .*1\.2\.840\.10008\.1\.2\.1; q=0\.5$/
    );
    expect(out).toMatch(/3 instances, asked for lossless \(transfer syntax /);
    expect(err).toMatch(
      /1 of the 3 instances of 1\.2\.3\.4 came as stored.*not in a transfer syntax that was asked for/s
    );
    expect(err).toMatch(/1 instance of 1\.2\.3\.4 .*can be lossy/s);
    expect(err).toMatch(
      /did not state the transfer syntax of 1 instance of 1\.2\.3\.4/
    );
  });

  test("the default asks for each instance as stored", async () => {
    mockGlobalFetch([["/ImagingStudy?", jsonResponse(BUNDLE)]]);
    const { createAccess } = makeFakes();
    const downloads = [];
    const { code, err } = await run(
      {
        "imaging-url": "https://img.example/fhir",
        token: "t",
        patient: "p1",
        output: "/tmp/pa-out",
      },
      { createAccess, download: fakeDownload(downloads) }
    );
    expect(code).toBe(0);
    expect(downloads[0].accept).toBe(
      'multipart/related; type="application/dicom"; transfer-syntax=*'
    );
    expect(err).toBe("");
  });

  test("--format part10 flips the store preset", async () => {
    mockGlobalFetch([["/ImagingStudy?", jsonResponse(BUNDLE)]]);
    const { calls, createAccess } = makeFakes();
    const { code } = await run(
      {
        "imaging-url": "https://img.example/fhir",
        token: "t",
        patient: "p1",
        output: "/tmp/pa-out",
        format: "part10",
      },
      { createAccess }
    );
    expect(code).toBe(0);
    expect(calls.stored[0].storeOptions.part10).toBe(true);
    expect(calls.stored[0].storeOptions.frames).toBe(false);
  });

  test("a search failure surfaces as a corrective error, exit 1", async () => {
    mockGlobalFetch([["/ImagingStudy?", jsonResponse({}, 500)]]);
    const { createAccess } = makeFakes();
    const { code, err } = await run(
      {
        "imaging-url": "https://img.example/fhir",
        token: "t",
        patient: "p1",
        output: "/tmp/pa-out",
      },
      { createAccess }
    );
    expect(code).toBe(1);
    expect(err).toMatch(/500.*--imaging-url/s);
  });
});

describe("cli wiring", () => {
  test("patient-access is routed with its flags parsed", async () => {
    mockGlobalFetch([["/ImagingStudy?", jsonResponse(BUNDLE)]]);
    const out = capture();
    const err = capture();
    const code = await runCli({
      dcmjs: {},
      argv: [
        "patient-access",
        "--imaging-url",
        "https://img.example/fhir",
        "--token",
        "t",
        "--patient",
        "p1",
        "--transfer-syntax",
        "uncompressed",
        "--dry-run",
      ],
      stdout: out.write,
      stderr: err.write,
    });
    expect(code).toBe(0);
    expect(out.lines.join("\n")).toMatch(/dry run/);
  });

  test("patient-access --help prints usage", async () => {
    const out = capture();
    const code = await runCli({
      dcmjs: {},
      argv: ["patient-access", "--help"],
      stdout: out.write,
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(out.lines.join("\n")).toMatch(/SMART/);
    expect(out.lines.join("\n")).toMatch(/--paste-code/);
    expect(out.lines.join("\n")).toMatch(/--transfer-syntax/);
  });
});

describe("endpoint policy (the token only goes where it belongs)", () => {
  function bundleWithEndpoint(address) {
    return {
      resourceType: "Bundle",
      entry: [
        {
          resource: {
            resourceType: "ImagingStudy",
            id: "s1",
            identifier: [{ system: "urn:dicom:uid", value: "urn:oid:1.2.3" }],
            endpoint: [{ reference: "#e" }],
            contained: [
              {
                resourceType: "Endpoint",
                id: "e",
                connectionType: { code: "dicom-wado-rs" },
                address,
              },
            ],
          },
        },
      ],
    };
  }

  function makeFakes() {
    const calls = { created: [] };
    const createAccess = async (url, options) => {
      calls.created.push({ url, options });
      return options?.isDestination
        ? { store: async () => {} }
        : { queryStudy: async (uid) => ({ uid, childrenMap: new Map() }) };
    };
    return { calls, createAccess };
  }

  const baseValues = {
    "imaging-url": "https://img.example/fhir",
    token: "tok",
    patient: "p1",
    output: "/tmp/pa-out",
  };

  test("an http imaging server from discovery is refused before the search", async () => {
    const calls = mockGlobalFetch([
      [
        "/.well-known/smart-configuration",
        jsonResponse({
          ...SMART_CONFIG,
          associated_endpoints: [
            {
              url: "http://img.example/fhir",
              capabilities: ["smart-imaging-access"],
            },
          ],
        }),
      ],
    ]);
    const { code, err } = await run({
      "fhir-url": "https://ehr.example/fhir",
      token: "tok",
      patient: "p1",
      "dry-run": true,
    });
    expect(code).toBe(1);
    expect(err).toMatch(/discovered imaging server .* not https/);
    expect(calls.some((c) => c.url.includes("/ImagingStudy"))).toBe(false);
  });

  test("an http token_endpoint is refused before authorization starts", async () => {
    mockGlobalFetch([
      [
        "/.well-known/smart-configuration",
        jsonResponse({
          ...SMART_CONFIG,
          token_endpoint: "http://ehr.example/token",
        }),
      ],
    ]);
    let opened = false;
    const { code, err } = await run(
      {
        "fhir-url": "https://ehr.example/fhir",
        "client-id": "app",
        "dry-run": true,
      },
      { openBrowser: () => (opened = true) }
    );
    expect(code).toBe(1);
    expect(err).toMatch(/token_endpoint .* not https/);
    expect(opened).toBe(false);
  });

  test("an http endpoint is refused before any retrieval", async () => {
    mockGlobalFetch([
      [
        "/ImagingStudy?",
        jsonResponse(bundleWithEndpoint("http://img.example/wado")),
      ],
    ]);
    const { calls, createAccess } = makeFakes();
    const { code, err } = await run(baseValues, { createAccess });
    expect(code).toBe(1);
    expect(err).toMatch(/not https.*clear text/s);
    expect(calls.created).toHaveLength(0);
  });

  test("a cross-origin endpoint is refused, naming the flag", async () => {
    mockGlobalFetch([
      [
        "/ImagingStudy?",
        jsonResponse(bundleWithEndpoint("https://evil.example/wado")),
      ],
    ]);
    const { calls, createAccess } = makeFakes();
    const { code, err } = await run(baseValues, { createAccess });
    expect(code).toBe(1);
    expect(err).toMatch(/different origin.*--allow-cross-origin-endpoints/s);
    expect(calls.created).toHaveLength(0);
  });

  test("--allow-cross-origin-endpoints proceeds with a warning", async () => {
    mockGlobalFetch([
      [
        "/ImagingStudy?",
        jsonResponse(bundleWithEndpoint("https://other.example/wado")),
      ],
    ]);
    const { calls, createAccess } = makeFakes();
    const { code, err } = await run(
      { ...baseValues, "allow-cross-origin-endpoints": true },
      { createAccess }
    );
    expect(code).toBe(0);
    expect(err).toMatch(
      /warning: sending the access token to the cross-origin endpoint https:\/\/other\.example/
    );
    expect(calls.created.length).toBeGreaterThan(0);
  });

  test("an http loopback endpoint is allowed (local dev servers)", async () => {
    mockGlobalFetch([
      [
        "/ImagingStudy?",
        jsonResponse(bundleWithEndpoint("http://127.0.0.1:5000/wado")),
      ],
    ]);
    const { createAccess } = makeFakes();
    const { code, err } = await run(
      { ...baseValues, "allow-cross-origin-endpoints": true },
      { createAccess }
    );
    expect(code).toBe(0);
    expect(err).not.toMatch(/not https/);
  });
});

describe("SMART Imaging Access dec-10 draft (several endpoints, Patient namespaces)", () => {
  const CLINICAL = "https://clinical.example.org/fhir";
  const FACADE = "https://imaging.example.org/fhir";
  const RIS = "https://ris.example.org/fhir";
  const WADO = {
    system: "http://terminology.hl7.org/CodeSystem/endpoint-connection-type",
    code: "dicom-wado-rs",
  };
  const CONFIG = {
    authorization_endpoint: "https://clinical.example.org/authorize",
    token_endpoint: "https://clinical.example.org/token",
    grant_types_supported: ["authorization_code"],
    capabilities: ["launch-standalone"],
    associated_endpoints: [
      {
        url: FACADE,
        capabilities: ["smart-imaging-access"],
        patient_reference_base: CLINICAL,
      },
      { url: RIS, capabilities: ["smart-imaging-access"] },
    ],
  };
  const study = (id, uid, extra = {}) => ({
    resource: {
      resourceType: "ImagingStudy",
      id,
      status: "available",
      identifier: [{ system: "urn:dicom:uid", value: `urn:oid:${uid}` }],
      ...extra,
    },
  });
  const withEndpoint = {
    endpoint: [{ reference: "#e" }],
    contained: [
      {
        resourceType: "Endpoint",
        id: "e",
        connectionType: WADO,
        address: "https://imaging.example.org/dicom-web",
      },
    ],
  };
  const FACADE_BUNDLE = {
    resourceType: "Bundle",
    entry: [
      study("a", "1.2.3", {
        ...withEndpoint,
        identifier: [
          { system: "urn:dicom:uid", value: "urn:oid:1.2.3" },
          {
            type: {
              coding: [
                {
                  system: "http://terminology.hl7.org/CodeSystem/v2-0203",
                  code: "ACSN",
                },
              ],
            },
            value: "ACC-42",
          },
        ],
      }),
      {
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
  };
  const RIS_BUNDLE = {
    resourceType: "Bundle",
    entry: [
      // the same study as the facade returns, and one with no Endpoint
      study("x", "1.2.3", withEndpoint),
      study("y", "7.8.9"),
    ],
  };
  const routes = [
    ["/.well-known/smart-configuration", jsonResponse(CONFIG)],
    [`${FACADE}/ImagingStudy`, jsonResponse(FACADE_BUNDLE)],
    [`${RIS}/ImagingStudy`, jsonResponse(RIS_BUNDLE)],
  ];
  const searchOf = (calls, base) =>
    new URL(calls.find((c) => c.url.startsWith(`${base}/ImagingStudy`)).url)
      .searchParams;

  /** Runs the App Launch leg with a token response of the test. */
  async function launch(tokenResponse, values = {}) {
    const calls = mockGlobalFetch([
      ...routes,
      ["/token", jsonResponse({ access_token: "tok", ...tokenResponse })],
    ]);
    let authUrl;
    const result = await run(
      {
        "fhir-url": CLINICAL,
        "client-id": "app",
        "dry-run": true,
        ...values,
      },
      {
        openBrowser: (url) => {
          authUrl = new URL(url);
        },
        listen: async () => ({
          code: "c1",
          state: authUrl.searchParams.get("state"),
        }),
      }
    );
    return { ...result, calls, authUrl };
  }

  test("App Launch asks for the patient context and ImagingStudy by default", async () => {
    const { authUrl } = await launch({ patient: "123" });
    expect(authUrl.searchParams.get("scope")).toBe(
      "launch/patient patient/ImagingStudy.rs"
    );
    const custom = await launch({ patient: "123" }, { scope: "patient/*.rs" });
    expect(custom.authUrl.searchParams.get("scope")).toBe("patient/*.rs");
  });

  test("a granted scope that does not cover ImagingStudy is warned of", async () => {
    const granted = (scope) =>
      launch({
        patient: "123",
        scope,
        authorization_details: [
          { type: "smart_on_fhir", locations: [RIS], patient: "987" },
        ],
      });
    expect(
      (await granted("launch/patient patient/ImagingStudy.rs")).err
    ).not.toMatch(/granted/);
    expect((await granted(undefined)).err).not.toMatch(/granted/);
    expect(
      (await granted("launch/patient patient/ImagingStudy.s")).err
    ).toMatch(
      /granted the scope "launch\/patient patient\/ImagingStudy\.s".*not.*read.*retrieval.*--scope/s
    );
    expect((await granted("launch/patient openid")).err).toMatch(
      /granted the scope "launch\/patient openid".*not.*search.*--scope/s
    );
  });

  test("--accession narrows client-side when the server ignores identifier", async () => {
    mockGlobalFetch(routes);
    const hit = await run({
      "imaging-url": RIS,
      token: "tok",
      patient: "987",
      accession: "ACC-42",
      "dry-run": true,
    });
    // RIS_BUNDLE answers with both its studies whatever the query says,
    // and neither carries ACC-42
    expect(hit.code).toBe(0);
    expect(hit.out).toMatch(/0 studies/);
    mockGlobalFetch(routes);
    const facade = await run({
      "imaging-url": FACADE,
      token: "tok",
      patient: `${CLINICAL}/Patient/123`,
      accession: "ACC-42",
      "dry-run": true,
    });
    expect(facade.out).toMatch(/1 study/);
    expect(facade.out).toMatch(/accession=ACC-42/);
  });

  test("each endpoint is searched with the Patient the grant names for it", async () => {
    const { code, out, err, calls } = await launch({
      patient: "123",
      authorization_details: [
        {
          type: "smart_on_fhir",
          locations: [FACADE],
          patient: `${CLINICAL}/Patient/123`,
        },
        { type: "smart_on_fhir", locations: [RIS], patient: "987" },
      ],
    });
    expect(err).toMatch(/incomplete.*backing imaging source/);
    expect(code).toBe(0);
    expect(searchOf(calls, FACADE).get("patient")).toBe(
      `${CLINICAL}/Patient/123`
    );
    expect(searchOf(calls, RIS).get("patient")).toBe("987");
    // 1.2.3 comes from both endpoints and is listed once
    expect(out).toMatch(/2 studies/);
    expect(out.match(/1\.2\.3 /g)).toHaveLength(1);
    expect(out).toMatch(
      /1\.2\.3 +accession=ACC-42 +endpoint=https:\/\/imaging/
    );
    expect(out).toMatch(/7\.8\.9 +not retrievable \(no WADO-RS endpoint\)/);
  });

  test("without a binding, the launch id is not sent to a server with its own Patient records", async () => {
    const { code, out, err, calls } = await launch({ patient: "123" });
    expect(code).toBe(0);
    // anchored to the authorized server: the launch Patient's own URL,
    // with a warning that the grant did not name it
    expect(searchOf(calls, FACADE).get("patient")).toBe(
      `${CLINICAL}/Patient/123`
    );
    expect(err).toMatch(
      /imaging\.example\.org\/fhir.*names no Patient.*launch patient/s
    );
    // its own Patient records and no binding: no request at all
    expect(calls.some((c) => c.url.startsWith(`${RIS}/ImagingStudy`))).toBe(
      false
    );
    expect(err).toMatch(
      /skipped an imaging endpoint.*names no Patient for https:\/\/ris\.example\.org\/fhir.*--patient/s
    );
    expect(out).toMatch(/1 study/);
  });

  test("an anchored server that refuses the unnamed launch Patient is skipped", async () => {
    const calls = mockGlobalFetch([
      routes[0],
      [`${FACADE}/ImagingStudy`, jsonResponse({}, 403)],
      [
        "/token",
        jsonResponse({
          access_token: "tok",
          patient: "123",
          authorization_details: [
            { type: "smart_on_fhir", locations: [RIS], patient: "987" },
          ],
        }),
      ],
      routes[2],
    ]);
    let authUrl;
    const { code, out, err } = await run(
      { "fhir-url": CLINICAL, "client-id": "app", "dry-run": true },
      {
        openBrowser: (url) => {
          authUrl = new URL(url);
        },
        listen: async () => ({
          code: "c1",
          state: authUrl.searchParams.get("state"),
        }),
      }
    );
    expect(code).toBe(0);
    expect(searchOf(calls, RIS).get("patient")).toBe("987");
    expect(err).toMatch(
      /skipped an imaging endpoint.*imaging\.example\.org.*403/s
    );
    expect(out).toMatch(/2 studies/);
  });

  test("when the grant names a Patient for no endpoint, the run fails and says what to pass", async () => {
    const calls = mockGlobalFetch([
      [
        "/.well-known/smart-configuration",
        jsonResponse({
          ...CONFIG,
          associated_endpoints: [CONFIG.associated_endpoints[1]],
        }),
      ],
      ["/token", jsonResponse({ access_token: "tok", patient: "123" })],
    ]);
    let authUrl;
    const { code, err } = await run(
      { "fhir-url": CLINICAL, "client-id": "app", "dry-run": true },
      {
        openBrowser: (url) => {
          authUrl = new URL(url);
        },
        listen: async () => ({
          code: "c1",
          state: authUrl.searchParams.get("state"),
        }),
      }
    );
    expect(code).toBe(1);
    expect(calls.some((c) => c.url.includes("/ImagingStudy"))).toBe(false);
    expect(err).toMatch(/names no Patient for https:\/\/ris.*--patient/s);
  });

  test("a bare --patient id is not sent to a server with its own Patient records", async () => {
    const calls = mockGlobalFetch(routes);
    const { code, err } = await run({
      "fhir-url": CLINICAL,
      token: "tok",
      patient: "123",
      accession: "ACC-42",
      "dry-run": true,
    });
    expect(code).toBe(0);
    expect(searchOf(calls, FACADE).get("patient")).toBe(
      `${CLINICAL}/Patient/123`
    );
    expect(searchOf(calls, FACADE).get("identifier")).toBe("ACC-42");
    expect(calls.some((c) => c.url.startsWith(`${RIS}/ImagingStudy`))).toBe(
      false
    );
    expect(err).toMatch(/ris\.example\.org.*--imaging-url/s);
  });

  test("--imaging-url with --patient searches that server with its own id", async () => {
    const calls = mockGlobalFetch(routes);
    const { code } = await run({
      "fhir-url": CLINICAL,
      "imaging-url": RIS,
      token: "tok",
      patient: "987",
      "dry-run": true,
    });
    expect(code).toBe(0);
    expect(searchOf(calls, RIS).get("patient")).toBe("987");
  });

  test("a study with no WADO-RS endpoint is listed and not retrieved", async () => {
    mockGlobalFetch(routes);
    const stored = [];
    const { code, out } = await run(
      {
        "imaging-url": RIS,
        token: "tok",
        patient: "987",
        output: "/tmp/out",
        "allow-cross-origin-endpoints": true,
      },
      {
        createAccess: async (url) => ({
          queryStudy: async (uid) => ({ studyUID: uid, from: url }),
          store: async (srcStudy) => stored.push(srcStudy.studyUID),
        }),
      }
    );
    expect(code).toBe(0);
    expect(stored).toEqual(["1.2.3"]);
    expect(out).toMatch(/1 study retrieved/);
  });

  test("a server that does not offer authorization_code stops before the browser opens", async () => {
    mockGlobalFetch([
      [
        "/.well-known/smart-configuration",
        jsonResponse({
          ...CONFIG,
          grant_types_supported: ["client_credentials"],
        }),
      ],
    ]);
    let opened = false;
    const { code, err } = await run(
      { "fhir-url": CLINICAL, "client-id": "app", "dry-run": true },
      {
        openBrowser: () => {
          opened = true;
        },
      }
    );
    expect(code).toBe(1);
    expect(opened).toBe(false);
    expect(err).toMatch(/authorization_code.*grant_types_supported/s);
  });
});
