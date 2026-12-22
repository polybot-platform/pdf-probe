# pdf-probe

[![crates.io](https://img.shields.io/crates/v/pdf-probe.svg)](https://crates.io/crates/pdf-probe) [![docs.rs](https://docs.rs/pdf-probe/badge.svg)](https://docs.rs/pdf-probe) [![npm](https://img.shields.io/npm/v/pdf-probe.svg)](https://www.npmjs.com/package/pdf-probe)

A small, fail-closed reader for untrusted PDFs. Given the bytes of a PDF and a page cap, it returns:

- **Page count** (`pages`)
- **Effective size of each page** in points (`sizes`: `MediaBox ∩ CropBox`, with `/Rotate` and `/UserUnit` applied)
- **Structural flags** collected along the way (`version`, `encrypted`, `repaired`, `cropped`, `undercounted`)

It does not render, extract text, decode images, or edit anything. Anything it cannot parse with confidence is refused (`unparseable`), never guessed at. Written in Rust with zero dependencies and `#![forbid(unsafe_code)]` in the parser, and shipped as WebAssembly and a native C ABI library.

Built and maintained by the team behind [Polybot](https://polybotplatform.com), a platform for building virtual assistants that perform tasks, answer questions, and connect to your tools.

## Quick start

### JavaScript / TypeScript (Node, Bun, browsers, workers)

```bash
npm install pdf-probe
```

```js
import { createProbe } from 'pdf-probe'

const probe = await createProbe() // load once and reuse
const result = probe.check(bytes, { maxPages: 200 })

switch (result.status) {
  case 'ok':
    // result.pages: number
    // result.sizes: [width, height][] in points (1/72 inch)
    // result.version: '1.7' | null
    // result.encrypted: boolean (opened with empty user password)
    // result.repaired: boolean (damaged xref recovered by scanning)
    // result.cropped: boolean (at least one page has CropBox < MediaBox)
    // result.undercounted: boolean (the page tree may hold more pages than `pages`)
    break
  case 'tooManyPages': // result.pages
  case 'empty': // well-formed PDF with 0 pages
  case 'unparseable': // result.reason (damaged, unsupported filter, or password required)
  case 'limitExceeded': // result.limit ('inputBytes' | 'work' | 'objects' | 'xrefSections' | 'decompressed' | 'values')
}
```

### Rust

```rust
use pdf_probe::{Limits, probe};

let result = probe(&bytes, &Limits::default().max_pages(200));
```

---

## Why

Systems that accept PDF uploads often need to check before doing expensive OCR, rendering, or LLM ingestion: **is this file within the page limit, and are the pages a reasonable size?**

Answering that with a full PDF library loads a rendering engine, font parser, and image decoders that these checks never use—a large attack surface and memory footprint to expose to hostile input. `pdf-probe` reads only the cross-reference data, trailer, catalog, and page tree.

## What it supports

- **Fails closed.** Damaged structure, unsupported filters, or non-empty passwords return `Unparseable`, never a guess.
- **Effective page size.** `MediaBox` intersected with `CropBox` (falling back to `MediaBox` if they do not overlap), inherited down the page tree, with `/Rotate` (90°/180°/270°) and `/UserUnit` applied. A size that overflows to infinity or underflows to zero (or a subnormal) is `Unparseable` (`page size out of range`).
- **Real-world PDFs.** Classic cross-reference tables, cross-reference streams, hybrid files (`/XRefStm`), incremental updates (`/Prev` chains), compressed object streams (`/ObjStm`), Flate with PNG predictors (`10..=15`), and standard encryption with an empty user password (RC4 40–128 bit, AES-128, AES-256 revisions 5 and 6).
- **Damaged cross-references.** When the cross-reference table or stream is missing or damaged, a bounded recovery scan indexes indirect objects and trailers using the same rules as `pdf.js` (and sets `repaired: true`).
- **Page count follows `/Count`.** Like `pdf.js` and poppler, it trusts a valid `/Count` on the root `/Pages` node and falls back to walking the full tree when `/Count` is missing, invalid, or larger than the actual tree. A file can claim fewer pages than it holds. If the tree holds more than `maxPages`, the result is `tooManyPages` whatever `/Count` says. If it holds more than `/Count` but no more than `maxPages`, `pages` is the claimed count and `undercounted` is `true`. The flag is also `true` when another reader could find more pages in a damaged or contradictory part of the tree, where the cap can't be guaranteed: **refuse files with `undercounted` set if the next tool walks the page tree instead of trusting `/Count`**.

---

## Bounded work and limits

Because the input is hostile, every loop and allocation is bounded. Hitting a resource limit returns `LimitExceeded` (`limitExceeded` in JS) naming which limit was reached, and never triggers a recovery rescan.

| Limit | Default | Option (Rust / JS) | Limit name |
|---|---|---|---|
| Input size | 10 MiB | `max_input_bytes` / `maxInputBytes` | `inputBytes` (checked before parsing) |
| Work budget | `2^30` units (~1.07B) | `max_work` / `maxWork` | `work` |
| Page cap | 10,000 | `max_pages` / `maxPages` | returns `TooManyPages` / `tooManyPages` |
| Objects, xref sections, inflated bytes | 1,000,000 / 256 / 64 MiB | Rust `Limits` struct | `objects`, `xrefSections`, `decompressed` |
| Parsed values alive at once (bounds memory) | 1,000,000 | Rust `Limits::max_values` | `values` |

Nesting depth (arrays/dictionaries) and page-tree depth are fixed at 64.

### The deterministic work counter and shared-object cache

A PDF can be small on disk yet expensive in total—for example, a `/Pages` node whose inherited `/MediaBox` points to a huge array would otherwise be re-parsed on every page. Three mechanisms bound this and similar inputs:

1. **Shared-object cache:** Indirect objects reached through references (such as a shared `/MediaBox` or `/Resources`) are parsed once and cached up to ~1 million nodes. Arrays, dictionaries, names, and strings share immutable storage, so cache hits do not copy their contents.
2. **Deterministic work budget (`Meter`):** Parsing, byte scanning, inflating, undoing predictors, hashing, ciphering, and walking page-tree nodes each charge a fixed per-byte or per-node weight (`src/meter.rs`). The count is machine-independent, so the same file always costs the exact same number of work units (`Probe.work`). Over the 1,021 answered PDFs in our test corpora, the median file uses ~18,000 units, p99 uses ~3.9M, and the largest uses 57M (~5% of the default budget).
3. **Parsed-value limit (`max_values`):** Work bounds time, not memory: a 64 KB file can hold a compressed stream that inflates to one array of 30+ million numbers. Arrays and dictionaries count their items while they are alive (added when parsed, given back when dropped), and parsing stops as soon as more than 1,000,000 would be alive at once (`values`). An item costs about 100 bytes at worst (a dictionary entry with its own key and growth slack), so the parsed structure stays near 100 MB. The bytes of names and strings and the decompressed streams themselves are not counted, but are bounded by the input size and `max_decompressed` (64 MiB); the worst file we built (a 1.2 MB file whose 47 MiB stream holds 450,000 strings, each in its own shared allocation) peaks at about 170 MB, against 1.1 GB for a 64 KB file before this limit. A long document does not add up against the limit: each page's objects are dropped after it is read, and the shared-object cache may hold at most half the limit. The largest file in our corpora keeps about 33,000 items alive.

---

## Accuracy and benchmarks vs. `pdf.js`

Tested by differential comparison against **pdf.js 6.4.299** (with poppler `pdfinfo` as a third reference):

| Corpus | Same as `pdf.js` | Intended difference | Unexpected difference |
|---|---|---|---|
| 68 synthetic fixtures | 67 | 1 (`empty-page-tree.pdf` refused as `empty`) | **0** |
| 987 `pdf.js` test PDFs | 983 | 4 (all refusals: Brotli stream, unparseable page object, 2 damaged files) | **0** |

### Speed and memory

On the 966 `pdf.js` test PDFs that both readers answer (124 MB total):
- **Standalone warm pass (966 files):** `pdf.js` **546 ms** (696 ms cold) vs. `pdf-probe` **~68 ms** (~8x faster).
- **20-file sample under Bun 1.4.4 (`tools/rss.ts`):**

| Metric | `pdf.js` (`unpdf`) | `pdf-probe` (Wasm) | `pdf-probe` (`bun:ffi` native) |
|---|---|---|---|
| Module load | +26 to +27.5 MB, 41–44 ms | +6.4 to +7.3 MB | +2.2 to +2.4 MB, 1.1–1.8 ms |
| RSS delta after 20 checks | +41 to +43 MB | +18.2 to +20.8 MB | +3.0 to +3.2 MB |
| RSS delta after idle + GC | +33 MB | +14.0 to +15.0 MB | +2.7 to +3.1 MB |
| Time for the 20 checks | 21–22 ms | 9–13 ms | **2.7–3.8 ms** |

See [`bench/`](bench/) for the multi-concurrency container benchmark harness.

---

## Engines: WebAssembly, Native (`bun:ffi`), and npm

The [`npm/`](npm/) package (`pdf-probe`) wraps both engines behind `createProbe({ engine: 'auto' | 'native' | 'wasm' })`:

- **`wasm` (shipped in the npm package, ~145 KB):** Zero-import `wasm32-unknown-unknown` build optimized with `wasm-opt -O3`. Runs on Node 20+, Bun, Deno, browsers, and workers. Input and result buffers are reused between checks, and oversized inputs are rejected before copying into linear memory. If a trap ever occurs (`WebAssembly.RuntimeError`), the wrapper discards the instance and its buffers, instantiates a fresh one, and returns `{ status: 'panic' }`. When linear memory grows past `recycleAboveBytes` (default 32 MiB), the instance is transparently replaced so memory can be reclaimed. Calling `close()` releases the probe's engine references and retained buffers.
- **`native` (`ffi/`, `libpdf_probe_ffi.so` / `.dylib` / `.dll`):** C ABI shared library (`pdf_probe_check`) with `catch_unwind` at the boundary so a panic can never unwind into the host process. Under Bun, `engine: 'auto'` loads the native library when present (via the `nativeLibrary` option, `PDF_PROBE_NATIVE_LIBRARY`, or the `pdf-probe-<platform>` package that npm installs for the machine) and falls back to WebAssembly otherwise.

Both engines return byte-for-byte identical answers to the Rust runner across both corpora.

---

## Development, testing, and fuzzing

```bash
cargo test                              # Rust unit tests
bun install && bun run corpus           # generate the 68 synthetic fixtures
bun run slice && bun run slice:diff     # run Rust over the corpus and diff against pdf.js
bun run npm:build && bun run npm:test   # build Wasm + native + npm bundle and run Node & Bun tests
```

### Forced-panic tests

No real input is known to panic the parser, so a test-only Cargo feature, `_force-panic`, makes it panic on the name `/PdfProbeForcePanic` partway through parsing. The tests check that the panic gives back the parsed items it was holding, that the native `pdf_probe_check` returns the `panic` status, and that a wasm trap is reported as `panic` with a fresh instance replacing the old one. After either, later calls give the same answers as before. The feature is built in its own target directory so it can't replace a normal build. The tests also check that the shipped builds don't have it.

```bash
CARGO_TARGET_DIR=target/force-panic cargo test --release -p pdf-probe -p pdf-probe-ffi --features _force-panic
bun run panic:build                     # the panic builds that npm:test and bindings/wasm.test.ts load (npm:test runs it)
```

### Fuzzing

1. **Dependency-free mutation fuzzer (stable Rust):**
   ```bash
   cargo run --profile fuzz --example fuzz -- --seeds corpus/out --seconds 60 --rng 1
   ```
   Checks for panics, inputs slower than 100 ms, RSS jumps >128 MB, invariant violations, and non-determinism, with overflow checks enabled.
2. **Coverage-guided libFuzzer (`fuzz/`):**
   ```bash
   fuzz/run.sh 300 8
   ```
   Uses `rustc` sanitizer-coverage flags on stable Rust (or `cargo +nightly fuzz run probe`).
3. **AddressSanitizer (nightly Rust and `cargo install cargo-fuzz`):**
   ```bash
   cd fuzz && cargo +nightly fuzz run -a probe   # the parser
   cd fuzz && cargo +nightly fuzz run -a ffi     # the C ABI (`pdf_probe_check`), the only unsafe code
   ```
   The `ffi` target calls `pdf_probe_check` with exactly sized input and output buffers, so ASan reports any read or write past them. It also checks that a buffer too small for the answer isn't written to. Its inputs start with 4 control bytes (output buffer size and page cap), followed by the PDF.

---

## How it differs from other tools

- **[lopdf](https://github.com/J-F-Liu/lopdf):** Full PDF reading/editing library. In our test corpus it did not open AES-256 (R6) files that `pdf.js` and poppler open, reported 0 pages for a cyclic page tree (which a fail-closed check must reject), and reconstructed damaged files that `pdf.js` and poppler refuse.
- **[DeckProbe](https://github.com/deckflow/deckprobe):** Broader document prober (PDF, Office, iWork) built on `lopdf`; reports PDF page count but not effective page sizes.
- **[pdf.js](https://github.com/mozilla/pdf.js):** Our reference implementation. `pdf-probe` gives the same answers for page count and page sizes with a fraction of the code size, latency, and memory.

## License

Licensed under either of:

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE))
- MIT license ([LICENSE-MIT](LICENSE-MIT))

at your option.
