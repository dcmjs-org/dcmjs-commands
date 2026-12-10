# dcmjs-commands

Command-line tools, built on [dcmjs](https://github.com/awatson1978/dcmjs),
for working with medical imaging files — DICOM on disk (_Part 10_ files,
the `.dcm` format scanners and PACS systems produce) and DICOM on the web
(_DICOMweb_, the JSON-and-HTTP API for the same data).

What you can do with them:

- **Inspect and check**: dump any file's contents, validate whole
  directory trees, emit standard DICOM JSON.
- **Convert**: DICOM to and from JSON, FHIR, and PDF; rebuild real DICOM
  instances from PNG/JPEG exports and their saved metadata; encapsulate
  MP4 video verbatim as DICOM video instances and recover the
  byte-identical stream back out — streamed, so a 20 GB recording
  converts with the same command as a 20 MB clip.
- **Rewrite safely**: change or remove tags in a streaming pass (any file
  size), apply FHIR Patient demographics, strip PHI with an auditable
  dry-run.
- **Package and publish**: build DICOMDIR filesets for interchange media,
  or Static-DICOMweb trees that web viewers like OHIF read directly —
  optionally with a FHIR layer (the _dicomweb+fhir_ format) so FHIR
  systems can discover the study too.
- **Retrieve as a patient or on a patient's behalf**: `patient-access`
  implements the Argonaut SMART Imaging Access flow — discover the imaging
  server from a FHIR base, authorize via SMART App Launch, list the
  patient's ImagingStudies, and pull the DICOM through the referenced
  DICOMweb endpoint with the same token.
- **Hand it to an AI agent**: every verb is also available as a typed MCP
  tool, with guardrails designed for machine callers.

Four bins ship with the package:

| Bin          | Purpose                                                                                                                                                                    |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dcmjs`      | local Part 10 files: dump, instance, convert, anonymize, validate, filter, dicomdir, dicomweb, transcode, wsiresize — plus patient-access (SMART Imaging Access retrieval) |
| `dcmjs-mcp`  | the same verbs as MCP tools over stdio, for LLM agents                                                                                                                     |
| `dicomwebjs` | DICOMweb sources: dump, instance, download, part10                                                                                                                         |
| `dimsejs`    | DIMSE SCU: echo, find, store, get                                                                                                                                          |

For a worked tour of every command with runnable examples, see
[EXAMPLES.md](EXAMPLES.md). For where the tooling is headed (library-level
APIs, pipeable CLI, SMART-context inputs), see
[architecture-design.md](architecture-design.md).

## Install

Requires Node >= 22.13. Install the commands (`dcmjs`, `dicomwebjs`,
`dimsejs`, `dcmjs-mcp`) globally from npm:

```bash
npm install -g @dcmjs-org/commands
```

The `dcmjs` dependency is the published dcmjs 1.x release
(`npm:@dcmjs-org/dcmjs@1.1.0`), together with `@dcmjs-org/media`
and `@dcmjs-org/fhir`. To work from source:

```bash
git clone https://github.com/dcmjs-org/dcmjs-commands.git
cd dcmjs-commands
npm install

# optional: global link so the bins are on your PATH
npm link
```

## dcmjs commands

Run `dcmjs --help` for the command list, and `dcmjs <command> --help` for
the full options of each command. The sections below show common
invocations, not every flag.

### dump

```bash
dcmjs dump scan.dcm            # tag lines: (GGGG,EEEE) VR Keyword: value
dcmjs dump scan.dcm --json     # readable JSON: keyword keys, binary summarized
```

### instance

```bash
dcmjs instance scan.dcm --pretty   # standard DICOM JSON — what a DICOMweb
                                   # /metadata endpoint returns
```

### convert

```bash
dcmjs convert scan.dcm --to fhir --pretty        # Patient + ImagingStudy
dcmjs convert scan.dcm --to dicomweb-json        # DICOM JSON model
dcmjs convert scan.dcm --to json                 # naturalized JSON
dcmjs convert scan.dcm --to dcm -o copy.dcm      # Part 10 round trip

# Image in: rebuild DICOM from a PNG/JPEG export. A same-basename .json
# (DICOM JSON metadata, any wrapper document) is discovered automatically;
# when it identifies the original instance, the result is a conformant
# derived instance (fresh SOPInstanceUID, DERIVED\SECONDARY,
# SourceImageSequence — original UIDs are never reused for rebuilt pixels).
dcmjs convert slice.png --to dcm -o rebuilt.dcm
dcmjs convert slice.png --to dcm -o rebuilt.dcm --restore-values
    # invert WindowCenter/Width to approximate the original stored values

# PDF in: wrap a PDF into a DICOM Encapsulated PDF instance
dcmjs convert report.pdf --to dcm -o report.dcm \
    --patient-name "Doe^Jane" --patient-id MRN-42 --title "Discharge Summary"

# PDF out: extract the PDF from a PACS-sourced Encapsulated PDF instance
dcmjs convert report.dcm --to pdf -o report.pdf

# Video in: encapsulate an MP4's H.264 stream VERBATIM as a DICOM Video
# Photographic Image instance (Supplement 225) — no transcoding, streamed
# with bounded memory, so multi-GB recordings are fine. H.264
# Baseline/Main/High up to Level 4.2; anything else fails with the exact
# ffmpeg transcode command to run first.
dcmjs convert visit.mp4 --to dcm -o visit.dcm --patient-name "Doe^Jane"

# Video out: recover the byte-identical original MP4
dcmjs convert visit.dcm --to mp4 -o visit.mp4

# Any input kind: apply a FHIR Patient's demographics while converting
dcmjs convert slice.png --to dcm -o rebuilt.dcm --fhir-patient patient.json
```

### filter

Copy a file while rewriting or removing tags in a streaming pass. Memory
stays bounded by the largest piece of pixel data rather than the file, so
the same command works unchanged on multi-gigabyte inputs:

```bash
dcmjs filter in.dcm -o out.dcm --set 00100010=DOE^JANE --drop 00104000

# --set is insert-or-replace for top-level elements: a missing tag is added
# in tag order, with the VR from the data dictionary. (Changed: --set was
# replace-only before.) --replace changes only the elements that are
# present, at any depth, and skips a missing tag.
dcmjs filter in.dcm -o out.dcm --set VOILUTFunction=SIGMOID
dcmjs filter in.dcm -o out.dcm --replace InstitutionName=REDACTED

# Apply a FHIR Patient resource to the patient identity tags.
# Insert-or-replace: de-identified files whose patient tags were removed
# still receive the full set; fields absent from the resource are written
# empty, so nothing of the previous identity survives.
dcmjs filter in.dcm -o out.dcm --fhir-patient patient.json

# Custom filters: a JS module whose methods intercept the streaming
# reader's events (startElement, value, binaryFragment, ...)
dcmjs filter in.dcm -o out.dcm --module ./my-filter.mjs
```

### anonymize

```bash
dcmjs anonymize scan.dcm -o anon.dcm    # default output: <input>-anon.dcm
dcmjs anonymize scan.dcm --dry-run      # tag-level change list as JSON, no write
```

The default rule set covers standard PHI tags only — private tags and
burned-in pixel data are not touched; audit before release.

### validate

```bash
dcmjs validate ./studies/               # recursive; exit 1 on any failure
dcmjs validate scan.dcm --json report.json --quiet
dcmjs validate scan.dcm --conformance   # + structure and cross-field checks
dcmjs validate scan.dcm --layers 1,2,3  # + the Part 3 IOD rulebook
```

Plain `validate` answers "does it parse?". `--conformance` runs the
dcmjs 2.0 validation engine on every file that parses: are the fields
well-formed, and do they agree with each other (pixel data length vs
rows × columns, bit depths, transfer-syntax coherence)? Adding layer 3
(`--layers 1,2,3`) also checks the file against the standard's own
definition of what its SOP Class requires — delete `Rows` from an MR
image and you get:

```
NONCONFORMANT  scan.dcm  (1 error, 0 warnings)
    error  iod.type1.missing  Type 1 attribute Rows (00280010) of module image-pixel is missing
```

Conformance _errors_ exit 1; warnings and infos inform. Suppress rules
you've triaged with `--ignore <rule-id>` (repeatable). Files too large
for eager parsing validate through the streaming engine — same rules,
bounded memory. `--json` reports include each file's conformance
summary and any non-info issues.

> **Note:** the conformance engine ships with `@dcmjs-org/validator`,
> which is not yet part of the dcmjs 1.0-beta bundle. Until it lands,
> `--conformance` and `--layers` print a corrective message and exit;
> plain `validate` (parse checking) is fully functional today.

### dicomdir

Build a DICOMDIR — the index file on DICOM interchange media (CDs, DVDs,
USB filesets), whose records point at every file by byte position — for a
directory of DICOM files, with the offsets computed exactly:

```bash
dcmjs dicomdir ./study                  # writes ./study/DICOMDIR
dcmjs dicomdir ./study --copy ./cd      # conformant CD tree: DICOM/IM000001...
dcmjs dicomdir ./study --json           # dry run: record tree as JSON
```

### dicomweb

Publish a directory of DICOM files as a Static-DICOMweb tree — the
DICOMweb API's responses pre-computed as files on disk, which OHIF and
other web viewers read directly from any static file host. With `--fhir`,
also write a FHIR layer (the **dicomweb+fhir** format): a Patient, an
ImagingStudy, an Endpoint saying where the pixels are served, and a
transaction `Bundle.json` that loads the whole set into any FHIR server
with one POST.

```bash
dcmjs dicomweb ./study -d ./web                    # every study found
dcmjs dicomweb ./study -d ./web --fhir \
    --fhir-patient patient.json \
    --wado-root https://pacs.example.org/dicomweb

curl -X POST https://fhir.example.org/ \
    -H 'Content-Type: application/fhir+json' -d @./web/fhir/Bundle.json
```

A provided `--fhir-patient` is embedded verbatim as the authoritative
Patient; if it disagrees with the instance tags you get a warning (run
`dcmjs filter --fhir-patient` first when the instances should match).
`--fhir-encounter` embeds an Encounter and references it from
`ImagingStudy.encounter`.

### transcode

Rewrite the pixel data of DICOM files in another transfer syntax, one
frame at a time, so memory depends on the frame size, not the number of
frames (uncompressed pixel data is held whole, up to 2 GiB). Files are replaced in place
unless `-d` names an output directory. JPEG Baseline whole-slide images
recompress losslessly to JPEG XL (`jxl-jpeg`, 1.2.840.10008.1.2.4.111),
and `--to jpeg` gives back the same JPEG bytes. Lossy targets need
`--lossy` and get a new SOPInstanceUID. `jls` (JPEG-LS, 1.2.840.10008.1.2.4.80)
and `htj2k` (HTJ2K, 1.2.840.10008.1.2.4.201) are lossless.
`rle` and `deflate` are lossless,
and are the targets for BINARY segmentations (Bits Allocated 1). The
written PhotometricInterpretation always matches the written samples:
native YBR_FULL_422 written as rle or deflate becomes YBR_FULL. The command prints instances,
frames, header bytes and image bytes before and after. Progress goes to
stderr: a line per large file and its frames, batches for small files;
`-q` turns it off.

```bash
dcmjs transcode ./slides --to jxl-jpeg              # in place, lossless
dcmjs transcode ./slides --to jpeg -d ./restored    # back to the JPEG frames
dcmjs transcode ./ct --to jxl-lossless -d ./ct-jxl
```

`--new-series` writes copies that an archive takes as new data, to test
re-uploads: new series and instance UIDs (references between the copies
follow), SeriesNumber + 1000, SeriesDescription "… (copy N)" counting up
for each copy of a copy, and the instance date/time of the run. It needs
`-d`; `--to` is optional.

```bash
dcmjs transcode ./study --new-series -d ./copy-1
dcmjs transcode ./copy-1 --new-series -d ./copy-2   # "(copy 2)"
```

### wsiresize

Rebuild a whole-slide pyramid from its base level with a new tile size,
level factor and codec. Presets: `jxl-high` (default, JPEG XL distance 1),
`jxl-medium`, `jxl-low`, `jxl-lossless` — all 1024 x 1024 tiles, factor 4,
progressive — and `jpeg-512`. `-d` writes a new series; `--in-place` keeps
the base level's SOPInstanceUID and the SeriesInstanceUID, so references to
the base level (for example bulk annotations) stay valid, and deletes the
old lower levels. Each optical path and focal plane is its own pyramid, so
other channels are never deleted. The files do not always tell which focal
plane a level belongs to, so `--in-place` refuses an optical path with
several focal planes, or with a level on an unclear plane; use `-d` for such
a slide. With a lossy preset, `--in-place` still keeps the base
SOPInstanceUID and prints a warning.

```bash
dcmjs wsiresize ./slide --dry-run                   # print the planned levels
dcmjs wsiresize ./slide -d ./resized --preset jxl-medium
dcmjs wsiresize ./slide --in-place --preset jxl-high --tile 512
```

Expect long runs on large slides: a 229079 x 98511 JPEG slide (5 levels,
9.1 GB) took 15 h 10 min with `jxl-high` on one thread, and came out at
4.3 GB (-52.5% image bytes). Sample times and sizes are in the
[specification](docs/specs/transcode-and-wsiresize.md#measured-results).

### patient-access

Retrieve a patient's imaging per the [Argonaut SMART Imaging Access
IG](https://build.fhir.org/ig/argonautproject/smart-imaging/) (the
December 2026 draft): SMART configuration discovery of one or more
imaging servers, App Launch (PKCE) authorization, an
`ImagingStudy?patient=…&_include=ImagingStudy:endpoint` search at each,
Endpoint resolution, and WADO-RS retrieval of each released series with
the same Bearer token. Each instance comes as the server stores it,
unless `--transfer-syntax` names another transfer syntax.

```bash
# list what is available (no download)
dcmjs patient-access --fhir-url <clinical-fhir-base> \
  --patient <fhir-patient-id> --token <bearer> --dry-run

# pull one study as Part 10 files
dcmjs patient-access --imaging-url <imaging-fhir-base> --patient <id> \
  --token <bearer> --study-uid <StudyInstanceUID> -o ./out --format part10

# interactive SMART App Launch (opens a loopback listener, prints the
# authorization URL; --paste-code if the loopback cannot be reached).
# The scope defaults to "launch/patient patient/ImagingStudy.rs".
dcmjs patient-access --fhir-url <clinical-fhir-base> --client-id <id> \
  -o ./out

# one study by accession number
dcmjs patient-access --fhir-url <clinical-fhir-base> --client-id <id> \
  --accession <accession-number> -o ./out

# losslessly compressed where the server can, else uncompressed
dcmjs patient-access --fhir-url <clinical-fhir-base> --client-id <id> \
  --transfer-syntax lossless -o ./out
```

`--transfer-syntax` sets the WADO-RS `Accept` header:

| Value | The server is asked for |
|---|---|
| `as-stored` (default) | each instance as it holds it (`transfer-syntax=*`); nothing is re-encoded |
| `lossless` | JPEG 2000 Lossless, then JPEG-LS Lossless, then JPEG Lossless SV1, then Explicit VR Little Endian |
| `uncompressed` | Explicit VR Little Endian |
| `<uid>[,<uid>…]` | these transfer syntax UIDs, most wanted first; `*` in the list means any |

An instance that the server cannot send in the syntaxes asked for is
asked for once more as stored, and a warning names how many came that
way.

The token response must say which Patient the grant covers at each
imaging server. A launch patient id is never sent to a server that keeps
its own Patient records; the command stops and says to pass `--patient`.

See the `patient-access` section of [EXAMPLES.md](EXAMPLES.md) for a real
transcript against the reference server, and `dcmjs patient-access --help`
for the full flag set.

## dcmjs-mcp — MCP server for LLM toolchains

MCP is the standard protocol by which AI assistants call external tools.
`dcmjs-mcp` serves every verb above as a typed tool (`dicom_dump`,
`dicom_instance`, `dicom_validate`, `dicom_convert`, `dicom_anonymize`,
`dicom_filter`, `dicomdir_create`, `dicomweb_create`), so an agent can
inspect, convert, and publish DICOM without shell access:

```bash
claude mcp add dcmjs -- dcmjs-mcp     # Claude Code; any MCP client works
```

Then ask for what you actually want, in plain language:

> Claude, I have a CD with some XR and MRI images from 10 years ago that I
> would like to scan and convert into modern medical imaging formats.
> Please check the attached drives, and copy the data into my home
> directory.

> Claude, please make an anonymized copy of my MRI images from 2006.

> Claude, I got married, and changed my last name. Could you go through
> the images in my personal health records folder, and update the names
> from JANE DOE to JANE FOX in them.

The design contract is "help the agent make the correct choice": tool
descriptions state defaults and conformance behavior rather than just
labeling; errors are corrective (they state what happened, what it means,
and the exact parameter to change); warnings ride in every result payload
so partial successes are visible; destructive or derived operations offer
`dry_run`; and binary results are always file paths, never inline bytes.
The tool handlers are the same functions the CLI runs, so the two
surfaces cannot drift apart.

## dicomwebjs commands

### dump / instance

```bash
# Series query from a DICOMweb server
dicomwebjs dump https://server/dicomweb/studies/<studyUID>/series

# Metadata retrieve
dicomwebjs dump https://server/dicomweb/studies/<studyUID>/series/<seriesUID>/metadata

# Local Static DICOMweb files (plain or .gz)
dicomwebjs dump studies/<studyUID>/series/<seriesUID>/metadata.gz
```

### download

Downloads a study into the Static DICOMweb file layout. The source may be
a DICOMweb server URL, a Static-DICOMweb tree, **or a plain directory of
Part 10 files** (auto-detected by DICM magic). `--fhir` writes the FHIR
layer alongside; `--verbose` narrates per-instance progress.

```bash
dicomwebjs download https://server/dicomweb -S <StudyInstanceUID> -d ~/dicomweb
dicomwebjs download ./study -S <StudyInstanceUID> -d ~/dicomweb   # Part 10 dir
```

### part10

Converts DICOMweb data into binary Part 10 files. Each frame is kept in the
transfer syntax the server sends, with no decode or transcode: the
`transfer-syntax` parameter of the part `Content-Type`, else
`AvailableTransferSyntaxUID` when the frame is not the uncompressed size,
else Explicit VR Little Endian. A compressed frame becomes encapsulated
Pixel Data. A multipart response with no boundary in its `Content-Type` (a
static server can send a bare `multipart/related`) is split at the boundary
on the first line of the body; `download` uses the same parser.

```bash
dicomwebjs part10 https://server/dicomweb -S <StudyInstanceUID> -d ./downloads
```

Both commands take `--header "Name: value"` (repeatable) and
`--token <value | env:NAME>` (sent as `Authorization: Bearer`) for a
server that needs authentication:

```bash
dicomwebjs download https://server/dicomweb -S <uid> -d ./web --token env:DICOMWEB_TOKEN
```

### DICOMweb client (`@dcmjs-org/commands/dicomweb-fetch`)

The http source above is a small client on the global `fetch` (no XHR, no
jsdom). Frame, bulkdata, and Part 10 retrieves give an async iterable of
`{ headers, body }` parts, each body a stream; errors carry `status`,
`retryAfter`, and `url`.

```js
import { DicomWebFetch } from "@dcmjs-org/commands/dicomweb-fetch";
const client = new DicomWebFetch({ url, headers: async () => ({ Authorization: `Bearer ${await token()}` }) });
const studies = await client.search("studies", { PatientID: "123" });
for await (const { headers, body } of await client.retrieveFrames(study, series, sop, [1, 2])) {
  // headers.get("content-type") holds the media type and transfer-syntax
}
```

### Static DICOMweb file locations

Tree-structured file sources follow the Static DICOMweb format, rooted at
`studies/` under the base directory. Each file is a pre-computed DICOMweb
response — QIDO is the query/search half of the API, WADO the retrieval
half:

- `studies/index.json.gz` — QIDO response index for the studies
- `studies/<studyUID>/index.json.gz` — the study's index entry
- `studies/<studyUID>/series/index.json.gz` — the series QIDO response
- `studies/<studyUID>/series/<seriesUID>/metadata.gz` — the metadata WADO response
- `studies/<studyUID>/bulkdata/...` — bulkdata files
- `studies/<studyUID>/series/<seriesUID>/instances/<sopUID>/frames/<n>.mht[.gz]` — frame data

Uncompressed variants are accepted, but will not be found on a search.

## dimsejs commands

DIMSE SCU commands on [dcmjs-dimse](https://github.com/PantelisGeorgiadis/dcmjs-dimse).
Every command takes `<host> <port>`, `--aet` (calling AE title, default
`DCMJS`), `--aec` (called AE title, default `ANY-SCP`) and `--timeout <ms>`.
The exit code is 0 on success, 1 on a failure status or a network error, and
2 on a usage error.

```bash
dimsejs echo pacs.local 104 --aec PACS
# C-FIND: a JSON array of DICOM JSON matches; -L study|series|image|worklist
dimsejs find pacs.local 104 --aec PACS -L study -k PatientID=12345 -k StudyDate=20240101-
# C-STORE: files or directories; each file body is sent unchanged when the
# SCP accepts the file's transfer syntax, and transcoded otherwise
dimsejs store pacs.local 104 --aec PACS ./study
# C-GET: one <SOPInstanceUID>.dcm file per retrieved instance
dimsejs get pacs.local 104 --aec PACS -S <StudyInstanceUID> -d ./retrieved
```

## Library: `@dcmjs-org/commands/pixel`

The per-frame codec API for other programs: `decodeFrame`, `encodeFrame`,
`transcodeFrame`, `isBitstreamTranscode`, `imageInfoFromDict`, `hasDecoder`,
the header helpers `photometricAfter` and `updatePixelHeader`, the output
syntax table (`OUTPUT_SYNTAXES`, `resolveOutputSyntax`, the UID constants),
the compression rule `selectTargetSyntax`, and the box downsample
`downsampleBox` (8-bit interleaved data only).

```js
import { selectTargetSyntax, transcodeFrame, imageInfoFromDict } from "@dcmjs-org/commands/pixel";

// incomingTransferSyntax is optional; `incoming` is the syntax the rule used.
const { target, reason, incoming } = selectTargetSyntax(metadata, { incomingTransferSyntax });
const stored = target
  ? await transcodeFrame(frame, imageInfoFromDict(metadata), incoming, target)
  : frame;
```

The default rule (`DEFAULT_RULES`, first match wins; `null` keeps the frame):

| Instance | Input | Target |
| --- | --- | --- |
| Video SOP class, or video transfer syntax | any | keep |
| Whole-slide image | JPEG Baseline (`.4.50`) | JPEG XL JPEG Recompression (`.4.111`) |
| Segmentation | uncompressed | Deflated Image Frame (`1.2.840.10008.1.2.8.1`) |
| Colour | JPEG Baseline | `.4.111` |
| Colour | uncompressed | JPEG XL Lossless (`.4.110`) |
| Any | other compressed | keep |
| Grayscale | uncompressed | JPEG-LS Lossless (`.4.80`) |

Compressed input other than JPEG Baseline (for example JPEG 2000) is
re-encoded only by a rule that names it. Explicit VR Big Endian input counts
as compressed, so the default keeps it. Without `incomingTransferSyntax`,
the rule uses AvailableTransferSyntaxUID or TransferSyntaxUID of the
metadata, and else assumes native little endian, for every SOP class. A
target that the codecs cannot write exactly for the frame keeps the frame,
and `reason` says why: 1-bit data, YBR_FULL, lossy PALETTE COLOR, and a bit
depth over the limit of the target. Pass `rules` (a JSON table of the same
shape) to replace the default; an unknown `when` key or target fails at the
first call, whether or not the rule matches.

Known limits of the codecs (DICOM permits more):

- JPEG-LS, JPEG XL, HTJ2K and RLE write at most 16 bits per sample (RLE by
  PS3.5 Table 8.2.2-1). `selectTargetSyntax` never compresses or changes a
  frame with Bits Allocated over 16 (RT Dose, a parametric map), whatever
  the rule table says.
- HTJ2K writes colour at 8 bits only, because the codec changes the values
  of 16-bit colour frames. 16-bit RGB goes to JPEG XL Lossless by default.
- Explicit VR Big Endian input is not converted; the default keeps it.

The specification is [docs/specs/library/pixel.md](docs/specs/library/pixel.md).

## Development

```bash
npm test              # jest (native ESM)
npm run lint          # eslint
npm run format:check  # prettier
```

Tests use the committed fixture `test/fixtures/sample-dicom.dcm` plus
synthesized data — no network and no submodules. CI (GitHub Actions) runs
`npm ci`, lint, the format check, and the suite on Node 22 and 24.
