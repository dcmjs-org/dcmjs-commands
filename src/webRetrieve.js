import https from "https";
import http from "http";
import zlib from "zlib";

const DEFAULT_TIMEOUT_MS = 30000;

export function httprequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const isHttps = urlObj.protocol === "https:";
    const httpType = isHttps ? https : http;

    const headers = { Accept: "application/dicom+json, application/json" };
    const req = httpType.request(urlObj, { headers }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        return reject(
          new Error(`Request to ${url} failed: statusCode=${res.statusCode}`)
        );
      }
      const body = [];
      res.on("data", function (chunk) {
        body.push(chunk);
      });
      res.on("end", function () {
        const contentEncoding = res.headers["content-encoding"];
        const contentType = res.headers["content-type"] || "";
        const isMultipart = contentType.startsWith("multipart/related");

        try {
          const buf = Buffer.concat(body);
          const uncompressed =
            contentEncoding === "gzip" ? zlib.gunzipSync(buf) : buf;

          // application/json, application/dicom+json, or any other +json type
          const isJson = /^[^;]*[/+]json\s*(;|$)/i.test(contentType);
          if (isMultipart) {
            resolve({ multipart: true, buffer: uncompressed, contentType });
          } else if (
            res.statusCode === 204 ||
            (isJson && !uncompressed.length)
          ) {
            // the DicomWebFetch.json rule: no content is an empty result
            resolve([]);
          } else if (isJson) {
            let json;
            try {
              json = JSON.parse(uncompressed.toString());
            } catch (e) {
              throw new Error(`Invalid JSON from ${url}: ${e.message}`);
            }
            resolve(json);
          } else {
            uncompressed.contentType = contentType;
            resolve(uncompressed);
          }
        } catch (e) {
          reject(e);
        }
      });
    });
    req.setTimeout(options.timeout ?? DEFAULT_TIMEOUT_MS, () => {
      req.destroy(new Error(`Request to ${url} timed out`));
    });
    req.on("error", (e) => {
      reject(e instanceof Error ? e : new Error(String(e)));
    });
    // send the request
    req.end();
  });
}
