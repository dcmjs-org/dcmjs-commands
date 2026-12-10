// test/smartRetrieve.test.js
//
// The retrieval leg of SMART Imaging Access: WADO-RS requests built from
// the ImagingStudy (its series, its instances, its Endpoints), each
// instance asked for as the server stores it. No QIDO-RS, no frames and
// no metadata requests: the token does not cover the first, and a server
// need not offer the others. Global fetch is mocked — no network.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { downloadStudy, retrievalPlan } from "../src/smart/retrieve.js";

const realFetch = globalThis.fetch;
let directory;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "smart-retrieve-"));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(directory, { recursive: true, force: true });
});

const BASE = "https://pacs.example.org/wado/signed-context";
const OTHER = "https://archive.example.org/dicom-web";

const entry = (extra = {}) => ({
  studyInstanceUID: "1.2.3",
  wadoBase: BASE,
  seriesWadoBases: new Map(),
  study: {
    resourceType: "ImagingStudy",
    status: "available",
    series: [
      {
        uid: "1.2.3.1",
        instance: [{ uid: "1.2.3.1.1" }, { uid: "1.2.3.1.2" }],
      },
      { uid: "1.2.3.2", instance: [{ uid: "1.2.3.2.1" }] },
    ],
  },
  ...extra,
});

/** A multipart/related response with one application/dicom part per body. */
function multipart(bodies, transferSyntax = "1.2.840.10008.1.2.4.70") {
  const chunks = [];
  for (const body of bodies) {
    chunks.push(
      Buffer.from(
        `--b\r\nContent-Type: application/dicom; transfer-syntax=${transferSyntax}\r\n\r\n`
      ),
      Buffer.from(body),
      Buffer.from("\r\n")
    );
  }
  chunks.push(Buffer.from("--b--\r\n"));
  return new Response(Buffer.concat(chunks), {
    status: 200,
    headers: {
      "content-type": 'multipart/related; type="application/dicom"; boundary=b',
    },
  });
}

const status = (code, headers = {}) =>
  new Response(null, { status: code, headers });

/** Routes global fetch by a function of the URL; records every call. */
function mockFetch(answer) {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return answer(String(url), calls.length);
  };
  return calls;
}

const savedFiles = () =>
  fs
    .readdirSync(directory)
    .sort()
    .map((name) => fs.readFileSync(path.join(directory, name)).toString());

describe("retrievalPlan", () => {
  test("one request per released series, at the series Endpoint when it has one", () => {
    const plan = retrievalPlan(
      entry({ seriesWadoBases: new Map([["1.2.3.2", OTHER]]) })
    );
    expect(plan.requests).toEqual([
      {
        wadoBase: BASE,
        seriesUID: "1.2.3.1",
        instanceUIDs: ["1.2.3.1.1", "1.2.3.1.2"],
      },
      { wadoBase: OTHER, seriesUID: "1.2.3.2", instanceUIDs: ["1.2.3.2.1"] },
    ]);
    expect(plan.expectedInstances).toBe(3);
    expect(plan.unreachableSeries).toEqual([]);
  });

  test("series-level Endpoints alone are enough", () => {
    const plan = retrievalPlan(
      entry({
        wadoBase: undefined,
        seriesWadoBases: new Map([["1.2.3.1", OTHER]]),
      })
    );
    expect(plan.requests.map((r) => r.seriesUID)).toEqual(["1.2.3.1"]);
    expect(plan.unreachableSeries).toEqual(["1.2.3.2"]);
  });

  test("a study that lists no series is asked for whole", () => {
    const plan = retrievalPlan(entry({ study: { status: "available" } }));
    expect(plan.requests).toEqual([{ wadoBase: BASE, instanceUIDs: [] }]);
    expect(plan.expectedInstances).toBeUndefined();
  });

  test("no WADO-RS Endpoint, or entered in error, gives nothing to ask for", () => {
    expect(retrievalPlan(entry({ wadoBase: undefined })).requests).toHaveLength(
      0
    );
    expect(
      retrievalPlan(
        entry({ study: { ...entry().study, status: "entered-in-error" } })
      ).requests
    ).toHaveLength(0);
  });
});

describe("downloadStudy", () => {
  test("asks each series as stored, under the Endpoint address, with the token", async () => {
    const calls = mockFetch((url) =>
      url.endsWith("/series/1.2.3.1")
        ? multipart(["AAAA", "BBBB"])
        : multipart(["CCCC"], "1.2.840.10008.1.2.1")
    );
    const result = await downloadStudy({
      entry: entry(),
      token: "tok",
      directory,
    });
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/studies/1.2.3/series/1.2.3.1`,
      `${BASE}/studies/1.2.3/series/1.2.3.2`,
    ]);
    for (const call of calls) {
      expect(call.options.headers.Authorization).toBe("Bearer tok");
      expect(call.options.headers.Accept).toBe(
        'multipart/related; type="application/dicom"; transfer-syntax=*'
      );
    }
    // the bytes of each part, exactly as the server sent them
    expect(savedFiles()).toEqual(["AAAA", "BBBB", "CCCC"]);
    expect(result).toMatchObject({ files: 3, expected: 3, failed: [] });
    expect(result.transferSyntaxes).toEqual({
      "1.2.840.10008.1.2.4.70": 2,
      "1.2.840.10008.1.2.1": 1,
    });
  });

  test("503 with Retry-After waits, then repeats the identical request", async () => {
    const waits = [];
    const calls = mockFetch((url, n) =>
      n === 1 ? status(503, { "retry-after": "7" }) : multipart(["AAAA"])
    );
    const result = await downloadStudy({
      entry: entry({
        study: {
          series: [{ uid: "1.2.3.1", instance: [{ uid: "1.2.3.1.1" }] }],
        },
      }),
      token: "tok",
      directory,
      sleep: async (ms) => waits.push(ms),
    });
    expect(waits).toEqual([7000]);
    expect(calls[1].url).toBe(calls[0].url);
    expect(result.files).toBe(1);
  });

  test("406 for a series falls back to its instances, one by one", async () => {
    const calls = mockFetch((url) => {
      if (url.endsWith("/series/1.2.3.1")) return status(406);
      if (url.endsWith("/instances/1.2.3.1.2")) return status(406);
      return multipart(["X"]);
    });
    const result = await downloadStudy({
      entry: entry(),
      token: "tok",
      directory,
    });
    expect(
      calls.map((c) => c.url.replace(`${BASE}/studies/1.2.3`, ""))
    ).toEqual([
      "/series/1.2.3.1",
      "/series/1.2.3.1/instances/1.2.3.1.1",
      "/series/1.2.3.1/instances/1.2.3.1.2",
      "/series/1.2.3.2",
    ]);
    expect(result.files).toBe(2);
    expect(result.failed).toEqual([
      { seriesUID: "1.2.3.1", sopInstanceUID: "1.2.3.1.2", status: 406 },
    ]);
  });

  test("more or fewer instances than the ImagingStudy lists is not a failure", async () => {
    mockFetch((url) =>
      url.endsWith("/series/1.2.3.1")
        ? multipart(["A"])
        : multipart(["B", "C", "D"])
    );
    const result = await downloadStudy({
      entry: entry(),
      token: "tok",
      directory,
    });
    expect(result).toMatchObject({ files: 4, expected: 3, failed: [] });
  });

  test("sends the Accept header it is given", async () => {
    const accept =
      'multipart/related; type="application/dicom"; transfer-syntax=1.2.840.10008.1.2.1';
    const calls = mockFetch(() => multipart(["A"], "1.2.840.10008.1.2.1"));
    const result = await downloadStudy({
      entry: entry(),
      token: "tok",
      directory,
      accept,
    });
    expect(calls.map((c) => c.options.headers.Accept)).toEqual([
      accept,
      accept,
    ]);
    expect(result.widened).toEqual([]);
  });

  test("406 for an instance in the syntaxes asked for is asked again as stored", async () => {
    const accept =
      'multipart/related; type="application/dicom"; transfer-syntax=1.2.840.10008.1.2.1';
    const calls = mockFetch((url, n) => {
      const wide = calls[n - 1].options.headers.Accept.endsWith("=*");
      if (url.endsWith("/series/1.2.3.1")) return status(406);
      if (url.endsWith("/instances/1.2.3.1.1")) {
        return wide ? multipart(["W"], "1.2.840.10008.1.2.4.50") : status(406);
      }
      // 1.2.3.1.2 cannot be sent at all
      if (url.endsWith("/instances/1.2.3.1.2")) return status(406);
      return multipart(["X"], "1.2.840.10008.1.2.1");
    });
    const result = await downloadStudy({
      entry: entry(),
      token: "tok",
      directory,
      accept,
    });
    expect(
      calls.map((c) => [
        c.url.replace(`${BASE}/studies/1.2.3`, ""),
        c.options.headers.Accept.endsWith("=*") ? "*" : "asked",
      ])
    ).toEqual([
      ["/series/1.2.3.1", "asked"],
      ["/series/1.2.3.1/instances/1.2.3.1.1", "asked"],
      ["/series/1.2.3.1/instances/1.2.3.1.1", "*"],
      ["/series/1.2.3.1/instances/1.2.3.1.2", "asked"],
      ["/series/1.2.3.1/instances/1.2.3.1.2", "*"],
      ["/series/1.2.3.2", "asked"],
    ]);
    expect(result.files).toBe(2);
    expect(result.widened).toEqual([
      { seriesUID: "1.2.3.1", sopInstanceUID: "1.2.3.1.1" },
    ]);
    expect(result.failed).toEqual([
      { seriesUID: "1.2.3.1", sopInstanceUID: "1.2.3.1.2", status: 406 },
    ]);
  });

  test("406 for a study that lists no series is asked again as stored", async () => {
    const accept =
      'multipart/related; type="application/dicom"; transfer-syntax=1.2.840.10008.1.2.1';
    const calls = mockFetch((url, n) =>
      n === 1 ? status(406) : multipart(["A", "B"], "1.2.840.10008.1.2.4.90")
    );
    const result = await downloadStudy({
      entry: entry({ study: { status: "available" } }),
      token: "tok",
      directory,
      accept,
    });
    expect(calls.map((c) => c.url)).toEqual([
      `${BASE}/studies/1.2.3`,
      `${BASE}/studies/1.2.3`,
    ]);
    expect(calls[1].options.headers.Accept).toMatch(/transfer-syntax=\*$/);
    expect(result.files).toBe(2);
    expect(result.widened).toEqual([{}]);
    expect(result.failed).toEqual([]);
  });

  test("as stored has nothing wider to ask for: a 406 is not repeated", async () => {
    const calls = mockFetch(() => status(406));
    const result = await downloadStudy({
      entry: entry({ study: { status: "available" } }),
      token: "tok",
      directory,
    });
    expect(calls).toHaveLength(1);
    expect(result.failed).toEqual([{ status: 406 }]);
  });

  test("a refused series is recorded and the other series still come", async () => {
    mockFetch((url) =>
      url.endsWith("/series/1.2.3.1") ? status(403) : multipart(["C"])
    );
    const result = await downloadStudy({
      entry: entry(),
      token: "tok",
      directory,
    });
    expect(result.files).toBe(1);
    expect(result.failed).toEqual([{ seriesUID: "1.2.3.1", status: 403 }]);
  });
});
