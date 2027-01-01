# OpenGL context state on the engine thread

Off by default. This module has no imports from the renderer, no GPU calls and no dispatch
from the current OpenGL entry points. Activation belongs to the owner of the whole subsystem.
Only the gate imports the old context.

## Entry and ownership

`openGlContexts(run, report, pixelBytes = 1 << 20)` instantiates one module per engine thread with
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
first attachment sets the viewport, scissor and pixel format. Every attachment updates the
frame dimensions used for reads. `release(root, id)` returns the place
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
Integer64 writes two words per component. No i64 crosses the call boundary. Setters
return zero. Predicates, GetError, list generation, framebuffer status and fence calls
return their GL answers directly. Bulk name generation returns the number written.

A GL error sets only the first pending error. GetError consumes it even inside Begin, as in
the reference. Negative answers require action by the caller before continuing.

| Status | Meaning |
| --- | --- |
| -1 | Invalid context place, layout or creation inputs |
| -2 | Invalid address or span, including short output. No bytes written |
| -3 | Unsupported operation |
| -5 | Short glArrayElement input. Ask arrayElementBytes for the total |
| -9, -10, -11 | A fixed vector needs 1, 2 or 3 input bytes respectively |
| -13 | Fixed storage, serial numbers or playback budget exhausted |
| -14 | Supply a nanosecond sample with queryClock and retry |
| -15 | A query result or fence needs the device owner |
| -16 | In owner.pixels only, supply a frame or device bytes. Handle before checked |
| Other negative answers | The magnitude gives the total grant required in bytes |

### Immediate mode ABI

`owner.immediate` holds the new entries. Its glBegin and glEnd are the same functions
as on `owner.kernel`. Both tables use one context number and error flag. Direct wasm
callers prepend the root word to context calls. All addresses below are absolute byte
addresses split into low and high words. Room is a nonnegative i32 in bytes. Use fresh
places from contextBytes() and directoryBytes(). The original context prefix is unchanged.
The directory version distinguishes the larger contexts and their stacks.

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
The directory layout is 0x474c4406. The context prefix still reports 0x474c4303.
Both sizes changed. Use `directoryBytes()` and `contextBytes()` and eight-byte alignment.
Recreate all places together. For diagnostics, `contextGroupOffset()` supplies the byte
offset of the current u32 share-group slot within a context. The cold owner exposes it
as `groupOffset`. Read it only on a live context. Other offsets beyond the prefix are
private to Rust.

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

### Object and display-list ABI

`owner.objects` adds a third table to the existing owner. All three tables share the same
context number, pending error and immediate reservation. The JS entry selects fixed signatures
at setup. Only Rust owns the names, links, saved rows, commands and completion state.

- `shareLists(source, destination)` returns one for success, including an existing common
  group. Self-sharing and replacing a used group return zero. Unused reservations in the
  abandoned group disappear with its last context. `copyAttribs(source, destination, mask)`
  applies the server push/pop field selection, including current values and all texture
  units. It leaves the stacks and client bindings alone. A live id is required at both ends.
- Use `glGenTextures(id, count, lo, hi, room)` and the same tail for other Gen, Create
  and Delete vectors. CreateTextures and CreateQueries take a target before count.
  Supply a contiguous unaligned little-endian u32 vector. A positive generation count
  requires output space. The caller retains the names. Delete consumes a read grant.
  Use the ARB spelling for Gen, Bind, Delete and IsBuffer. As in the JS reference, deleting
  an unbound buffer reservation leaves it reserved. Deleting a texture reservation frees it.
  `glAreTexturesResident` takes the count, the names grant and a separate byte output grant.
- A texture takes its target on first bind or creation. There are eleven targets on each
  of sixteen units. BindTextureUnit with zero clears every target of that unit. Sampler
  bindings are independent of TEXTURE_BIT. Deletion affects the deleting context's live
  bindings. Saved texture names and client pointers can be restored after deletion.
  A framebuffer attachment keeps the identity and original number of its image. A deleted
  renderbuffer or framebuffer retained by another binding survives public name reuse.
- `glBindTextures` and `glBindSamplers` take first, count and a name grant after id.
  BindBuffersBase and BindBuffersRange also prepend target. Base uses u32 names. Range
  takes packed 20-byte rows of name, signed 64-bit offset and signed 64-bit size. For
  `glBindBufferRange` pass target, index, name, offsetLo, offsetHi, sizeLo, sizeHi.
  The four indexed buffer tables have 24 uniform, 4 transform feedback, 8 shader storage
  and 1 atomic counter point. Indexed getters take pname, index and an output grant.
  A deleted object cannot reappear at an indexed point through reuse of its number.
- VAOs and queries belong to a context. Lists, textures, buffers, framebuffers,
  renderbuffers, samplers and fences belong to the group. VAOs save the element binding,
  conventional and generic enables and pointers, formats and all sixteen binding points.
  Client pushes also save the array buffer, active client unit and LockArraysEXT range.
  The generic pointer calls use lo, hi for the final pointer. BindVertexBuffer takes
  index, name, offsetLo, offsetHi, stride. BindVertexBuffers takes first, count and
  packed 16-byte rows of name, signed 64-bit offset and stride. A null multibind vector
  unbinds the range. A bad GL entry leaves its point alone and allows later entries
  to bind. A bad host grant refuses the entire vector before changing any point.
- Framebuffer and renderbuffer binds have core and EXT spellings. Storage records
  dimensions, format and sample count. Use the bound attachment, storage, read and draw
  calls, CheckFramebufferStatus, CheckNamedFramebufferStatus and the bound or named
  default parameter calls. `glDrawBuffers(id, count, lo, hi, room)` takes up to four
  u32 selectors. The COLOR_BUFFER_BIT and PIXEL_MODE_BIT stacks restore the published
  draw and read values. A later framebuffer publication reads the object's selectors.
  Window attachment answers use the attached pixel format. Texture attachments resolve the
  image by the original object serial, face and level. Renderbuffers still have only metadata.

#### Lists and stream publication

`glGenLists(id, count)` reserves consecutive empty lists and returns the first name.
Use NewList, EndList, IsList, DeleteLists, ListBase and CallList with the ordinary GL
arguments after id. A replacement becomes visible at EndList. Releasing a compiling
context discards its unfinished definition. Undefined lists and calls beyond 64 levels
are ignored. The JS reference also records nested calls executed in COMPILE_AND_EXECUTE.
Consequently one nested point draw can produce two records on later playback.

`glCallLists(id, count, type, lo, hi, room)` reads signed and unsigned 8, 16 and 32-bit
integers, floats or the big-endian GL_2_BYTES through GL_4_BYTES groups. An unknown
type is ignored as at the DLL entry. Each invocation samples LIST_BASE once. The tape
stores offsets, matrix elements, parameters, selectors and immediate values by value.
ArrayElement expands the enabled client values when recorded. Client state, object
creation and deletion, buffer and VAO binds, and getters execute during compilation.
The scalar dispatch in `commands!` and the special commands in `lib.rs` define the
supported replay set. BindTexture, ListBase, vertex attribute divisor, server stacks,
matrices, lighting, current attributes, Begin/End and draw/read selectors participate.
The reference also records FramebufferTextureLayer. Its 1D, 2D and 3D siblings use
the immediate framebufferTexture entry. The 3D spelling ignores the slice argument
as exports-later.js does and rejects a 3D image target with INVALID_OPERATION.

Use the existing reserveImmediate grant for the entire expansion. Rust first interprets
on directory work rows with a private copy of the object table, counting output and any
new commands. Both work rows are cleared before return. On a shortage the negative
answer gives the full required stream size. Increase the grant and repeat the same call.
No partial records, stored commands, error changes or live state survive a refusal.
After a successful CallList or CallLists, `listBytes(id)` counts the complete records
at the grant start. Walk by header word 1. An open primitive can continue in the tail.
If no records finished, the grant remains with the context. A completed stream outside
Begin releases it. Only the owner may publish these bytes and manage their lifetime.

The directory has 4095 usable object rows including groups, reservations and attachment
points, 256 nondefault VAO rows and 8192 command rows. A CallLists sequence takes one row
per offset, at least one. Playback stops at 1048576 visited commands per outer call.
These limits and 32-bit serial exhaustion are host refusals. Freeing objects or replacing
lists can recover storage. Serial exhaustion requires a fresh owner.

#### Queries and fences

The no-device path follows context-queries.js and context-sync.js. Occlusion uses the
viewport area with a minimum of one, boolean occlusion returns one, primitive counts
finish at zero and fences start signalled. For timestamp and elapsed queries provide
`queryClock(id, lo, hi)` before each operation that needs time. One sample is consumed
on success. The numeric precision of counters and offsets follows JS Number.

Select `deviceQueries(id)` before measuring to defer stream-zero completions. Read
`queryIssue(id)` after EndQuery or QueryCounter. Use `completeQuery(id, issue, lo, hi)`
for the measured count. It returns one only for an outstanding incarnation. A second
completion, stale issue or deleted query returns zero. Deleting an active stream-zero
query advances the issue sequence. RESULT_NO_WAIT leaves the destination alone while
pending. RESULT returns -15. GetQueryObject uses the four GL suffixes with the output
grant after name and pname. GetSynciv takes sync, pname and a single value grant.
Both waits take sync, flags and timeoutLo, timeoutHi. An unsignalled fence can be polled
with zero flags and timeout. `signalSync(id, sync)` completes it once. Device completion
and clock inputs are numeric ABI entries. Neither path invokes the browser.

### Pixel ABI

The cold owner exposes unwrapped wasm functions in `owner.pixels`. Prepend
`owner.pixelRoot, id` to context calls in this table. The first is a word number. Pass
actual i32 words and f32 values, including both halves of every address on either width.
The previous tables still take just the context id. In particular use
`owner.kernel.glPixelStorei(id, pname, value)` and the existing bind, share and error calls.
Capture the root only for the lifetime of this owner. Raw wasm calls have no JS argument
checks or reporting. The caller handles negative statuses before consuming any output.
Outside this table -16 retains its original meaning of a sixteen-byte input shortage.

The placement is one directory followed immediately by `pixelBytes` bytes of storage.
`owner.directoryBytes` includes the tail. A direct owner reserves that whole span and calls
`startPixels(root, directoryBytes(), pixelBytes)` instead of `start`. The latter remains
valid with zero storage. Every grant, including a previous wave's query or stream, excludes
the whole span. Initialise fresh places on version changes. Use a larger positive capacity
at setup for large resources. The JS owner caps the combined size at 0x7fffffff.

- Use the GL argument order after the two leading words. Each pointer becomes
  `lo, hi, room`, a stable contiguous byte grant. An unaligned pointer is valid.
  Setters return zero. Query vectors return a component count. Reads of images, buffers
  and maps return bytes through the last pixel or element, including skips and padding.
  A short host grant returns -2. An undersized GL robust buffer raises INVALID_OPERATION.
  A zero client pointer defines a blank level, skips a subimage or suppresses output.
- `glPixelStoref` rounds the f32 argument as Math.round does, including negative zero.
  Alignments accept only 1, 2, 4 and 8. Swap and LSB flags treat NaN and both zeros as
  false. Counts reject negative values and retain NaN, positive infinity and large
  integers in f64 for queries and the client stack. The i32 setter stays exact.
  Nonpositive or NaN row lengths and image heights use the rectangle dimensions.
  A nonempty transfer checks the last row against the grant before any byte access.
- `glPixelTransferi/f`, `glPixelZoom`,
  `glPixelMapfv/uiv/usv` and the corresponding `glGetPixelMap*` and `glGetnPixelMap*`
  use the live transfer state. Map setters take map, count, grant. A bounded map read
  takes map, byte limit, grant. PIXEL_MODE_BIT restores zoom, scales, biases, index
  shift and offset, mapping enables and the read selector. CLIENT_PIXEL_STORE_BIT
  restores both layouts. The map tables themselves stay with the context. Index and
  stencil map u32 reads truncate and keep the low word, with nonfinite values becoming
  zero. The u16 reads clamp to 0 through 65535 and return zero for NaN. Release checks
  slot bounds and ownership before freeing a table or dropping any object reference.
- `glTexParameteri/f/iv/fv`, `glGetTexParameteriv/fv`, `glGetTexLevelParameteriv/fv`
  and `pixelComplete(target)` use the active unit. Each context has one default object
  per target across units and distinct proxies. Named levels and parameters follow
  the shared object serial. Scalar parameter, transfer and zoom commands can be listed.
- `glTexImage*`, `glTexSubImage*` and `glTexStorage*` take the 1D, 2D and 3D spellings.
  This includes rectangles, arrays, individual cube faces, cube arrays and proxy
  definitions. Immutable storage defines all requested levels and faces at once.
  `glGenerateMipmap` checks the cube before generation. GENERATE_MIPMAP updates only
  the changed face. Each level averages the base directly, omitting odd trailing
  texels. Arrays keep all layers. Only a volume halves its depth.
- `glGetTexImage` and `glGetnTexImage` take a target or face. `glGetTextureImage` and
  `glGetTextureSubImage` take a name. The box is six words x, y, z, width, height,
  depth after level. Named cube reads count faces from positive X. Bounded and named
  calls put the GL byte limit just before the destination grant.
- `glClearTexImage` and `glClearTexSubImage` take a name and level, the same six words
  for a subimage, format, type and one tightly packed pixel grant. Zero supplies four
  zero components. The unpack buffer and unpack layout do not apply.
- `glReadPixels` and `glReadnPixels` append a frame grant after the destination grant.
  `glCopyTexImage1D/2D` and `glCopyTexSubImage1D/2D/3D` append just the frame grant.
  Supply the entire attached surface, top row first, four BGRA bytes or one little-endian
  float32 depth per pixel. The two grants must be disjoint. Clipping yields zero before
  colour transfer. Depth goes through an eight-bit red sample as in context-pixels.js.
  Missing frame bytes at address zero give -16. Retry with the frame after prior draws.
- `glBufferDataARB(target, size, lo, hi, room, usage)` takes an i32 byte count.
  `glBufferSubDataARB` and `glGetBufferSubDataARB` take target, offsetLo, offsetHi,
  size and grant. With PIXEL_PACK_BUFFER or PIXEL_UNPACK_BUFFER bound, image and map
  pointers in that direction are byte offsets, including zero. Pass room zero for
  offsets. A range outside the store raises INVALID_OPERATION before conversion.
- `glTexBuffer(target, internal, buffer)` and `glTexBufferRange` use the buffer number
  as in context-textures.js. Range appends offsetLo, offsetHi, sizeLo, sizeHi.
  Replacing the store changes subsequent reads. Deletion gives size zero until reuse
  of the name. `pixelBufferImage(lo, hi, room)` writes the active unit's model bytes,
  up to 2^23 texels, 8192 per full row, zero in the unused tail of the last row.
  RGB32 gains a fourth component of one. RGBA16 keeps eight bytes per buffer texel.

#### Storage and retry

`pixelToken(root, id, target, level)` returns the positive generation of the bound level,
cube face or buffer store, zero if absent. For TEXTURE_BUFFER it returns the store behind
the texture. Read the range and format from the level queries before publishing a record.
Use `pixelNamedToken(root, id, texture, level, face)` for a named image without binding
it. Face is zero for a non-cube or an index from zero through five for a cube.
The following calls take **root and token without a context id**. The directory outlives
every reader. Only its engine owner changes the rows or reference counts.

| pixelInfo(root, token, field) | Answer |
| --- | --- |
| 0 | Bytes in this generation |
| 1, 2 | Absolute low and high byte address words, interpret as unsigned |
| 3 | One while device bytes are needed |
| 4 | Reader count |
| 5 | Internal format, zero for buffer storage |
| 6, 7, 8 | Width, height and depth |

Before handing off bytes call `pixelHold(root, token)`. One acquires a reference, zero
means stale and -16 requires readback. Pair each success with `pixelRelease(root, token)`.
The last release frees a retired store. Holds survive updates, redefinition, deletion,
name reuse and context release. `finish` refuses outstanding stores. Never publish an
unheld address. An unheld in-place buffer update can preserve the token.

For a device write to an unheld store call `pixelDevice(root, token)` and retain the
**new** token. Zero refuses stale, held or already pending stores. Operations that need
its old contents now return -16. Identify pending sources with pixelToken and field 3,
including all touched faces and any PBO. Call `pixelSupply(root, newToken, lo, hi, room)`
with the complete tightly packed model bytes. One accepts them once, zero ignores an
old or duplicate delivery. Retry the original operation unchanged. A whole replacement
can discard a pending generation. A failed operation never initiates a read or enqueues
work. The owner orders writes and completions.

The directory has 2047 image or buffer rows including retired generations, 511 parameter
rows and 16 contexts with private map tables of ten times 256 entries. Slots return on
release. Tokens increase to 0x7fffffff. The byte store uses the first contiguous gap
large enough for the entire command. Allow for live old data, held versions and all
new mip levels. Metadata also reserves one new row per definition before replacement.
Capacity exhaustion or fragmentation returns -13. No compaction can move a reader's bytes.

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
- WGL handle selection, current-thread checks, last-error mapping, runtime reporting,
  scene and resource snapshots, command-ring publication, renderer replay and GPU submission.
  The immediate record can be assembled without a drawable. It carries no draw state.
- Explicit compressed block uploads, block subimages, compression, decoding and block
  readback, compressed immutable storage, texture views, multisample storage, image
  units, sampler object parameters, integer border-colour variants, texture environments
  and generation planes. No CopyImageSubData, DrawPixels, CopyPixels, bitmap, raster
  position, accumulation, renderbuffer pixels, framebuffer clears, blits or resolves.
- Device synchronisation, draw snapshots, dirty rectangles and automatic discovery of
  device writes. ReadPixels and framebuffer copies require the supplied CPU plane in
  attached dimensions. They do not select a device FBO or fetch from an attachment.
  Texture attachment status has no layered, sample-count or texture-view validation.
- Recording image payloads, pixel maps and vector texture setters in display lists.
  No colour-index bitmap path, stencil transfer or index shift during conversion.
  Depth scale and bias are query state. More pixel differences are listed below.
- Program phase needs shader and program namespaces, ARB programs, compilation and linking,
  uniforms, attribute locations and shader inputs, blocks, pipelines, transform feedback,
  draw validation and program snapshots. Generic current values and vertex formats alone
  do not execute a shader.
- Immutable buffer storage, mapping, buffer copies, DrawArrays, DrawElements, buffer-backed
  ArrayElement (returns -3), discontiguous grants, instanced and indirect draws, remaining DSA forms
  and EXT aliases. Guest address translation and lifetime belong to the caller. Pointer
  queries give the translated address. Multibind row packing needs a guest-side producer.
- Applying lighting and colour material, evaluators, derived draw matrices,
  remaining setters, indexed state and queries, strings and debug callbacks.
- Query buffer writes, drawing under a condition, poll-triggered replay, GPU counters,
  asynchronous waits, flush, deadlines, cancellation and waits surviving sync deletion.
  A positive pending wait needs a host decision. Retrying after signalling observes
  ALREADY_SIGNALED. The DLL length output of GetSynciv needs an adapter.
- Recording, copying, stack restoration and deletion effects for the missing operations
  above. Unsupported operations must stop at the owner. No JS fallback or runtime switch.

### Pixel model and differences

- Legacy colour formats keep RGBA8 even for RGB16, RGBA16 and RGB10_A2. Normalised,
  signed normalised, integer, half, float, sRGB, packed RGB, depth and stencil formats
  follow formats.js and texture-transfer.js. An ordinary TexImage request for RGTC,
  BPTC or sRGB S3TC keeps its uncompressed twin. Legacy S3TC requests keep RGBA bytes
  and report the requested block size. They do not produce blocks.
- Legacy rows use alignment, row length and pixel and row skips. The legacy unpacker
  swaps components, the legacy packer ignores swap. The general layout also takes
  image height, image skips and pack swap. Sized reads skip colour transfer. Bound
  legacy reads apply it before mapping luminance and intensity to red. Named reads use
  the stored model. Pack holes are zeroed as in the JS arrays. A zero width or height
  can still give padding alone on the legacy packImage path.
- The local JS image readers return arrays. Rust writes directly to a grant or pack
  store. Rust accepts unpack offset zero where the JS texture loader can treat it as
  null, and rejects PBO overruns where that loader can silently omit the upload.
  A nonempty transfer needing a NaN or oversized skip refuses the guest grant with -2
  instead of attempting a JS array allocation. Begin and profile checks precede
  parameter checks. Failed image definitions do not trigger automatic mip generation.
- The CPU reference derives blank levels for formats without ordinary eight-bit
  components. Three-component byte levels use its three-byte averaging step. Rust keeps
  a full widened output stride where the JS derived array can end early. Malformed or
  missing cube slices are refused before a multi-face read or clear. No GPU filtering,
  loss reporting, or promise completion runs in this module.

## Gate

Central runner only. Regenerate glContext for both widths with rustc 1.100.1 before
running the seven integration files with the installed Cellar. Run one test at a time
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
verifies actual placement reuse and retained calls after release. The matrix gate checks
the initial and reissued group slots and compares every byte after the 16-byte context
prefix against the pristine payload. It also checks that the peer stays unchanged.
It walks every stack and runs 16 further seeds of 300 turns on three contexts. It retries every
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

`objects.itest.js` is the separate wave 4 gate. It needs freshly generated bytes on
both widths and the central registry flags `-Zmerge-functions=disabled -Cjump-tables=no`.
It runs twelve seeded two-context programs per width plus targeted namespace, VAO,
framebuffer, query, sync and list cases. The oracle is createGlContext with its own
guest port and the actual drawImmediate pieces. No GPU or clock synchronisation is needed.
Known clock samples check elapsed time across a low-word carry and timestamp bytes.
The device query case feeds countTold on
the JS side. Both widths exercise unaligned grants. The memory64 run reaches real memory
above 4 GiB while guarding the allocation at the same low word. Refusals are repeated
with snapshots of the entire directory, calling context and guest area. Each recording
context gets a separate 8192-byte window. The alias case snapshots both contexts, tries
exact and one-byte overlaps while grants are live and retries after End releases them.
The capture also checks that the last context in the group releases buffer 41 exactly once.

Two mutations for the central runner, each with a fresh build, are to lower the cutoff
in `invoke` from 64 to 63 (the translation of recursive list 5 changes), and to skip
`detach_bound` for TEX in `delete` (the bound framebuffer still names the deleted array
texture). Neither mutation is part of the source.

`pixels.itest.js` is the separate wave 5 gate. Keep the wave 4 flags. The Cellar
fixture uses an actual reached allocation above 4 GiB on memory64 and checks the
distinct low-word guard after transfers. It needs no GPU. Repeated refusal snapshots
include the pixel tail, context and guest memory. Eight seeds per width run the
layout table in 2D and again with volume cases. The oracle uses createGlContext,
the real guest port, and packImage for the DLL's legacy output step. For PBO image
destinations the gate places the reference reader's returned bytes in its buffer
with glBufferSubDataARB and compares the entire store. Extra cases check zero and
oversized offsets, texture-buffer ranges, clipped framebuffer reads, changed supply
bytes, multi-face clear, immutable storage, deletion and held generations. The gate
also checks nonfinite and large pixel-store and index-map values, Begin error priority,
padding after a zero-height read, and repeated release with a corrupt or foreign map slot.

Each of these independent wave 5 mutations requires new bytes.

1. In `Client::row_start` replace the selection of `images` by `let images = 0.0;`.
   Sized uploads and reads with nonzero image skips should change guarded output bytes.
2. Remove the `sub && old.device != 0` refusal from `upload`. The two pending
   TexSubImage2D attempts should fail the expected -16 and state snapshot checks.
3. Use `v as i64 as u32` for all of `index_word`. The first I_TO_I u32 result for
   2^64 should change from zero to 0xffffffff.
4. Remove `&& !value.is_nan()` from the flag in `pixel_store`. PACK_SWAP_BYTES should
   incorrectly read back as one after a NaN argument.
