// Decodes the result buffer written by pdf_probe_check. The layout is documented in ffi/src/lib.rs. Shared by
// the bun:ffi binding and the wasm binding. Plain TypeScript with no runtime-specific imports.

export type PageSize = [width: number, height: number]
export type ProbeResult =
  | {
      status: 'ok'
      pages: number
      sizes: PageSize[]
      version: string | null
      encrypted: boolean
      repaired: boolean
      cropped: boolean
      undercounted: boolean
    }
  | { status: 'unparseable'; reason: string }
  | { status: 'empty' }
  | { status: 'tooManyPages'; pages: number }
  | { status: 'limitExceeded'; limit: LimitName }
  | { status: 'panic'; reason: string }

/** Which limit was hit. */
export type LimitName = 'inputBytes' | 'work' | 'objects' | 'xrefSections' | 'decompressed' | 'values'

export const ABI_VERSION = 4
export const HEADER = 16
/** Rust's `Limits::default().max_input_bytes`. A test in ffi/src/lib.rs checks the two match. */
export const DEFAULT_MAX_INPUT_BYTES = 10 * 1024 * 1024
const STATUS = ['ok', 'unparseable', 'empty', 'tooManyPages', 'panic', 'limitExceeded'] as const
const DECODER = new TextDecoder()

/**
 * The buffer size that fits any answer for a page cap up to 10,000 pages. A larger answer makes the call parse
 * the file a second time, once per probe: both bindings then keep the bigger buffer. Measured in #31 at 100,000
 * pages, that is one extra parse (about 39 ms native) for the first such file; not worth keeping state across
 * calls, or allocating up to 16 MB up front for a high `maxPages`.
 */
export function bufferSizeFor(maxPages: number): number {
  return HEADER + 16 * Math.min(maxPages, 10_000) + 256
}

/** `buf` holds a result of `length` bytes. */
export function decodeResult(buf: Uint8Array, length: number): ProbeResult {
  const view = new DataView(buf.buffer, buf.byteOffset, length)
  const code = view.getUint32(0, true)
  const status = STATUS[code]
  const pages = view.getUint32(4, true)
  const count = view.getUint32(8, true)
  const metaOrReason = view.getUint32(12, true)
  const reason = () => DECODER.decode(buf.subarray(HEADER + 16 * count, HEADER + 16 * count + metaOrReason))
  switch (status) {
    case 'ok': {
      const sizes = new Array<PageSize>(count)
      for (let i = 0; i < count; i++) {
        sizes[i] = [view.getFloat64(HEADER + 16 * i, true), view.getFloat64(HEADER + 16 * i + 8, true)]
      }
      const major = (metaOrReason >>> 8) & 0xff
      const minor = (metaOrReason >>> 16) & 0xff
      return {
        status,
        pages,
        sizes,
        version: major > 0 ? `${major}.${minor}` : null,
        encrypted: (metaOrReason & 1) !== 0,
        repaired: (metaOrReason & 2) !== 0,
        cropped: (metaOrReason & 4) !== 0,
        undercounted: (metaOrReason & 8) !== 0,
      }
    }
    case 'unparseable':
    case 'panic':
      return { status, reason: reason() }
    case 'tooManyPages':
      return { status, pages }
    case 'limitExceeded':
      return { status, limit: reason() as LimitName }
    case 'empty':
      return { status }
    default:
      throw new Error(`unknown status ${code}`)
  }
}
