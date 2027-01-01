# WIC and D3DX9 images

Section 5.2, key `images`, off. No edits to either Win32 implementation, to the graphics
device, to the raster module or to their gates. The private ABI below is the part a caller
can use once it has resolved objects and pinned their bytes. It installs no Win32 handlers.

## Linking and ownership

The central registry entry uses source `layers/graphics/images-rust/lib.rs`, target
`layers/graphics/images-rust/images.bytes.js`, name `IMAGES`. Only lib.rs feeds the digest.
The generated module supplies `IMAGES_32`, `IMAGES_64` and `SOURCE_SHA256`. Use the usual
shared PIC builds with just memory, __memory_base and __table_base. Reject generated data,
a stack pointer or indirect calls. The registry disables jump tables and function merging.
There are no dependencies, mutable statics, heap, per-call JS adapters or guest callbacks
in this kernel.

`createImages(run)` links once with rustModule. It returns frozen numeric `layout` and the
two Wasm functions `roomBytes` and `execute`. All layout numbers, including word offsets,
operation IDs and transport errors, come from zero-argument exports of lib.rs. There is no
state to close on the JS side. The run owner reserves and releases its own command, buffers
and workspace. The gate uses `run.place` with name `images`.

* Zero a command of `WORDS` little-endian u32s. Set `version = VERSION`, `operation` and
  the fields below. All command fields are words. A new request must restore inputs that
  also serve as outputs, including PNG depth.
* `src`, `dest`, `palette`, `table` are binding offsets. Add `lo`, `hi`, `bytes` or
  `present` to a binding offset. The first pair is an absolute **byte** address, low word
  first. The next pair gives the full span and its accessible prefix, in bytes. Zero all
  four words for an absent binding. An address of zero cannot back a nonzero span. Never
  truncate an address to the guest's low word. Byte buffers may be unaligned.
* `roomBytes(place)` (Wasm `room_bytes`) takes the command's **word** address. It only
  reads. A nonnegative result gives required scratch bytes. A negative result is the
  validation status. `execute(place, scratch, capacity)` takes two **word** addresses
  and a byte capacity. Pass zero for unused scratch. Both exports return signed i32.
  The command and scratch may start anywhere representable by a u32 word address.
  A binding can address any resident part of memory64. Its length is u32. Scratch need
  must fit a positive i32 or be zero.
* Keep all bindings contiguous and pinned and the command private to one writer through
  the call. The module checks linear bounds, version, lengths, row spans, geometry and
  overlap. The owner checks mapping, permissions and lifetime. The full command, scratch
  and bindings are disjoint, except that src may share read-only palette bytes and pixel
  transfers may overlap src with dest. Staged output or a private working plane protects
  unread rows, including different strides and packed offsets. Image decoding and TEXTURE
  require separate input and output. MEDIAN consumes all pixels before publishing colours.
* Success is zero. Guest failures use the HRESULT bit pattern. Only execute publishes
  outputs. Call it even after a negative query when requesting WIC_FORMAT diagnostics,
  the WIC_CAN_CONVERT BOOL or the WIC_MASK length on a short guest buffer. Failed
  WIC_INITIALIZE calls and all transport failures leave every byte unchanged, including
  scratch. BAD_RECORD means an invalid descriptor or alias, UNSUPPORTED
  requires a visible stop and loss report by the owner. NEED_SRC, NEED_DEST, NEED_PALETTE,
  NEED_TABLE identify the missing binding. Supply more bytes there and retry the unchanged
  operation. NEED_ROOM requires the capacity returned by roomBytes. A too-small reservation
  needs a new binding. A short physical prefix is distinct from a short guest size or
  truncated file. There is no saved progress or implicit second path.

## WIC commands

Format IDs are one plus the index in `win32/windowscodecs/formats.js` FORMATS. Zero means
unknown. WIC colours are 0xAARRGGBB. The palette and table hold up to 256 u32 colours each.

* **WIC_FORMAT** is a diagnostic for all 49 × 49 known `from, to` pairs. It returns
  conversionOf's HRESULT and publishes source metadata even for UNSUPPORTEDOPERATION.
  `result` gives the default CanConvert flag. `size, count, alpha` give source bits per
  pixel, channel count and explicit alpha. `mode` bit 0 means indexed, bit 1 linear.
  `representation` is indexed 1, unsigned 2, fixed 4 or float 5. IDs 40–42 and 44–49
  support identity and raw transforms only. The codecs cover packed indices and grey,
  555/565/5551/101010, alpha, RGB/BGR with padding, straight and premultiplied RGBA/BGRA,
  8/16-bit channels, float, half and CMYK32.
* **WIC_INITIALIZE** checks the same pair for IWICFormatConverter.Initialize and publishes
  the same fields only on success. This is the format check before palette selection
  and COM state changes. Both commands return COMPONENTNOTFOUND for an unknown target
  or UNSUPPORTEDOPERATION for an unknown source with a known target, without writes.
  For 1bppIndexed to 64bppCMYK both return UNSUPPORTEDOPERATION. WIC_FORMAT writes
  `size=1, count=1, alpha=0, mode=1, representation=1, result=0`. WIC_INITIALIZE
  preserves all input and output words for retry.
* **WIC_CAN_CONVERT** takes `from, to` and writes only `result`. The default converter
  answers S_OK with 1 or UNSUPPORTEDPIXELFORMAT with 0. For example, BGRA to GrayHalf
  passes Initialize but CanConvert answers 0. Format 0 denotes an unknown GUID. Null
  argument pointers remain the adapter's E_INVALIDARG check.
* **WIC_MASK** takes `from`, channel `mode`, guest buffer `size` and optional dest.
  Returns mask bytes in dest and length in `result`. The channels follow storage order.
* **WIC_CONVERT** takes source `columns, rows, pitch, from`, crop `x, y, width, height`,
  destination `to, stride, size` and optional source `palette, entries` and destination
  `table, count`. Pitch and stride are bytes. `bottom_up` and `reversed` independently
  reverse input and output row order. Guest size covers through the last active byte.
  Row gaps stay untouched. Identity preserves padding and the last byte of a byte-aligned
  crop. Unaligned 1/2/4-bit crops are repacked MSB first with zero tail bits. The JS
  converter discards `dither` and the alpha threshold. This path likewise uses nearest
  colour including alpha, with the first entry winning ties. An absent palette reads as
  opaque black and an empty target table gives index zero at the row-codec boundary.
* **WIC_FLIP** and **WIC_SCALE** use those same fields with identical formats. Crop in
  output coordinates. Flip mode is clockwise quarter turns plus horizontal 8 and
  vertical 16. Scale uses `scaled_width, scaled_height`. Mode zero, indexed and opaque
  layouts use nearest centres. Other modes integrate source overlap weighted by alpha.
* **PREMULTIPLY** uses the crop fields with both formats 17 (BGRA), rounding products
  to bytes. **SCAN_ALPHA** scans `size` source bytes starting at stream phase `offset`
  and accumulates the nonzero fourth-byte flag in `alpha`.
* **PREDEFINED** writes type `mode` (2 through 12), with optional transparent `alpha`,
  to dest. A nonzero `count` limits available slots. **MEDIAN** reads the WIC source
  and, for indexed pixels, its `palette, entries`. It never needs `table`. It stably
  splits the widest channel into up to `count` boxes (1–256) and
  writes colours to dest. Alpha 0 includes all texels, 1 excludes alpha below 128 and
  appends transparent if present, 2 reserves a transparent slot unconditionally as in
  InitializeFromBitmap (count at least 2). Reserve count words, or two for mode alpha 1
  with count 1. Both commands return the written colour count in `result`.
* **PALETTE_INFO** reads `mode, palette, entries` and reports black/white, grey and
  nonopaque in bits 0, 1, 2 of `result`. **NEAREST** reads `palette, entries, key` and
  returns the index in `result`.

## D3DX9 commands

Use guest D3DFORMAT numbers. Codecs cover 20–26, 28, 30, 32–34, 36, 50, 51, 60, 63, 64,
81 and DXT1–5. DXT2/4 use the DXT3/5 codecs. BC1 punch-through uses alpha below 128.
The encoder replicates edge texels, fits 565 endpoints and refines the fit once.
Pitch, stride and row reversal refer to block rows for compressed buffers.

* **TEXELS** decodes to BGRA and encodes into the requested format even on identity.
  Source `columns, rows, pitch, from` describe the selected area. `x, y` offset its
  start in src, rounded down to a block for BC. Dest starts at the selected target
  origin and uses `width, height, stride, to`. Row flags work as for WIC. Resizing picks
  the texel under each centre. A nonzero `key` matches all four ARGB bytes and replaces
  that texel by transparent black. P8 input (41) requires 256 RGBA palette entries,
  ignoring their flags byte. **SURFACE** uses native bytes on equal size and format with
  zero key. It additionally accepts 31, 35, 111–116 for that exact copy and rejects P8.
* **FILTER** takes one texture or cube face's locked top level in `src`, with
  `columns, rows, pitch, bottom_up, from`. `kind` is 3 for 2D and 5 for cube.
  `level` is a full u32 top index. Only 0xffffffff means level zero by default.
  `levels` is the total level count. An index outside the chain returns D3DERR_INVALIDCALL.
  Dest gets packed lower levels only. Low byte of mode 1/2 picks centres, 3–5 or DEFAULT
  halves the preceding working BGRA, rounding four samples with +2 before shifting.
  Filtering a volume (kind 4) returns E_NOTIMPL. For a 3×1 to 1×1 reduction the WIC
  area filter visits all three with alpha weighting, D3DX halve averages the first two
  including alpha independently, and point takes the middle one.
* **TEXTURE** takes tightly packed stored levels of one face, starting at `columns, rows`.
  Here `file` is the original D3DFORMAT, `from` the stored format, `stored` the available
  level count and `count` the reported mip count. Set requested `width, height, levels,
  to, key, kind`. DEFAULT is 0xffffffff, DEFAULT_NONPOW2 0xfffffffe, FROM_FILE 0xfffffffd.
  Matching native levels pass through when unkeyed. Missing levels use the previous
  decoded plane, or sample the top after a native copy. Includes level zero. As in
  textureOf, an unwritable explicit target becomes format 21 and sets `adjusted` for
  the owner to report. Volume input (kind 4) takes `depth` and `requested_depth`,
  preserves dimensions and stored slices, sets `adjusted` for a resize request,
  ignores the key, and rejects an unwritable target. Volumes are level-major with the
  front slice first. FILTER and TEXTURE publish `width, height, to, result, size` for
  the normalized dimensions, format, level count including top and bytes actually written.
* **REQUIREMENTS** takes `kind, width, height, depth, levels, usage, to`, TextureCaps
  in `caps` and `max_width, max_height, max_depth`. It normalizes the dimensions,
  levels, usage and format in place, applying square and power-of-two rules, caps then
  BC alignment. Zero limits are unbounded. **CANDIDATES** writes ordered u32 formats
  for `from` into dest with length in `result`. Device format checks belong between
  candidate generation and normalization. **PROFILE** takes `kind` 0 for vertex or 1
  for pixel and shader version `from`. Returns the profile version or zero in `result`.
* **FILL_PLAN** takes `kind, to, width, height` and for kind 4 also `depth, slice`.
  Each row-major dest record is cleared FLOAT4 output, FLOAT2 centre, FLOAT2 texel size.
  Volumes use FLOAT3 for both vectors. Record size in `result` is 32 or 40 bytes.
  **FILL_PACK** takes the corresponding record size in `mode`, or 0 for plain FLOAT4
  output. Use the TEXELS geometry fields with equal dimensions, zero key and no source
  format. The first 16 bytes of each record contain callback results in RGBA order.
  Targets 111–116 preserve float words or use D3DX's finite exponent-31 half conversion.

## File and sample commands

**IMAGE_INFO** and **IMAGE_LEVEL** take a complete BMP or TGA, a raw DIB with mode 1,
or a DDS with a declared total length in src.bytes. A resident prefix of 128 bytes is
sufficient for DDS information. The declared length must cover the top, the P8 table if
needed and every mip of every cube face. Missing optional lower 2D or volume levels
reduce `stored`. A level read needs the prefix through that `face, level, slice` only.
It copies into caller-owned dest, independent of the file after success. DDS retains
compressed, signed, deep and volume formats. Other levels become BGRA. P8 DDS consumes
the flags byte as alpha. TGA handles indexed, grey, truecolour, origin flags and RLE.

File commands publish original `columns, rows, from`, selected `width, height, to`,
`depth, kind, levels, stored` and `file` (BMP 0, JPG 1, TGA 2, PNG 3, DDS 4).
`result` is the packed pixel byte count, zero for information. DDS also sets `offset`
to the selected file position or zero on an information query.

**WIC_BITMAP** takes BMP or DIB and writes WIC pixels and a separate WIC palette in
table, reporting `entries`. It accepts 2-bit indices and RLE4/8 in addition to the DX
bitmap depths. BI_RGB32 preserves the unused byte as WIC 32bppBGR. D3DX makes the
alpha opaque. Standard alpha bitfields give WIC BGRA. Unusual masks expand to WIC BGR
with a cleared high byte.

**WIC_PNG** and **D3DX_PNG** take unfiltered packed samples in src, big-endian at
16 bits, with `columns, rows, pitch, mode` (PNG colour type), `depth` (sample bits),
PLTE triples in `palette, entries` and tRNS bytes in `table, size`. Dest is packed.
Invalid colour/depth pairs or missing indexed PLTE return WINCODEC_ERR_UNKNOWNIMAGEFORMAT
for WIC and D3DXERR_INVALIDDATA for D3DX. A declared but incomplete PLTE returns NEED_PALETTE.
WIC appends `count` palette words after the `result` pixel bytes. WIC leaves truecolour
RGB without alpha even with tRNS. Keyed grey becomes indexed or 16-bit RGBA. D3DX
compares keys at original precision and emits BGRA. **WIC_JPEG** and **JPEG_SAMPLES**
take interleaved components with `columns, rows, pitch, stride, count` (components),
`alpha` (Adobe marker present) and `mode` (transform). They publish image metadata
without a byte count. WIC produces grey, BGR or CMYK. D3DX produces opaque BGRA.

## Separate gate

`images.itest.js` needs the central registry entry and freshly generated bytes. Run
alone with the workspace preload, test concurrency 1, a memory64-capable Node and
Cellar. The wide run reserves 4 GiB, reaches small windows, puts command, scratch and
bindings above 4 GiB, guards their low address aliases and transfers both ways across
the 4 GiB boundary. The D3DX device fixture uses low addresses at both pointer widths.
All inputs are synthetic. The gate checks component info, CanConvert, conversionOf,
diagnostics and the Initialize format check across all pairs. It calls COM Initialize
on each rejected pair, checks GetPixelFormat and exercises a retry through success.
It also uses the real row codecs, WIC transforms, image readers and D3DX device
handlers. It compares command words, active bytes, row padding, guards and repeated
refusals. The source digest and import names are checked.
Build, mutation runs and verification of the generated Wasm are central work.

## НЕ НАПИСАНО

* Runtime activation, GUID and COM object ownership, locks, driver calls, device probing,
  shader string allocation, transfer to guest callbacks, file/cache lifetime, loss reporting
  and translation from discontiguous guest frames into pinned bindings. Fill planning and
  packing are separate operations. No production JS code dispatches or resumes them.
* PNG parsing, inflate, defiltering and Adam7, JPEG entropy decoding, IDCT and upsampling.
  Encoded PNG/JPEG return UNSUPPORTED at the file boundary. The sample commands start
  after those steps. No GIF, ICO, TIFF, other WIC container decoders, metadata, DPI,
  colour management or encoders. The WIC bitmap command assumes BMP was identified.
* Binding limits above apply even when JS could allocate larger objects. DDS accepts
  at most 32 levels and positive signed dimensions. Invalid or overflowing layouts
  can be refused earlier than JS. An unrepresentable power-of-two or signed BC
  alignment in REQUIREMENTS returns UNSUPPORTED. Mip output is contiguous, with
  per-lock pitches handled by SURFACE. Individual calls do not make a multi-face
  operation atomic.
* The sRGB power function uses range reduction and scalar series without a math import.
  Equality to the JS engine's exponentiation is unproven at rounding boundaries or
  for exceptional floating-point input. No timing or binary-size claims.
