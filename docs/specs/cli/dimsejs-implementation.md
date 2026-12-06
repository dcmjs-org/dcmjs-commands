# Specification: `dimsejs` (implementation requirements)

## Scope

This specification states how the `dimsejs` commands do the work. You can change an
implementation requirement when a better approach is available, if the user requirements in
[dimsejs.md](dimsejs.md) stay true.

## Implementation requirements

- **DM-I1.** The commands use `dcmjs-dimse` for the DIMSE protocol. The `overrides` entry
  `"dcmjs": "$dcmjs"` in `package.json` makes `dcmjs-dimse` and `dcmjs-codecs` use the same
  `@dcmjs-org/dcmjs` 1.x as dcmjs-commands. npm applies `overrides` only in the root
  project. The publish workflow therefore adds `bundleDependencies` for `dcmjs` and
  `dcmjs-dimse` after `npm ci`, and the bundle also holds `dcmjs-codecs`, so that
  `npm install -g @dcmjs-org/commands` and a dependent project also get one dcmjs. An
  `npm-shrinkwrap.json` does not do this: npm sees that dcmjs 1.x does not satisfy the
  `^0.50.1` range of `dcmjs-dimse`, and installs dcmjs 0.50.3 for it. `package.json` does not
  hold `bundleDependencies`, because `npm install` then loops without end on the override.
  Remove the override and the bundle step when a `dcmjs-dimse` release depends on dcmjs 1.x
  (PantelisGeorgiadis/dcmjs-dimse#90). (DM-U1 to DM-U9)
- **DM-I2.** `store` gives `dcmjs-dimse` a `Part10FileDataset` for each file
  (`src/dimse/Part10FileDataset.js`). `getDenaturalizedDataset()` returns the bytes of the
  file after the File Meta Information, without a decode. `dcmjs-dimse` sends these bytes
  when the accepted transfer syntax equals the transfer syntax of the file. (DM-U5)
- **DM-I3.** When the accepted transfer syntax is different, `dcmjs-dimse` transcodes from
  `getElements()`, and `Part10FileDataset` then decodes the whole file. `store` gives the
  DM-U5 warning when a file was decoded and its transfer syntax is not in
  `unencapsulatedTransferSyntaxes`. The `Transcoding.transcodeDataset` of `dcmjs-dimse` 0.3.4
  keeps the private creator elements, and removes the other private elements, when it
  decompresses. An Implicit to Explicit VR conversion keeps them. (DM-U5)
- **DM-I3a.** `store` records the status of each request. After the association closes, or
  after a network error, a request with no response is a failure. `dcmjs-dimse` sends no
  request for a rejected presentation context, and gives no event for it. The C-STORE
  warning statuses 0xB000, 0xB006 and 0xB007 (PS3.4 B.2.3) count as stored. (DM-U6)
- **DM-I4.** The affected SOP Class UID and SOP Instance UID of a C-STORE come from the
  dataset, (0008,0016) and (0008,0018), not from the File Meta Information. The meta values
  are the fallback. (DM-U5)
- **DM-I5.** `find` converts each match to DICOM JSON through the bytes of the match:
  `fromPart10Stream` with `allowMissingHeader` reads the encoded `dcmjs-dimse` dataset, and
  `DicomWebJsonWriter` writes the JSON, the same writer as the Part 10 source of
  `dcmjs dicomweb`. Thus the JSON does not
  depend on the naturalized form of the dcmjs version inside `dcmjs-dimse`, and an empty
  element has no `Value`. The reader detects Implicit or Explicit VR Little Endian from the
  first element, which covers the syntaxes of a C-FIND context. A match is a response with
  the status Pending 0xFF00 or 0xFF01 (PS3.4 C.4.1.1.4); `dcmjs-dimse` 0.3.4 names only
  0xFF00. (DM-U2)
- **DM-I6.** `get` proposes the storage SOP classes with Implicit VR Little Endian and
  Explicit VR Little Endian, as `dcmjs-dimse` does for a C-GET. (DM-U7)
- **DM-I7.** `get` uses the SOPInstanceUID as the file name only when it matches
  `UID_PATTERN` (`/^(?=.{1,64}$)[0-9]+(\.[0-9]+)*$/`): 1 to 64 characters of digit
  components separated by single dots, so `.` and `..` are refused. The bin adapter refuses a port outside 1 to 65535 and a timeout that is
  not a positive number with exit code 2, before it connects. (DM-U7, DM-U8)
- **DM-I8.** `readPart10Header` reads the first 64 KiB of a file for the meta group and the
  SOP UIDs. It reads the whole file only when (0008,0018) is not in that part. (DM-U4)

- **DM-I9.** `storeFiles` in `src/commands/dimse.js` is the one implementation of the send.
  `runStore` (the CLI) and the `dimse_store` MCP tool only format its result. (DM-U6, DM-U11)
- **DM-I10.** The dry run calls `Association.addPresentationContextFromRequest` of
  `dcmjs-dimse` with Implicit and Explicit VR Little Endian, the same call and syntaxes as
  `Client.send`. Thus the listed contexts are the contexts that a send proposes. (DM-U10)

## Known limits

- `store` holds one whole file in memory while it sends the file. In `dcmjs-dimse` 0.3.4,
  `Network._sendPDataTF` calls `getDenaturalizedDataset()` once, cuts the whole buffer into
  PDVs, and writes all the PDUs to the socket in one synchronous loop, without a wait for
  `drain`. Thus a stream source in dcmjs-commands cannot limit the memory. The fix is a change
  to the write side of `dcmjs-dimse`: read the dataset in PDU-sized parts, and wait for
  `drain` between the PDUs.
- `get` writes each instance from the decoded dataset, because `dcmjs-dimse` 0.3.4 decodes
  every received instance on the client side. A store stream for the client needs a change
  in `dcmjs-dimse`.
- `get` does not propose compressed transfer syntaxes, so the SCP must send the instances
  uncompressed or convert them. An SCP on `dcmjs-dimse` 0.3.4 removes the private elements
  in that conversion (DM-I3).
- `dcmjs-dimse` proposes Implicit and Explicit VR Little Endian in one presentation context
  for an Implicit VR file. An SCP that prefers Explicit VR thus gets a converted file, not
  the file bytes.
- Only `store` has an MCP tool (`dimse_store`). `echo`, `find` and `get` have none yet.
