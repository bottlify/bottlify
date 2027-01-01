# OpenGL context state on the engine thread

Off by default. This module has no imports from the renderer, no GPU calls and no dispatch
from the current OpenGL entry points. Activation belongs to the owner of the whole subsystem.
Only the gate imports the old context.

## Entry and ownership

`openGlContexts(run, report)` in `context.js` instantiates one module per engine thread with
`system/rust-module.js`. Each `create(major, minor, profile, flags, extensions, compatibility)`
places one context in the run and returns a positive number scoped to this owner. Supply
the chosen GL profile and flags, the unfiltered extension count and a 0/1 for the presence
of GL_ARB_compatibility. Rust filters the count.

Pass the context number to each call. Rust resolves it through a directory in the run.
Numbers increase up to 0x7fffffff and never wrap. `owner.word(id)` gives the current placement
for diagnostics. `give(id)` unlinks the context before returning its place. A later context
can use that place immediately. Calls with a retired number fail even then. Both `give` and
`close` are idempotent. Close the directory after giving back all contexts.

```js
const owner = openGlContexts(run, report);
const gl = owner.kernel;
const id = owner.create(4, 6, 2, 0, 0, 0);
try
{
    checked(gl.attach(id, width, height, 1, 24));
    checked(gl.glEnable(id, depthTest));
    checked(gl.glPushMatrix(id));
    checked(gl.glTranslated(id, 1, 2, 3));
    checked(gl.glPopMatrix(id));
    checked(gl.glGetIntegerv(id, viewport, lo, hi, room));
    checked(gl.glGetError(id));
}
finally
{
    owner.give(id);
    owner.close();
}
```

For direct wasm imports the first argument is the extra directory word number, then the
context number and the same arguments as above. The placement owner calls `start(root, bytes)`
with a fresh directory of `directoryBytes()` bytes. Each `init(root, head, bytes, ...)` takes
a separate, exclusive, eight-byte aligned place of `contextBytes()` bytes by word number,
followed by the six creation arguments. Its first word holds `contextLayout()`. Only the
first attachment sets the drawable-dependent state. `release(root, id)` returns the place
as an unsigned word number, zero if already gone. Call `finish(root)` before giving the
directory back. Only the trusted placement owner may initialise or release these places.

Typed queries take `(id, pname, lo, hi, room)`. The last three words grant an exclusively
writable contiguous byte span in the run. The caller must translate the guest address and
grant only writable guest data. In particular **no grant may include another context, a
directory, or any other engine allocation**. A raw guest pointer alone is insufficient.
Rust checks the complete access against room, memory size, overflow and overlap with
the directory, every live context and every reserved immediate record in it. The grant
protects all other places. A null destination suppresses the write. A positive result
is the number of components written.
Integer64 writes two words per component. No i64 crosses the call boundary. Other GL
calls return zero except IsEnabled and GetError.

A GL error sets only the first pending error. GetError consumes it even inside Begin, as in
the reference. Negative answers require action by the caller before continuing.

| Status | Meaning |
| --- | --- |
| -1 | Invalid context place, layout or creation inputs |
| -2 | Invalid address or span, including short output. No bytes written |
| -3 | Unsupported operation |
| -5 | Short glArrayElement input. Ask arrayElementBytes for the total |
| -9, -10, -11 | A fixed vector needs 1, 2 or 3 input bytes respectively |
| Other negative answers | The magnitude gives the total grant required in bytes |

### Immediate mode ABI

`owner.immediate` holds the new entries. Its glBegin and glEnd are the same functions
as on `owner.kernel`. Both tables use one context number and error flag. Direct wasm
callers prepend the root word to context calls. All addresses below are absolute byte
addresses split into low and high words. Room is a nonnegative i32 in bytes. Use fresh
places from contextBytes() and directoryBytes(). The original context prefix is unchanged.
The directory version distinguishes contexts with the appended immediate state and stacks.

1. Call `glBegin(id, mode)` with POINTS through POLYGON. Only one primitive per context
   can be open. A nested Begin and a stray End raise INVALID_OPERATION. An ordinary
   vertex outside Begin is ignored. The core and forward-compatible restrictions still
   apply. A successful empty End requires no place and leaves output untouched.
2. Grant one exclusive, stable, readable and writable span with
   `reserveImmediate(id, lo, hi, room)`. This can precede Begin. For a known count use
   `owner.immediateBytes(mode, count)`, zero for an empty primitive, -2 for an invalid
   mode or unrepresentable record. The largest possible grant is 0x7fffffff bytes.
   Reservation needs space for the header and any vertices already written.
3. Give vertices and current values. A vertex writes directly after the header and any
   previous vertices. A short record returns the negative size needed through this
   vertex. For a short record at End the size includes all indices. Grow at the same
   address or call reserveImmediate with a disjoint place. Rust copies only accumulated
   vertices when moving. Release the old place after the reservation succeeds and retry
   the refused call. Neither a shortage nor a bad span changes the primitive, error,
   work bytes or destination. Check negative statuses before calling `checked`.
4. `pendingImmediateBytes(id)` gives the complete size at this point, including indices,
   or zero outside Begin. Use it before End to distinguish an empty stream from old bytes.
   A successful `glEnd(id)` returns zero and releases the grant. Publish a nonempty
   record only after success. The caller retains its storage until every reader is done.
   A later primitive needs a fresh grant. Releasing a context abandons an unfinished
   stream. The placement owner remains responsible for the record allocation.

The split input grant for a vector replaces its pointer, after any unit, attribute index,
type and normalisation arguments. Float scalars are f32, doubles f64, integer arguments
one word narrowed in Rust. Integer colours and normals use the signed (2x + 1) or
unsigned x divided by the unsigned maximum of that width. The default fourth component
is one. Fixed vector shortages are for input when the magnitude is at most 32. The two
glRect vector grants each cover a pair of components, checked in argument order. A Rect
requires a reservation for a four-vertex POLYGON and completes it in one call.

- Use glVertex2/3/4, glColor3/4, glNormal3, glTexCoord1/2/3/4, glIndex, glEdgeFlag,
  glRect and their vector forms with the OPENGL32 type suffixes. Use the ARB spelling
  for glMultiTexCoord and conventional floating generic glVertexAttrib forms, EXT for
  glSecondaryColor, glFogCoord and their array pointers. The I, L and packed P families
  use unsuffixed core names. Generic getters take `id, index, pname, lo, hi, room`.
- Current attributes stay in f64. CURRENT_BIT saves both colours, colour index, normal,
  fog coordinate, all 16 server coordinates and the 16 generic vectors. glTexCoord writes
  unit zero. The active unit selects the query. LIGHTING_BIT saves the provoking
  convention. The reference accepts edge flags without changing a query or a vertex
  lane. Querying 0x0b43 gives INVALID_ENUM.
- Conventional gl*Pointer and glInterleavedArrays replace the pointer by `lo, hi`.
  They store an address without reading it. glGetPointerv and glGetVertexAttribPointervARB
  write one pointer of the memory's width. CLIENT_VERTEX_ARRAY_BIT saves shapes, addresses,
  enables and client unit. Generic queries see the conventional aliases.
- `glArrayElement(id, index, lo, hi, room)` grants one readable span covering all
  enabled elements at this index. `arrayElementBytes(id, index, lo, hi)` gives the required
  size from that base. On -5 extend the input and repeat. On a short record extend the
  reservation and repeat. ArrayElement changes currents even outside Begin. Only an
  enabled vertex array emits a vertex. The reference skips edge and index arrays.

### Record layout

The owner exposes `immediateLayout`, `immediateHeader`, `immediateStride` as numbers
from the corresponding zero-argument wasm exports. Each record is self-contained geometry.
Its eight little-endian u32 words precede the canonical vertices and any u32 indices.

| Word | Meaning |
| --- | --- |
| 0 | 0x474c4901 |
| 1 | Total bytes including header and order |
| 2 | Original GL mode |
| 3 | List topology as GL_POINTS, GL_LINES or GL_TRIANGLES |
| 4 | Number of vertices supplied |
| 5 | Bytes per vertex, 192 |
| 6 | Byte offset from record start to the index list or end |
| 7 | Number of indices |

The 48 f32 lanes are position, primary and secondary colour (four each), normal
(three), fog (one) and four coordinates for each of units zero through seven.
POINTS, LINES and TRIANGLES use the original count with no indices. For all other modes
use the index count, including zero for an incomplete primitive. Order follows
`gpu.js` drawCanonical and `gpu-layout.js` expandMode, including the closing line,
alternating strip winding, fan origin and both quad diagonals. That path does no
lastProvoking permutation. Generic attributes and colour index remain query state.

### Matrix and lighting ABI

Use the GL name and the numeric signature with the context number first. An input pointer
becomes `lo, hi, room`, a contiguous readable grant at an absolute byte address, with both
halves passed even on wasm32. Null input is invalid. The grant must stay stable for the
call. For a short input, supply the required room at that address and repeat the same call
before passing the result to `checked`. Neither state nor guest bytes change on refusal.
All other negative answers stop the operation.

- `glLoadMatrixf(id, lo, hi, room)` reads 16 unaligned floats. The double, multiply and
  transpose forms follow the same convention. Float scalars enter wasm as f32. Double
  scalars, including all six arguments of glOrtho and glFrustum, enter as f64.
  glTranslatefv, glScalefv and glRotatefv read record arguments as consecutive floats.
  glOrthov and glFrustumv read six doubles. These helpers take the same grant as a load.
- `glLightfv(id, light, pname, lo, hi, room)` and the material forms read one, three or
  four components according to pname. Light model and fog have only pname before the
  grant. Integer colour inputs use the signed GL mapping. glClipPlane reads four doubles.
  GetLight, GetMaterial and GetClipPlane use the corresponding output grant.
- `matrixVersion(id)` returns a double for diagnostics. A successful load, multiply or pop
  advances it only when a current value compares unequal, as in matrix.js. Matrix storage,
  work cells and stack levels are included in `contextBytes()`. Layout 0x474c4303 replaces
  0x474c4302. Create new contexts when switching module versions.

### Rotation profile

At open the placement owner samples host trigonometry once. Rust compares three f64
answers exactly and records the result in the run's directory. The choice cannot change
after the probe or the first context. Each instance has its own directory. No rotation
calls host math. No platform or version string determines support.

Direct wasm owners still call `start(root, bytes)` and `init` with their existing arguments.
Between those calls, invoke `probeRotation(root, cosA, cosB, sinC)` once. Compute each
radian argument as `degrees * Math.PI / 180` in that order. The three angles in degrees
are 55.43773247860372, -420.7405660673976 and 11311962.003819644. A zero status means
the probe was recorded. An omitted or unmatched probe leaves rotations unsupported.
The directory layout is 0x474c4403. Always use `directoryBytes()` for placement.

Both profiles keep ordinary GL validation, including Begin and core restrictions.
Otherwise glRotatef, glRotated and glRotatefv on an unmatched profile return -3 before
changing any matrix, work cell, version or error. The public owner reports
`rotationOperation()` (0x524f5441) and throws. The other transforms remain available.

For a missing entry point call `owner.unsupported(operation)` with its numeric identifier.
It reports the loss through the optional `report(operation, status)` and throws. The raw
`unsupported()` export returns -3 to a wasm caller. A nonfinite integer64 result also returns
-3 with the output untouched. The public entry reports that failure by pname and throws.
A 32-bit integer query follows the reference's ToInt32 conversion and writes zero for each
nonfinite component. No call continues in a JS implementation.

## Implemented

- All 468 records of the initial state table, version and profile queries, live matrix
  and stack queries, and the extra numeric answers of the context installers.
- Modelview (32 levels), projection (2) and all 16 server texture units (2 each). Mode,
  push, pop, identity, loads, right multiplication, transposes, translation, scale,
  rotation, orthographic and perspective projections. Products sum from positive zero
  in column order. TRANSFORM_BIT saves mode and eye planes. TEXTURE_BIT selects the
  active unit on restore. Neither group rolls back matrix contents or depths.
- Eight lights, two material faces, light model, colour material selectors, fog and six
  clip planes. Light positions, directions and inverse-transposed planes use modelview
  at setter time. Material setters work inside Begin. LIGHTING_BIT and FOG_BIT preserve
  the corresponding records.
- glGetBooleanv, glGetIntegerv, glGetFloatv, glGetDoublev and glGetInteger64v, including
  normalised integer colours, masks, vectors and invalid enums.
- glEnable, glDisable, glIsEnabled and glGetError. All 84 server enables, per-unit texture
  targets and generation, eight client enables and separate coordinate arrays. Unit selectors
  use the context's glActiveTextureARB and glClientActiveTextureARB names.
- Both attribute stacks, 16 levels each. The Rust field groups in `attributes!` and the
  immediate rows share the same stack indices and masks. Unrelated bits save nothing. ENABLE_BIT
  restores texture enables across units. TEXTURE_BIT also restores the active unit.
- Viewport, scissor, depth range, clear values, depth and colour masks, blend functions and
  equations, alpha and depth functions, logic op, culling, winding, polygon mode and offset,
  clip control, point and line parameters, shading, sample coverage and masks, pixel stores.
- Immediate records, current attributes, packed and vector inputs, conventional client
  arrays, interleaved formats and ArrayElement, with the restrictions above.

## НЕ НАПИСАНО

- Rotation on unmatched numerical profiles, including the observed Apple ARM64 Node
  24.24 and 26.15 results. The probe distinguishes the observed profiles. It cannot
  prove equivalence for an arbitrary new math library. On the supported profile a nonzero
  axis with nonfinite radians or magnitude above 524288 radians also stops with -3.
- Converting nonfinite values to integer64. The JS export throws RangeError before its
  guest write. Rust refuses the whole query as unsupported, including mixed vectors.
- Next, display lists need owned argument bytes, compile and execute modes, replay and
  nesting limits. Object namespaces then need context and share-group ownership, generation,
  binding, deletion and reuse for textures, buffers, VAOs, framebuffers, samplers and queries.
- WGL selection and sharing, runtime reporting, framebuffer and program validation,
  scene and object snapshots, command-ring publication, replay and GPU submission.
  The immediate record can be assembled without a drawable. It carries no draw state.
- DrawArrays, DrawElements, buffer-backed arrays, discontiguous readable grants, generic
  pointer setters, divisors, indexed bindings and instancing. Translation and lifetime of
  guest addresses belong to the caller. A translated address is what pointer queries return.
- Applying lighting and colour material, evaluators and pixel maps, derived draw matrices,
  remaining setters, indexed state and queries, strings and debug callbacks.
- Textures beyond unit selection and enables, transfers, programs, shader state, debug
  logs, queries and synchronisation.
  Their initial answers apply only until the first unsupported operation, which stops here.
- Attribute data for the above parts and copying attributes between contexts. The stacks
  cover the mutable state listed above. No GPU calls arise in these entries.

## Gate

Central runner only. Regenerate glContext for both widths with rustc 1.100.1 before
running the five integration files with the installed Cellar. Run one test at a time
across both machines, outside measurements. The VM lock alone cannot coordinate hosts.

```sh
while [ -e /tmp/bottlify-measure ]; do sleep 15; done; nice -n 19 flock /tmp/bottlify-heavy \
    env CARGO_NET_OFFLINE=true TMPDIR="$PWD/modules/core/src/layers/graphics/opengl/context-rust" \
    node --input-type=module -e '
import { buildPart, PARTS } from "./modules/core/scripts/build-rust-bytes.mjs";
import { writeFileSync } from "node:fs";
const p = PARTS.glContext;
writeFileSync("modules/core/src/" + p.target, buildPart(p));'
cd modules/core
while [ -e /tmp/bottlify-measure ]; do sleep 15; done; nice -n 19 flock /tmp/bottlify-heavy \
    node --import ../cork/src/testing/workspace.preload.js --test --test-concurrency=1 \
    "src/layers/graphics/opengl/context-rust/*.itest.js"
```

The gate compares answers and guarded output buffers on both widths. It exercises
five version/profile settings and interleaves three contexts for each of 24 seeds. A separate
test uses actual shared memory above 4 GiB, with a different live output at the low address.
The DLL gate calls OPENGL32 handlers for low-byte booleans, signed zero and nonfinite
values, both matrix widths, lights, materials, fog and clip planes. The lifetime gate
verifies actual placement reuse and retained calls after release. The matrix gate walks
every stack and runs 16 further seeds of 300 turns on three contexts. It retries every
short grant length on all eight matrix loads and multiplies. It checks full matrices for
20,000 random angles and axes at both scalar precisions, plus a double sweep near quadrants
and at large angles. Unmatched hosts must report every refusal. The gate also injects the
two observed profiles and individual sample mismatches on both widths.

`immediate.itest.js` exercises the OPENGL32 handlers with a capture of drawImmediate's
actual pieces. It compares all bytes including guards, typed queries, errors, counts,
topology and order for all ten modes across 16 seeds per width. The 131-vertex case
crosses two piece boundaries. The memory64 case uses a reached place above 4 GiB with
live guards at the same low word. Refusals compare state and destination twice, including
record relocation, a short End, short inputs, aliasing and invalid state. A five-vertex
QUAD_STRIP retries End with 1015 bytes, then succeeds with 1016 bytes both in place and
after a move. The fifth vertex stays in the record but only the first four form triangles.
No GPU is needed.
