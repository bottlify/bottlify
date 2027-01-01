# FX10 on the W6 D3D10 and D3D11 device

`effect10` is dormant. Its only Rust source is `lib.rs`. The central build entry uses
`effect.bytes.js`, name `EFFECT10`, `own: ['-C', 'jump-tables=no']` and no function imports.
`effect.js` instantiates `EFFECT10_32` or `EFFECT10_64` over Cellar and places a reservation
named `effect`. `createEffects(run)` returns the Wasm exports themselves. Only setup allocates
JS objects. The fixture and the command consumer in the gate are test code.

## Places and ownership

One engine writer runs a call to completion. The device and its resource owner outlive every
effect, pool, borrowed handle and unconsumed command. All boundary scalars are i32.
`w`, `dev` and `pool` are unsigned **word indices**. A span is three arguments
`lo, hi, bytes` with an unsigned split **byte address**, including on memory32 where hi is zero.
An empty span can use address zero. Data can be unaligned, is little endian and can cross 4 GiB.
Use dedicated, resident, disjoint reservations. A caller must grant only memory it owns.
Rust checks linear bounds, device and resource tables, resource storage, W6 external places,
the current effect and its pool, and overlap of simultaneous spans. It cannot enumerate unrelated
Cellar reservations. Checksums guard against damage to engine-owned words. Never expose the
reservations themselves as writable guest memory.

1. `required(dev, isPool, pool, source, asked)` validates the FX10 container and returns the
   required bytes (>4). `asked` is the full input length. `isPool` is 0 or 1. A nonzero pool
   must be an existing pool on that device. A pool cannot itself import another pool.
2. `placeEffect(run, bytes)` returns `{ word, bytes }`. Call
   `open(w, bytes, dev, isPool, pool, source, asked)` with the same stable input. It validates
   again, copies the FX10 chunk, expands packed defaults, creates the complete child table,
   builds string and input signature copies and retains the pool. Reuse the source immediately.
3. Resolve `pending` creations, including in the pool, before use. Consume every successful
   command result exactly once in order, before another operation can invalidate its IDs.
4. `release_bytes(w)` includes a four-byte reference count and eight bytes per drop on final
   release. `release(w, out)` writes the new count then the drops. It decrements the pool on
   final child release, includes any final pool drops and clears each finished place. After
   consumption, return each finished place with `run.give(word * 4)`. Never reuse stale handles.

The private place has a 512-byte header including expression and descriptor scratch, the
word-rounded FX10 chunk and variable-size rows. A row is 80 bytes followed by owned storage
or an image fragment. Offsets and links are relative to the owning place. Handle 32 denotes
the effect. Other live handles encode a row, bit 29 for its canonical type and bit 30 for a
pool handle relative to a child. They are scoped to this effect lifetime. Shared writes go to
the original pool. Invalid objects are stable per kind and report false for IsValid.

| Invalid handle | Kind |
| --- | --- |
| 0..4 | variable, scalar, vector, matrix, string |
| 5..9 | SRV, RTV, DSV, constant buffer, shader |
| 10..13 | blend, depth-stencil, rasterizer, sampler |
| 14..16 | technique, pass, type |

## Queries and variables

`image(w, out)` writes the unstructured data, padding, distinct copies of annotation strings,
then global strings and standalone ISGN containers in construction order. String, shader and
signature offsets use this image, or the pool image for shared handles. For a pass signature,
use the owner of the selected vertex shader. `N = 0xffffffff` denotes null. Name codes
`N-1` through `N-6` mean cbuffer, tbuffer, $Anonymous, vertexshader, geometryshader, pixelshader.
`N-7` represents the runtime's empty string.

`lookup(w, parent, role, mode, index, name)` returns a handle. Roles 1..7 select buffer,
global, member, element, annotation, technique and pass. Mode 0 selects a zero-based index
with empty name span. Mode 1 compares exact name bytes. Mode 2 compares semantics after
uppercasing both sides as in JS. FX10 strings and guest LPCSTRs use one Latin-1 code unit
per byte, including C1 controls. The comparison handles sharp s expanding to SS on either
side, accented letters, micro sign and y with diaeresis. The first matching declaration wins.
Omit the terminator. Type member lookup returns the member type. Misses return the invalid
handle for that interface. Anonymous shaders have role 8 and are obtained from pass descriptors.

`property(w, id, op, arg)` returns a word. Use zero for unused arguments.

| Target | Operations in order |
| --- | --- |
| Effect 0..5 | valid, kind, image bytes, optimized, is pool, references |
| Effect 6..10 | Optimize, AddRef, Apply serial, device word, FX version |
| Child 0..4 | valid, kind, As(arg), type, parent constant buffer |
| Child 5..10 | backing bytes, dirty, name, semantic, role, shader stage |
| Type 11..12 | member name and semantic at index arg |

Optimize hides techniques and passes by name, their names in descriptors, annotations on
lookup, and shader bytecode and counts in public reflection. Previously issued handles survive.

`describe(w, id, op, index, element, out)` writes the following in words except where noted.

| Op | Result |
| --- | --- |
| 0 effect | is child, local and shared buffer counts, local and shared global counts, techniques |
| 0 type | name, class, SVT, elements, members, rows, columns, packed, unpacked, stride |
| 0 variable | name, semantic, flags, annotations, buffer offset, explicit bind point |
| 0 technique | name, passes, annotations |
| 0 pass | name, annotations, IA signature offset and size, stencil, sample mask, four floats |
| 1 pass | shader variable and array index for state 6 VS, 7 PS or 8 GS in index |
| 2 state | native blend, depth, raster or sampler store of 68, 52, 40 or 52 bytes |
| 3 shader | input signature, inline, bytecode, byte count, SO declaration, input and output counts |
| 4/5 shader | input/output element name, index, system value, component type, register, masks |
| 6 shader | internal bytecode copy, also available after Optimize |

Shader and state indices walk forward from the named slot across variables of the same kind.
Non-null inline shaders follow globals. The anonymous null variable is shared per stage.
Variable flags use 1 pooled, 2 annotation and 4 explicit binding.

`values(w, id, write, format, start, count, data)` reads with write 0 and writes with 1.
Format 0 measures bytes, clipping to the backing store including neighbours. Formats 1..3
transfer float, int and BOOL components by element. BOOL to BOOL preserves the word. Formats
4 and 5 transfer matrices normally and transposed, 16 words per matrix, preserving untouched
output components. Format 6 reads string offsets, N-7 past the end. Typed offsets follow
`effect-values.js` including stride, dropped writes and zero reads past storage. Buffer writes
mark the owning buffer dirty. Annotations have independent storage.
`expression(w, input, out)` takes a byte length followed by CTAB/CLI4/FXLC DXBC and writes
the sixteen result words. The same evaluator resolves live state values and index expressions.
The low 16 token bits count lanes independently of operand count. Lane-wise operations execute
in order up to the destination boundary, including overlapping moves. Temporary registers
hold 64 words and results hold 16. Reads past either return zero, writes past either are
discarded and zero-width moves do nothing. Dot products reduce all requested components.
Swizzled dots take paired operand lists bounded by the FXLC chunk. Before evaluation Rust
checks the entire instruction stream, including relative indices, tables and operand lengths.
An incomplete input grant returns 2. A malformed instruction in a fully granted standalone
expression returns -1. Neither refusal writes output or changes scratch.

## Device commands

The checked W6 layouts are device `0x44310001` and resources `0x52310002`. Never edit them
from the effect. All records own their payload. Device IDs keep the original W6 generations.

* `pending(w, after)` returns the next local handle needing creation or replacement, or zero.
  Start at zero. `creation(w, id, out)` with zero output bytes queries the full size. Otherwise
  it writes `[op, kind, payloadBytes, handle]` followed by the descriptor or shader. Op 1 is
  resource create, dimension 1. Op 2 is device create_shader with VS/GS/PS numbered 0/1/2,
  SO zero and a separate retained byte reservation. Op 3 is create_state with kind 1/3/4/5
  for blend/depth/raster/sampler. Adopt the resulting creation reference. Recheck pending
  after changes to expression inputs. State comparison follows W6 canonicalization.
* `bindings(w, id, op, start, count, expected, input, out)` takes one ID per input element
  for setters. Use expected stage or N. Count is at most 65535, exactly one for buffers,
  shaders and states. Output pairs are `[id, object_ref operation]`, zero pair for no action.
  Get (0) produces count AddRefs (1). Set views or override buffer (1) produces count AddRefs
  then count Releases (2). A zero override restores the internal buffer. Adopt (2) transfers
  one existing creation reference and emits the old Release. Release records use the same pairs.
* `mask(w, passOrTechnique, out)` ORs capture bits into a 76-byte D3D10 state block mask.
* `apply_bytes(w, pass)` returns the exact size (at least 16). `apply(w, pass, flags, out)`
  ignores flags like the reference. Both walk the assignments, check the pipeline, selected
  objects, ranges, buffer leases and batch capacity, and restore temporary marks on refusal.
  Success publishes `[0x46580001, totalBytes, deviceWord, serial]` and packets in file order.
  Each packet starts with `[op, payloadBytes, start, count]`. Op 100+k carries the input of
  `set_slots(dev, 0, k, start, count, 0, payload, empty)`. Op 16 carries W6 UpdateSubresource
  with `[id, 0, 0, 0, 0, byteCount]`, six zero box words and the inline buffer bytes. Each dirty
  internal buffer uploads once, even across stages. An override preserves the pending upload.
  The consumer must reserve a disjoint W6 batch, issue command 16, transfer the bytes via
  the owner and acknowledge that batch before the next upload. Keep IDs and payloads live
  until consumption. The serial and dirty changes commit with publication.

Status calls return 0 on success. A short input returns 2, short output 3, missing or changed
device object 4. Retry after supplying the missing grant or creation. Negative statuses include
-1 unsupported, -2 bad range or overlap, -3 damaged/expired state, -4 busy upload, -5 exhausted
upload generation or batch room. HRESULTs use the i32 bits of E_FAIL, E_INVALIDARG and
D3DERR_INVALIDCALL. Size queries and handle/property results have their own domains.

## Gate

`effect.itest.js` needs central registration and generated effect, device and resource bytes,
the Cork workspace preload, real Cellar and a memory64-capable Node. Run it alone. The i64
case reserves 4 GiB and reaches a small window around the boundary. The source crosses that
boundary and outputs, shader storage and the pool lie above it. Both widths exercise D3D10
and D3D11. The gate uses the existing JS effect, compiler-shaped fixture writers, device and
expression interpreter. It checks seeded changes, exact image and storage bytes, identities,
invalid files, retry snapshots, short grants, descriptors, resource references, masks, uploads,
W6 replay, reapplication and final drops. The Latin-1 cases compare globals, members and
member types against the JS objects. FXLC cases include the seventeenth temporary, the last
temporary, partial reads and writes, maximal lane counts and corrupted final instructions.
Seed 9 routes the live vertex shader index through temporary word 16 before Apply.
No local build or gate run was performed here.

## НЕ НАПИСАНО

* Runtime activation, guest COM tables and pointer marshaling, device AddRef/Release around
  the effect lifetime, QueryInterface, warning/report plumbing and the production W6 consumer.
  The atomic boundary here is validation and publication of an effect command stream. No
  cross-module rollback, deferred context execution or graphics thread transport is provided.
  Only the gate replays the stream. The device must be kept stable through consumption.
* FX10 versions 4.0 and 4.1 on either device are covered. FX5/Effects11 file formats, external
  compilation, shader translation/linkage, stream-output declarations at creation, extended
  signature formats, TBUFFER shader binding, UAV and additional shader stages are outside this
  implementation. Reflection reads ISGN, OSGN and RDEF. W6 validates shader programs at creation.
  Failed materialization needs explicit handling by the consumer. JS can warn and bind null.
* Unsupported pass assignments or resource binding kinds can stop publication instead of
  JS's warning and partial application. Unknown descriptor fields can be ignored without a
  warning. Ordinary draw, dispatch, geometry, tessellation, stream output, GPU passes, hazard
  resolution and playback remain with the device, pass and graphics owners.
* Validation is stricter for malformed types, packed sizes, string ends, layouts, expressions
  and state indices. Limits include 256 MiB per place or Apply stream, nesting depth 32,
  and 65536 array elements. FXLC enforces opcode arity, nonempty input lists and complete
  CTAB records with terminated names. Lookup accepts Latin-1 bytes only. Direct element offsets
  (including scalar start), eager child creation and caller-owned ID lifetimes differ from
  guest seam conventions. NaN payloads, exceptional transcendental results and all malformed
  compiler outputs have no bit-exact guarantee. Integrity and lookup scans are linear and no
  performance measurements were taken.
