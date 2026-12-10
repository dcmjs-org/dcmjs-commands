// test/smartRedirect.test.js
//
// SMART Imaging Access: the client "SHALL NOT send the token ... across
// cross-origin redirects". Two real loopback servers stand for an imaging
// server and another origin that it redirects to. The token reaches the
// first, and never the second, for the ImagingStudy search and for
// WADO-RS retrieval.

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { searchImagingStudies } from "../src/smart/imagingStudy.js";
import { downloadStudy } from "../src/smart/retrieve.js";

function listen(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push({ url: req.url, authorization: req.headers.authorization });
      handler(req, res);
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({
        seen,
        origin: `http://127.0.0.1:${server.address().port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

let elsewhere;
let imaging;
let directory;
beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "smart-redirect-"));
  elsewhere = await listen((req, res) => {
    if (req.url.startsWith("/fhir/")) {
      res.writeHead(200, { "content-type": "application/fhir+json" });
      res.end(JSON.stringify({ resourceType: "Bundle", entry: [] }));
      return;
    }
    res.writeHead(200, {
      "content-type": 'multipart/related; type="application/dicom"; boundary=b',
    });
    res.end(
      "--b\r\nContent-Type: application/dicom; transfer-syntax=1.2.840.10008.1.2.1\r\n\r\nAAAA\r\n--b--\r\n"
    );
  });
  imaging = await listen((req, res) => {
    res.writeHead(302, { location: `${elsewhere.origin}${req.url}` });
    res.end();
  });
});
afterEach(async () => {
  await imaging.close();
  await elsewhere.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

test("the ImagingStudy search does not carry the token across a cross-origin redirect", async () => {
  await searchImagingStudies({
    imagingBase: `${imaging.origin}/fhir`,
    token: "secret",
    patient: "p1",
  });
  expect(imaging.seen).toHaveLength(1);
  expect(imaging.seen[0].authorization).toBe("Bearer secret");
  expect(elsewhere.seen).toHaveLength(1);
  expect(elsewhere.seen[0].authorization).toBeUndefined();
});

test("WADO-RS retrieval does not carry the token across a cross-origin redirect", async () => {
  const result = await downloadStudy({
    entry: {
      studyInstanceUID: "1.2.3",
      wadoBase: `${imaging.origin}/wado`,
      seriesWadoBases: new Map(),
      study: { status: "available" },
    },
    token: "secret",
    directory,
  });
  expect(imaging.seen[0].authorization).toBe("Bearer secret");
  expect(elsewhere.seen).toHaveLength(1);
  expect(elsewhere.seen[0].authorization).toBeUndefined();
  // a storage redirect that needs no token still delivers the study
  expect(result.files).toBe(1);
});
