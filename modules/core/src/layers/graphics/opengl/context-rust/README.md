# OpenGL context state on the engine thread

Off by default. This module has no imports from the renderer, no GPU calls and no dispatch
from the current OpenGL entry points. Activation belongs to the owner of the whole subsystem.
Only the gate imports the old context.

## Entry and ownership

`openGlContexts(run, report, pixelBytes = 1 << 20, pointerSize)` opens one owner with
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
const owner = openGlContexts(run, report, undefined, guest.pointerSize);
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
| -16 | Supply a frame or device bytes. Handle before checked |
| -17 | Stale shader or program reply, or a submission receipt for a different operation |
| -18 | A snapshot needs different bindings, ranges or compatible sampler units |
| -19 | Reserve the process pointer and translated map grant, then replay |
| -20 | Supply the compiler or validation result for the captured input |
| -21 | Grant space for the pending guest debug callback |
| -22 | Report this OPENGL32 loss stub and acknowledge the same invocation |
| -23 | Supply the write-watch result for the copied index interval |
| Other negative answers | The magnitude gives the total grant required in bytes |

### Process pointers and Cellar grants

Supply the process port's `pointerSize` (4 or 8) at setup. A 32-bit process can run in
memory64. Direct wasm owners call `selectGuest(root, bytes)` once after `start` or
`startPixels` and before `init`. It returns zero on success. A different size, repeated
selection or selection after issuing even a retired context returns -1 without changes.
`guestPointerSize(root)` returns the effective byte width. Omitting selection retains
the old ABI for existing callers, four bytes in the narrow build and eight in the wide
build, with the old signed 64-bit engine buffer ranges. Use explicit selection for a
process. There is no width flag in a GL call or record.

- Guest pointer **values** use low and high u32 words. The high word must be zero for
  x86, including guest addresses above 2 GiB. Never pass a translated backing address
  as a pointer value. `guestRange(root, lo, hi, bytes)` checks unsigned representability
  through the last byte, including the byte at 0xffffffff on x86. It returns -2 for
  an overflow or a nonempty null range. It cannot establish mapping or permissions.
- **Grants** use the backing byte address split into two words and a nonnegative i32
  room. This includes output destinations, even of pointer queries, plus stream, image,
  program and list data. The grant remains full width with a four-byte guest pointer.
  The caller checks the guest range and access rights before translating and pinning it.
  Rust validates the backing span independently. A null result destination suppresses
  the write. A null pointer value at a valid destination writes a whole zero pointer.
- GL names and selectors are u32, strides are i32 and GLboolean consumes the low byte.
  Indexed GLint64 answers remain eight bytes. Query times and wait durations retain
  both words. Context, sync and DC numbers are IDs. The DLL owns handle conversion.
  String answers are byte counts into caller storage. Immediate headers, pixel tokens,
  list data and program metadata have fixed internal layouts with no guest pointers.
- `bindVertexBuffersGuest(root, id, first, count, names, offsets, strides)` and
  `bindBuffersRangeGuest(root, id, target, first, count, names, offsets, sizes)`
  take three **separate grants**, three words each, exactly as the DLL reads its
  vectors. Names and strides have four-byte elements. Signed offsets and sizes use
  the selected pointer width. These read-only vectors may overlap. All three are
  checked before the first binding changes. Null names reset the range. Explicit x86
  also limits scalar binding offsets and sizes to signed i32. The older packed 16-
  and 20-byte rows below are still accepted with their original field positions.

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
  They store a guest value without reading it. glGetPointerv and glGetVertexAttribPointerv
  (also ARB) write one process pointer. CLIENT_VERTEX_ARRAY_BIT saves shapes, addresses,
  enables and client unit. Generic queries see the conventional aliases. Buffer map pointer
  queries, bound or named, return a null pointer for live unmapped buffers.
- `glArrayElement(id, index, lo, hi, room)` grants one readable span covering all
  enabled client elements at this index. Buffer pointers are offsets into the bound
  stores. A buffer-only call needs no guest grant. Missing storage returns -3 and
  pending device bytes return -16. `arrayElementBytes(id, index, lo, hi)` gives the required
  size from that base. On -5 extend the input and repeat. On a short record extend the
  reservation and repeat. ArrayElement changes currents even outside Begin. Only an
  enabled vertex array emits a vertex. The reference skips edge and index arrays.
- The old calls assume identity mapping. Use the raw
  `mappedArrayElement(root, id, index, guestLo, guestHi, lo, hi, room)` for a translated
  client span. The two bases name the same first byte. `mappedArrayElementBytes` takes
  the same arguments through hi. Rust checks every enabled guest read before adding
  the relative offset to the backing base. A changed mapping requires only a new grant.
  A buffer binding selects the store by name and keeps its byte offset unchanged.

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
The two accepted triples are MATCH and OTHER in `context.fixture.js`. MATCH uses the
earlier reduced polynomials. OTHER uses the same range reduction and coefficients with
the rounding observed on Apple ARM64 Node 24.24 and 26.15. Product and sum residuals
reproduce fused multiply-add at every Horner stage and selected final sine and cosine
steps. The small sine remainder stays unfused. The lead's latest Mac diagnostic
matched 1,200,000 angles and 56,405 matrices on each memory width.
The probe distinguishes the measured profiles but cannot prove agreement elsewhere.

The directory layout is 0x474c440c. The context prefix still reports 0x474c4303.
Use `directoryBytes()` and `contextBytes()` and eight-byte alignment.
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

A definition owns its variable data by serial. The tape has 2048 contiguous allocation
units of 128 bytes, separate from the image arena. Each payload needs one contiguous
run. EndList releases the previous definition. Deletion, abandoned compilation and the
last group release return all owned units. Each replay checks the serial and the expected
length before reading. The outer trial has private allocation marks, bindings, image
metadata, stack and texture-environment rows. Program state is copied on first use.
No trial writes live texels, maps or uniform stores.

- Viewport arrays, point and patch vectors, texture parameters including integer borders,
  environment and generation state, evaluator definitions, pixel maps and stipple keep
  their arguments. Stipple keeps one canonical u32 per row after unpack. Image definitions
  and subimages keep converted rows. Copy operations with a supplied CPU frame sample it
  at compile time. Storage, mip generation, buffer and sampler operations follow the
  reference's immediate paths.
- BindTexture, texture priorities, UseProgram and UniformBlockBinding save public names.
  A list follows the name at playback, including in another context of the group.
  Ordinary uniform setters keep the location, shape, transpose and scalar values or raw
  vector bytes. They resolve the then-current executable on each play. ProgramUniform
  executes at compile time. No link, compiler result or successful use is presumed.
- A compilation that reaches an unsupported operation must be stopped by the caller.
  The manifest gives the method-level refusals. Additional argument-dependent refusals
  are described below.

Use the existing reserveImmediate grant for the entire expansion. Rust first interprets
on directory work rows with a private copy of the object table, counting output and any
new commands. Trial rows are cleared before return. On a shortage the negative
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

The new functions below take root and id first unless a full signature is given.
`owner.state` is the unwrapped wasm export table. `owner.stateRoot` gives the directory
word. These are cold setup handles. Existing kernel, immediate, object, pixel and program
tables retain their calling conventions. Use the same split grants (lo, hi, bytes).

- `glGetQueryBufferObject{iv,uiv,i64v,ui64v}(query,buffer,pname,offsetLo,offsetHi)`
  writes the named buffer. With QUERY_BUFFER bound the ordinary query getter uses
  its address as the byte offset. Both return zero on success, saturate 32-bit results
  and retain held generations. `countWaited(query)` gives the outstanding issue or zero.
  `syncAnswer(sync,pname,size,lengthGrant,valueGrant)` writes both outputs after
  checking their disjoint ranges. It returns the number of components.
- `waitStart(sync,flags,timeoutLo,timeoutHi,nowLo,nowHi)` returns a GL result or zero
  for a newly parked wait. It retains the fence serial. Supply monotonic nanoseconds.
  `waitResume(nowLo,nowHi,cancel)` returns -15 without mutation until signalled,
  expired or cancelled. Terminal results are CONDITION_SATISFIED, TIMEOUT_EXPIRED
  or WAIT_FAILED. A timeout of two all-ones words has no deadline. Deletion removes
  the public name. signalSync still reaches a retained fence. Only one parked waiter
  per context is supported. threadEnded and release drop its reference.
- With deviceQueries selected, Flush, Finish, MemoryBarrier, MemoryBarrierByRegion
  and TextureBarrier require a receipt (operation 1 through 5 in that order). For
  MemoryBarrier the region argument selects operation 4. On -15 the engine reads
  `submissionTicket()`, submits the work once and supplies
  `completeSubmission(ticket,operation,flags)` at the required completion point.
  Pass the original barrier mask for 3 and 4, zero otherwise. The acknowledgment
  returns one once. A stale ticket returns zero. Retry the original call to consume
  the receipt. A different operation or mask returns -17 and leaves it intact.

### State and lifecycle ABI

- `contextFormat(root,id,format)` registers a nonzero resolved format once.
  `contextSwitch(root,thread,id,draw,read,drawFormat,readFormat,w,h,double,depth)`
  checks handle presence, ownership and matching formats before attachment or detachment.
  A zero id unbinds. Results are zero, 6 (invalid handle), 170 (busy), 2000 (pixel
  format) or a negative host refusal. Thread zero is invalid. The engine serialises calls.
  `contextCurrent(root,thread,field)` returns the id, draw DC or read DC for fields
  0, 1 or 2. `threadEnded(root,thread)` returns whether it detached a context.
  `contextCopy(root,source,destination,mask)` requires a noncurrent destination.
  `resize(w,h)` changes an attached frame's dimensions.
- For `contextDelete(root,thread,id)` the trusted placement owner keeps the word from
  contextWord before deletion and gives that place back only after success. This call
  checks ownership and unlinks the context. The original owner.give remains the
  combined cold teardown path. Never use both to return the same place.
- `contextExtensions(lo,hi,bytes)` installs a filtered, space-separated printable ASCII
  list once, without a terminator. It must match the filtered count. Eight nonempty
  lists of up to 8192 bytes fit. `glGetString(pname,grant)` and
  `glGetStringi(pname,index,grant)` write a terminated string and return bytes
  including NUL. The caller owns stable guest string storage.
- The precision getter takes stage, precision and one grant for the two range words
  followed by precision. The internal format getter takes target, format, pname and
  a grant. The multisample getter takes pname, index and a grant. Indexed getters
  cover blend, masks, viewport, scissor, depth and image units. Index zero is the
  unindexed record. Changing it individually preserves the other slots.
- Viewport, scissor and depth-range arrays take first, count and a grant of 16 bytes
  per row (four floats, four signed words or two doubles). Fixed command vectors use
  floats except for ClearDepthv and DepthRangev. AlphaFuncv takes its enum first.
  Environment and generation vectors use target, pname and a grant. Scalar setters
  take a value instead. Stipple takes a grant, bounded get takes size before it and
  successful reads return the bitmap extent. Priority rows pair a u32 name and f32
  value after count. BindImageTextures takes first, count and a grant of names.
- Map1f/d and Map2f/d take the reference domain, stride and order arguments followed
  by tightly packed controls in the stated width. The caller strips gaps. Strides
  are checked in components. GetMap and GetnMap take target, query, optional limit
  in bytes and a grant. The answer counts components. At most 32 changed targets
  across contexts, order 1 through 8 per axis. The defaults need no control rows.
- The attribute stack shares 128 rows for saved viewport, scissor and stipple state.
  Texture environments and generation planes use 127 writable rows plus the default,
  shared until changed. CopyAttribs copies the reference server groups. Like the JS
  paste operation it omits the installer savers for viewport overrides and stipple.
  Indexed draw slots beyond zero and the EXT back stencil record stay separate.
- Buffer invalidation takes name, partial, offset and length in two words each.
  Texture invalidation takes name, level, partial and six signed box words.
  Framebuffer invalidation takes target or name, count, attachment grant, partial,
  width and height. These calls validate without discarding storage.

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
| 9 | Bytes per compressed 4×4 block, zero for ordinary rows |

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

### Shader and program ABI

`owner.programs` holds the original wasm exports. Pass `owner.programRoot` (a word
number), then the context id, then the arguments below. Only the four layout functions
take no arguments. All grants are byte addresses split low first. Use `G = lo, hi, room`
for a byte capacity and `B = lo, hi, length, room` for a counted input. Addresses can
be unaligned. Names, log and source bytes have no terminator on input. Lengths count
bytes. The compiler producer must use one-byte identifiers and diagnostics for the JS
lengths to agree. Do not retain a grant across calls.

The GL shader and program calls use one namespace per share group. A delete marks
the object until its last attachment or current context goes away. Destroying a context
drops that use. The directory has 40 shader/program slots in total. Each allows 16
attachments, 32 pending location bindings of up to 112 bytes, a 2048-byte log and
32768 bytes of source or link data. Capacity refusal leaves the object intact.

1. Use glCreateShader(stage), glCreateProgram(), glAttachShader and glDetachShader
   with GL argument order. `glShaderSource(shader, count, G)` reads up to 64 u32
   byte lengths followed by all strings in order. A source change preserves the last
   compilation until the next compile. BindAttribLocation takes program, location,
   B. BindFragDataLocationIndexed adds the output index before B. Bindings affect the
   next link. Explicit shader layouts take precedence.
2. `programRevision(name)` identifies a compiler request. `programInputs(name, G)`
   returns bytes written or minus the required byte count on short room. The five
   header words are object serial, revision, GL shader type (zero for a program),
   string or attachment count and binding count. A shader has the ShaderSource payload.
   A program has five words per attachment in order (name, serial, type, compilation
   serial, external artifact), then each request (interface, location, output index,
   name length and the name bytes, no padding).
3. `glCompileShader(shader, revision, artifact, logB)` consumes the result. Artifact
   zero means failure. Recompiling invalidates every attached program's outstanding
   request. `glLinkProgram(program, revision, linkB, logB)` accepts a complete record
   or zero link bytes for failure. Missing compilations produce the GL log in attachment
   order. Every accepted reply consumes the revision. The compiler owns its artifact
   numbers and must keep the corresponding code available for every recorded use.
4. `programIdentity(name, field)` selects object serial (0), last compilation or
   successful executable serial (1), or shader artifact or program uniform version
   (2). Serials and compiler handles are independent of reusable public names.
   `programExport(program, G)` copies the last successful record including current
   uniform words and block bindings. The returned size is in bytes.
5. For a one-stage separable program get `programTicket()` and use it as the record
   revision. `glCreateShaderProgramv(stage, count, sourceG, ticket, linkB, logB)` takes
   ShaderSource packing and the concatenated compilation and link log. Keep the input
   fixed through the call. A zero-length link still creates a queryable failed program.
   The temporary shader occupies the first free name only during creation.

The compiler returns little-endian u32 words. `programLayout()` gives 0x474c4c01.
`programHeaderWords()` gives 18 and `programResourceWords()` gives 20. The header,
resource rows, initial store words and packed names follow each other without padding.
All missing indices and locations use 0xffffffff. Stage bits from least significant
are vertex, tessellation control, tessellation evaluation, geometry, fragment, compute.

| Words | Header | Resource row |
| --- | --- | --- |
| 0–2 | Layout, total bytes, request revision | GL interface, absolute byte offset in record, name bytes |
| 3–4 | Nonzero compiler artifact, stages | GL type, array size or holder bytes (feedback stride) |
| 5–6 | Resource count, store word count | Location, referenced stages |
| 7–9 | Compute local size xyz | Block index, member byte offset, array stride |
| 10–12 | Geometry maximum vertices, input and output | Matrix stride, row major, counter buffer index |
| 13 | Control vertices plus separate feedback bit 16 | Binding, vertex semantic, output index or feedback buffer |
| 14 | Tessellation mode | Store word offset, block array element or explicit location bit |
| 15–17 | Spacing, order, point mode | Top array size, top stride, reserved zero |
| 18–19 | | Per patch, location component |

Use the compiler's order within each interface. The packet allows 256 rows and 4096
store words, subject to the total byte limit. Counts, spans, store partition, references,
stage membership, requested bindings, vertex slots and opaque units are checked before
installation. The compiler remains responsible for language and interstage validity,
names and types of declarations, block packing and the truth of explicit layout flags.
Ordinary vertex inputs use their GL location as semantic index. Compatibility inputs
use 0 for position, 2 for normal, 3 and 4 for colours, 5 for fog and 8–15 for texture
coordinates. Their queried location stays -1. The VAO slot can differ from this index.

#### Results, writes and relinks

- glGetShaderiv, glGetProgramiv, ARB object parameters, indexed block, atomic and
  interface queries append G and return component counts. glGetAttachedShaders takes
  program, maximum names and G. String getters take maximum bytes and G after their
  keys and return the copied length excluding NUL. A zero maximum copies no string.
  ActiveAttrib, ActiveUniform and TransformFeedbackVarying prefix the string with
  copied length, element count and GL type, and return total bytes including the header.
- Location and single resource index lookups take B after their keys and return the
  result plus one. Zero means absent. glGetUniformIndices takes program, count, packed
  names as for ShaderSource, then output G and writes actual GL indices. For
  glGetActiveUniformsiv use program, count, index G, pname, output G. For
  glGetProgramResourceiv use program, interface, index, property count, property G,
  maximum result words and output G. Lists of active variables expand before truncation.
- Use the GL suffixes of glUniform and glProgramUniform (named calls prepend program).
  Vectors take location, count, G. Matrices insert transpose before G. Scalar calls
  take values directly. Float, double, signed and unsigned reads take program, location,
  G. Getn adds the byte limit before G. The store uses one word per component, including
  double values narrowed to f32 as in the JS executable. Typed float vectors copy exact
  bits. A changed call advances the version once. Counts clip at the last array element
  after validating the full input, including unused sampler or image units.
- A link attempt clears validation. A failed link preserves the executable for current
  users, legacy active queries and ordinary uniform writes. New use, named writes and
  location reads require link success. Modern interface counts drop to zero. A successful
  link installs fresh values, bindings, locations and identity in all sharing contexts.
  glValidateProgram checks the link and conflicts of sampler dimensions and shadow types.
  glGetProgramBinary and glProgramBinary give the reference's format refusals.

#### Resources and snapshots

The program table also exports glBufferStorage(target, size, G, flags),
glCopyBufferSubData(read, write, readLo, readHi, writeLo, writeHi, size),
glGetBufferParameterivARB, glGetBufferParameteri64v, glBindImageTexture and the
sampler parameter calls. TexParameterIiv, TexParameterIuiv and their getters take
target, pname, G and preserve integer border colours. Buffer and sampler queries
append G. Use the existing pixel
table for subdata and texture storage. Pending device data stops CPU reads. In-use
buffer stores are renamed before writes. An immutable store requires DYNAMIC_STORAGE_BIT
for BufferSubData. Buffer copies check both extents and forbid overlapping self copies.
Live image and texture-buffer names resolve again on capture, as in JS. Indexed buffer
bindings retain the serial check. Peer sampler bindings retain their deleted object.

Pass first vertex, vertex count and instance count to `programSnapshotBytes` for
the exact size, `programPending` for the first missing store token or zero, and
`programSnapshot` with a final G for the record. No current program returns zero.
On -16 use pixelSupply on the indicated token and retry. A complete preflight precedes
writing or taking any holds. A pending token can precede a later invalid binding.

- `programSnapshotLayout()` gives 0x474c5301. The 16 words are layout, total bytes,
  program name, object serial, executable serial, uniform version, byte offsets of
  the exported link, Server, current ImmediateState, current matrices and rows, row
  count, first, count, instances and bytes per store descriptor. The three state copies
  are internal to this build. No live context or program pointer is needed.
- Each row starts with 20 words. Words 0–9 give row bytes, resource row number, element
  or vertex slot offset, resolved unit or point, name, serial, byte offset, length,
  settings bytes and store count. Word 19 marks an explicit range. Vertex words 10–18
  give enable, type, size, step, flags, divisor, binding, relative offset and VAO slot.
  Texture words 10–16 give target, level, layered, layer, access, format and sampler
  serial. They precede two Sampling copies (texture then sampler). Buffer texture rows
  identify the texture, with its backing owner in the descriptor.
- Each descriptor gives token, bytes, key, target, internal format, border, width,
  height, depth, owner low and high and arena byte offset. Resolve the token through
  pixelInfo. Release **once per descriptor** with pixelRelease, including repeated
  tokens. Keep the output record and arena alive through consumption. No draw or
  dispatch is issued. Deleting, replacing or relinking after capture cannot edit it.

### Named texture operations

The raw state table also accepts the JS reference order for `textureStorage` and
`glGenerateTextureMipmap`. For `textureParameter` pass name, pname, GL_INT or GL_FLOAT
and a grant of one or four values. `glGetTextureParameteriv/fv` take name, pname and
an output grant. Insert the level after the name for `glGetTextureLevelParameteriv/fv`.
Cube queries use the first face. `glTextureBuffer` takes texture, internal, buffer,
a range flag, split offset and split size. These operations resolve the named serial
without changing the active binding. Wave 8 adds named integer borders and subimages.
3D storage on cube maps remains outside this subset.

### Wave 8 image calls

`owner.images` groups 33 direct wasm exports at setup. Pass `owner.stateRoot, id`
first except for `imagePlayed(root, sequence)`. G means three words lo, hi, room.
A box is x, y, z, width, height, depth. Width and height include the last partial
block. Colour bytes are RGBA in bottom-up order unless a frame is specified.

- `glCompressedTexImage2DARB/3DARB` and their SubImage counterparts use GL argument
  order with size followed by G. The two 1D exports take target and report INVALID_ENUM.
  The 2D call takes an image target or cube face. The 3D path handles sized blocks in
  2D and cube arrays. The unpack buffer, display list payload and client grant use
  the same packed block rows. The last row and column can touch a nonmultiple of four.
  The model covers linear and sRGB S3TC, signed and unsigned RGTC, BC6H and BC7.
  Each layer starts a fresh block grid. TexStorage reserves all levels before writing.
  Ordinary image reads decode texels from the stored bytes. Legacy S3TC also
  supports automatic and explicit mip generation. Each derived RGBA level averages
  decoded texels from the base. The derived image has no original blocks. The sized JS reader treats
  a group of layers as one tall image when decoding.
- `glGetCompressedTexImageARB(target, level, G)` uses the pack buffer when bound.
  `glGetCompressedTextureImage(name, level, limit, G)` inserts a box after level for
  `glGetCompressedTextureSubImage`. A GL limit error and a short grant have distinct
  responses. After a CPU legacy S3TC patch the JS bound path raises INVALID_OPERATION
  and the named path returns zeros. Rust preserves that distinction even when the
  updated texels still fit in blocks.
- `glTextureView` takes name, target, original, format, first level, count, first
  layer, count. The counts clamp to the immediate parent. The retained root serial
  and absolute ranges survive deletion of intermediate names. Reads, updates, clears,
  attachment checks and tokens follow the physical level. `textureParameterI` takes
  name, pname, GL_INT or GL_UNSIGNED_INT, get (0 or 1), G.
- `textureSubImage` and `compressedTextureSubImage` take dimensions, name, level,
  box, format, type or block byte count, G. `copyTextureSubImage` takes dimensions,
  name, level, xoffset, yoffset, zoffset, source x, source y, width, height, frame G.
  `glCopyImageSubData` takes the fifteen GL words. Self copies use separate storage.
- `glTexImageMultisample` and `glTexStorageMultisample` take target, samples,
  internal format, width, height, depth, fixed. For `glTextureStorageMultisample`
  replace target with the texture name. All three JS entries take a numeric GLboolean.
  Use 0 for variable sample locations and 1 for fixed. The public JS comparison
  `fixed !== 0` treats boolean false as fixed. The JS `glBindImageTexture` entry
  takes a boolean for layered, while wasm takes a word. Status checks the level, view, dimensions,
  layered attachments and read/draw selectors. JS status allows mixed sample counts.
  Scene capture refuses incompatible selected counts or fixed locations with -18.
- `glDrawPixels(width, height, format, type, G, frame G)` takes the already unpacked
  RGBA8 image used by context-pixels.js. `drawClientPixels` takes the same arguments
  and uses the unpack state and buffer. `glCopyPixels(x, y, width, height, kind,
  scratch G, frame G)` needs width × height × 4 scratch bytes for colour before
  transfer. Negative zoom reverses the pixel spans. Transfer maps, scissor, alpha,
  depth, logic operations, blending and colour masks apply on the processor.
  `glBitmap` takes width, height, two origins and two advances. `glAccum` takes
  operation and value. RasterPos uses the existing state entries.
- `glClear(mask, frame G)`, `clearBuffer(buffer, index, kind, G, frame G)` and
  `glClearBufferfi(buffer, index, depth, stencil, frame G)` use the attached window.
  Kind is GL_FLOAT, GL_INT or GL_UNSIGNED_INT. A frame starts with top-down BGRA8,
  followed by a matching f32 depth plane when used. A missing frame requests -16.
  A short plane or an input overlapping the output returns -2 before a write.

#### Ordered image records

The engine grants the whole record. A successful capture returns bytes and protects
the written span and each retained generation until `imagePlayed(root, sequence)`
returns 1. The next sequence starts at one, independent of context. Duplicate and
out-of-order receipts return -17. Only the private directory supplies release tokens.
Manual pixelRelease cannot consume queued holds. A subsequent write renames a held
level. Up to 32 records and 84 tokens per record fit. A full queue returns -13.
A pending input returns -16. Supply the generation and retry the original call.

The first eight u32 words of the 128-byte header are 0x474c5401, bytes, sequence,
kind, context number, first row offset, stride 80 and held token count. Each row
starts with the twelve program image words (token, bytes, key, target, internal,
border, width, height, depth, owner lo and hi, arena offset). Words 12–19 carry
block bytes, samples, fixed, attachment serial, view format, first layer, layered
count and point where applicable. A renderbuffer carries its serial in word 9
and version in 15. A window carries its DC in 15. Neither has a token.

- `textureSnapshotBytes(unit, target)` measures and `textureSnapshot(unit, target, G)`
  issues kind 1 for a texture or kind 2 for an image unit (target zero). Words 8–15
  hold unit, resolved target, name, texture serial, sampler serial, Sampling bytes,
  Environment bytes and root serial. Image words 16–20 give level, layered, layer,
  access and format. Two Sampling copies (texture then sampler) and the unit's
  Environment precede rows in arena order. The rows describe physical storage.
- `glBlitFramebuffer` takes eight signed endpoints, mask, filter, G. Prepend read and
  draw names for `glBlitNamedFramebuffer`. An empty G performs the CPU reference
  validation. A colour request with a record uses 288 bytes for kind 3 or kind 4
  (multisample to single). Words 8–23 hold read and draw serials, coordinates, filter,
  scissor enable and box. Rows are source then destination.
- `imageClear(mask, G)` and `imageDrawPixels(width, height, format, type, unpacked G,
  G)` measure with an empty final grant. Kinds 5 and 6 have draw serial, samples,
  target width and height and byte offsets of Server, indexed state and payload at
  words 8–14. Word 15 holds the mask or starts width, height, left, bottom, right,
  top. Six rows cover four draw points, depth and stencil. Server and three indexed
  DrawBuffer copies precede the transferred RGBA8 payload. Clipped or fractional
  zoom sends one texel per visible pixel. Unclipped integer zoom keeps the source
  dimensions and can reverse the endpoints.

### Wave 9 submission order

`owner.commands` groups direct Wasm exports at setup. Like `owner.state`, they take
`root, id` first except for the directory calls below. G means byte address low,
high, room. An incoming guest pointer and a Cellar address are different arguments,
even for a 32-bit process in memory64. Reopen fresh places after regenerating the
two modules. A second instance on the same memory can take over at a call boundary
with just the root and context numbers. There is one writer per directory.

The same 32 slots, cursor, 128-byte header and acknowledgement above cover kinds
1–19 across all contexts. Read `commandInfo(root, sequence, field)` on the engine.
Fields 0 and 1 ignore sequence and report issued and played. For a live sequence
2–6 give address low, high, bytes, context ID and kind. Missing sequences return
-17. Hand the immutable span and sequence to the graphics thread in issue order.
The owner supplies the arena base for the wave 8 image rows. Draws include this
base too. Hold the placement, referenced stores and compiled artifacts until all
reads finish. A completion word for exactly played + 1 authorises the engine to
call `imagePlayed(root, sequence)` once. Sequence 0, skips and duplicates refuse.
The limit is 0x7fffffff issues per directory. The private receipt retains one
reference per use, including duplicate tokens. Context release leaves pending
work intact. Closing the directory requires all receipts back.

`commandHolds(root, executable)` counts outstanding records referencing that
executable serial, including feedback events. The linked bytes, uniform values,
stage identities, bindings and texture settings travel by value. Buffer and image
bytes stay in the arena under the exact generation token. The renderer must use
the recorded offsets and artifact identities. Names alone can be reused. No
renderer access to the live context, name tables or receipt slots is required.
This is the engine end of the transport. The scheduler still owns publication,
memory ordering, the GPU call table and completion delivery.

#### Graphics records

The following accept a zero final G for sizing. Success returns total bytes.
An empty draw or absent program produces zero. A GL validation error sets the
first GL error. Negative transport answers preserve state and all granted bytes.
After -16 ask `commandPending(kind, indexed, indirect, counted)` for the first
missing token, supply it via `pixelSupply` and retry. Flags are 0 or 1, all zero
outside kind 7. Begin and Resume feedback use kinds 16 and 18 for this lookup.

- `recordDraw(form, mode, first, count, type, ptrLo, ptrHi, instances, bias,
  baseInstance, drawID, lower, upper, mappings G, output G)` emits kind 7.
  Form 0 takes zero type, pointer and bias. Forms 1 and 2 take first zero,
  unsigned byte, short or int indices and a client pointer or element store
  offset. Form 2 checks upper >= lower. The actual indices determine the range.
  Bias is signed. Fixed restart takes precedence. Split runs before adding bias.
  Each instanced attribute starts at baseInstance and advances by the quotient
  of instance number and divisor. Disabled position, zero count or instances and
  an entirely restarted draw enqueue nothing.
- A mapping table has 0–48 rows of five words, guest lo, hi, Cellar lo, hi and
  nonzero byte length. Use the exact table size. Guest intervals are disjoint.
  Each referenced range must fit one row. The output must miss every source
  grant, table, reserved immediate span, live record and owner placement.
  Client bytes are copied, including intervening stride bytes. No guest or
  indirect source needs to remain readable after return.
- `recordIndirect(mode, indexed, type, ptrLo, ptrHi, maximum, stride, counted,
  countLo, countHi, mappings G, output G)` reads GL arrays or elements command
  words, with type zero for arrays. For one command use maximum 1. Zero stride
  selects 16 or 20 bytes. Require four-byte alignment, nonnegative stride and a
  bound element store for indexed calls. Counted calls clamp to the parameter
  buffer word at countLo, countHi. At most 32 commands per batch. A first pass
  checks the complete batch and output. Records are consecutive, one sequence
  per nonempty draw, with drawID set to the original zero-based command number.
- `recordMulti(mode, type, draws, counts G, pointers G, biases G, mappings G,
  output G)` implements glMultiDrawElementsBaseVertex with the same two passes.
  Supply parallel int32 counts, guest-width pointers and int32 biases. A negative
  count rejects the whole batch. JS can execute other entries in that case.
- `recordImmediate(G)` replaces the final glEnd for queued work. It consumes a
  successful nonempty Begin stream into kind 8 with its own copy of the complete
  immediate record. An empty End closes the primitive. Short output leaves the
  primitive open. `recordProgram(G)` emits kind 9 for the installed program or
  pipeline with the same state and resources, without a draw or attachments.

For kinds 7–9 all offsets are bytes from the record start unless stated otherwise.
Words 8–13 and six attachment positions match kind 5. Word 14 points at a 32-word
control block. Words 15–22 are mode, first, count, index type, instances, signed
bias, baseInstance and drawID. Words 23–28 are min and max adjusted vertex, run
count, enabled slot mask, program count and fixed texture count. Word 29 points
past all resources, to the index stream if indexed or canonical payload for kind
8. Word 30 points at indexed run pairs (first index in stream, count). Arrays
have one implicit run. Word 31 points at vertex streams in ascending slot order.

Control words 0–6 locate Extra, back stencil, ImmediateState, current matrices,
16 texture environments, the size of one environment and first program. Words
7–11 give pipeline name and serial, VAO name and serial and patch size. Words
12–23 carry two inner and four outer f64 patch values. Words 24–31 give feedback
mode plus one (zero inactive), pause, session sequence, group serial, arena base
lo and hi, draw FBO name and pixel format. Server, indexed and other state copies
use this build's Rust layouts. Read scalar fields unaligned.

Each program starts with 12 words giving total bytes, selected link stage mask,
program name, object serial, executable serial, uniform version, link offset
relative to this program, link bytes, resource count, shader count, link artifact
and shader offset 48. Each shader contributes name, serial, stage, compilation
serial and artifact at link time. A single-stage CreateShaderProgramv has only its
link artifact. The complete compiler record follows, including the current store.
Resource rows follow it, then the next program. Fixed texture rows come last.
Resource rows keep the 20-word program snapshot prefix. For fixed rows word 1 is
the target and word 2 the unit. Word 8 includes two full Sampling copies for a
texture. Word 9 counts 80-byte physical level descriptors. They include blocks,
cube faces, multisample metadata and selected root levels for views. Words 15–19
are bound serial, view format, first layer, layer count and altered flag. Empty
samplers carry settings without a level. Missing required images and buffer
ranges refuse. Compressed levels are sampled inputs only.

Each stream has 20 words followed by inline client bytes when applicable. They
give row bytes, slot (0xffffffff for indices), buffer name, buffer serial, token,
data offset (record for clients, arena for buffers), data bytes, first byte address
or offset lo and hi, GL type, components or index count, effective step, flags,
divisor, first element, last minus first, original pointer lo and hi, binding and
relative offset. Flags 1, 2, 4 and 8 denote normalised, integer, long and generic.
For indices words 12 and 13 instead hold restart mode (0 off, 1 programmed,
2 fixed) and effective marker. Rebase fetches by first element. Guest addresses
are diagnostic only.

#### Pipelines, events and feedback

- `pipelineNames(count, create, G)`, `pipelineDelete(count, G)`, `pipelineIs(name)`,
  `pipelineBind(name)`, `pipelineStages(name, bits, program, active)` and
  `pipelineGet(name, pname, G)` manage 16 local slots. Create 1 realises names
  immediately. Active 1 selects the uniform writer, otherwise stage bits 1, 2
  and 4 select vertex, fragment and geometry. A current program takes precedence.
  The snapshot stores each distinct program once, with its selected stages.
- Events require a real output G. They return 128 bytes except Fence returns
  the sync name and feedback can append rows. `recordQuery(action, target,
  stream, name, G)` uses actions 0 Begin, 1 End (name zero), 2 Counter (stream
  zero), kinds 10–12. Words 8–13 are target, stream, name, serial, issue and
  pending flag. Use deviceQueries for external results. `recordFence(condition,
  flags, G)` kind 13 stores name, serial, condition, flags and device flag at
  8–12. `recordWait(sync, flags, timeoutLo, timeoutHi, G)` kind 14 stores name,
  serial and ignored timeout words at 8–11. A matching pending receipt blocks
  completeQuery and signalSync until acknowledged. Playback alone supplies
  neither a query value nor a fence signal.
- `recordBarrier(operation, flags, G)` kind 15 carries operation and flags at
  8–9. Operations 1–5 are Flush, Finish, MemoryBarrier, MemoryBarrierByRegion
  and TextureBarrier. The host must wait for actual completion where required.
- `feedbackVaryings(program, mode, count, G)` stores a request for the next link
  and advances the program revision. Supply count u32 lengths then the names
  concatenated without terminators, 64 names and 2048 bytes total at most, four
  names for separate mode. `feedbackInputs(program, G)` returns revision, mode
  (zero when unset), count and that payload. A short grant returns minus the
  required bytes. Match its revision to programInputs. The compiler resolves
  names, shader overrides, layout and strides in the link reply.
- `feedbackNames(count, create, G)`, `feedbackDelete(count, G)`, `feedbackIs(name)`,
  `feedbackBind(target, name)`, `feedbackBuffer(name, index, buffer, range,
  offsetLo, offsetHi, sizeLo, sizeHi)` and `feedbackGet(name, pname, index, G)`
  cover the default and 16 named objects. Range 0 binds a whole store. Start and
  size answers are 64-bit, other answers 32-bit. `recordFeedback(action, mode, G)`
  uses 0 Begin, 1 Pause, 2 Resume, 3 End (kinds 16–19). Mode is zero except at
  Begin. Words 8–12 hold primitive, Begin sequence, executable, object name and
  serial. Words 28–29 give the arena base. Begin and Resume append one
  160-byte resource per nonempty reflected
  binding with byte stride in word 10. Active draws include those outputs.
  A session keeps the points and extents from Begin across a paused rebind.

The earlier standalone calls and snapshots keep their own contracts. Use the
recording variants in place of the corresponding calls to join the common order.
No automatic enqueue on setters, old glEnd, programSnapshot or old query and
sync calls. The old program snapshot still rejects views, blocks and multisampling.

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

## Wave 9 inventory at the start of wave 10

The original 552-row `operations.fixture.js` remains frozen for the earlier
gate. The wave 9 overlay in `commands.itest.js` covers 38 additional rows.
That left the following 82 negative rows, by exact installer number. A
positive family still has the argument and execution limits documented here.

| Rows | Methods before wave 10, in installer order |
| --- | --- |
| 1, 2, 5, 6, 9 | leaves, takeBound, adoptShareGroup, prepare, commands |
| 11–13, 24–25 | raised, errorCause, putError, readDrawable, flushDevice |
| 120–124 | compare, storesAsked, bufferStore, storeVersion, takeStore |
| 141–142 | drawCarried, drawElementsCopied |
| 144–149 | passedOn, ringArrays, ringIndices, ringMarks, keepRing, ringByAddress |
| 151–152 | numberedDraw, drawTransformFeedback |
| 177–179 | clearBufferData, glClearBufferData, glClearBufferSubData |
| 181–184 | glMapBufferARB, glMapBufferRange, glFlushMappedBufferRange, glUnmapBufferARB |
| 196–197 | glDispatchCompute, glDispatchComputeIndirect |
| 213–216 | glDebugMessageControl, glDebugMessageInsert, debugMessageCallback, debugCallback |
| 217–221 | glGetDebugMessageLog, glPushDebugGroup, glPopDebugGroup, glObjectLabel, glGetObjectLabel |
| 240–243 | namedBuffer, glCopyNamedBufferSubData, namedFramebuffer, namedFramebufferTexture |
| 248, 251, 265–266 | namedRenderbuffer, glShaderBinary, framebufferNamed, framebufferBoundTo |
| 291, 298, 300 | programInUse (live object), glValidateProgramPipeline, glGetProgramPipelineInfoLog |
| 335–336 | glGetSubroutineUniformLocation, glGetSubroutineIndex |
| 337–339 | glGetActiveSubroutineUniformiv, glGetActiveSubroutineUniformName, glGetActiveSubroutineName |
| 340–342 | glUniformSubroutinesuiv, glGetUniformSubroutineuiv, glGetProgramStageiv |
| 383–388 | glEvalCoord1f, glEvalCoord2f, glEvalPoint1, glEvalPoint2, glEvalMesh1, glEvalMesh2 |
| 415–418 | glGenProgramsARB, glDeleteProgramsARB, glIsProgramARB, glBindProgramARB |
| 419–421 | glProgramStringARB, glProgramEnvParameter4fARB, glProgramLocalParameter4fARB |
| 422–425 | glGetProgramEnvParameterfvARB, glGetProgramLocalParameterfvARB, glGetProgramivARB, glGetProgramStringARB |
| 438, 462, 545 | countsKnown, glSpecializeShader, namedVertexArray |

## Wave 10 owner calls

`owner.engine` is the Wasm export table itself. Keep the existing tables and
signatures for earlier clients. Use the directory word and context id first unless
the signature below starts with root. G is (low, high, capacity) in Cellar bytes.
B is (low, high, length, capacity). Both words of a process address are separate
from both words of its translation. The old directory cannot be reopened with
these bytes. Start a fresh run and use the exported sizes.

The table above is the complete delta against the frozen installer list.
`owner.itest.js` checks that all 82 JS methods exist. It checks export presence
for direct entries and a representative of each family. This inventory does
not measure semantic parity. The following notes apply to those rows and to
DLL aliases outside the installer list.

### Context and transport

- 5 uses `shareLists(root, source, destination)` for a new group member.
  6 validates placement, 11 is the reference notification with no side effect.
  12 reads the current flag or numeric cause with `errorCause(0|1)`.
  13 restores both with `putError(code, cause)`. The host supplies the cause
  number. GetError takes the flag and leaves the cause.
- Register a DC alias with `wglDrawable(root, dc, key, width, height)`. Zero key
  unbinds that alias. `wglForget(root, key)` retires the surface and all its DCs.
  There are 256 DCs, 128 surfaces and 256 thread error slots. Use
  `wglSetPixelFormat(root, thread, dc, index)`, `wglGetPixelFormat(root, thread, dc)`
  and `wglLastError(root, thread)`. A success preserves the last failure.
  Set contextFormat at creation. `wglSelect(root, thread, id, draw, read, flushed)`
  checks the two formats and exclusive ownership. A device switch needs the old
  context number in flushed after its flush, otherwise -15. Query
  `selectedDrawable(read, field)` for key, width, height or format (0–3).
  threadEnded also clears the thread error.
- 24 `readDrawable(dc, key, w, h, sequence, sourceG, destinationG)` requires
  the last issue number, playback and an exact BGRA plane. A changed request
  returns -17. 25 uses the submission receipt for Flush. 120 is the standalone
  `compare(func, value, reference)`. For 438 enable `collectCounts(1)` before
  completion. `countsKnown(G)` measures with a null grant and otherwise drains
  up to 64 packed issue u32 and result f64 pairs.
- 2 `takeBound(blockG, takenG)` reads 1800 bytes starting at GL_BLOCK.ARRAY_BUFFER.
  Supply 576 bytes of previous pointer words, initially zero. Changed pointer
  calls use the routine's 32-bit addresses. Names must already be realised.
  The new pointer snapshot, both units, enables, pointers, buffer, assembly and
  texture bindings commit together. This does not create names or import a VAO.
- 141, 142 and 151 use `drawRing(recordG, drawId, outputG)` or recordDraw.
  Supply a complete slot 47–50 with length and dword padding. Slot 47
  carries one client interval. Slot 49 contains padded indices and up to
  16 disjoint address-length pairs followed by the padded vertex runs.
  Slots 48 and 50 take copied indices or a bound element offset and use
  buffer-backed vertex streams. A null output measures. The output owns
  all copied bytes. `uploadRing(recordG)` applies one slot 51 or 52 from its
  inline bytes. 144 `passedOn(twin, mode, count, type)` tests eligibility.
  145 `ringArrays()` returns a client-slot mask. 146 `ringIndices(count, type,
  copiedBytes)` selects a copy. 149 `ringByAddress(mode, type, lo, hi, flat)`
  checks the direct index path. The caller supplies the flat-input bit.
- 1 `leaves(twin, maskG)` copies up to 512 slot flags. Zero selects local
  execution, one leaves a slot to the twin and two defers the active texture
  selector to the next local command. 9 `commands(runG)` accepts one contiguous
  run in commands.js order. Local fixed state and pointer slots 3–39 and
  42–46 use existing realised objects. Skipped slots through 52 count too.
  The whole run is checked before playing. Split at other slots and use their
  typed owner entries. Unsupported local slots return -3.
- 147 `ringMarks(recordG, verdict)` takes one complete slot 48 or 50. For
  aligned native index lists of at least 512 record words, zero requests a
  write-watch result. Supply 1 kept, 2 handed, 3 written or 4 unknown.
  It returns 1, 2, 3 or zero respectively. 148 `keepRing(recordG, outputG)`
  measures with null output or copies a mapping row and the exact index
  bytes into an exclusive grant. Pass the first 20 bytes to recordDraw.

### Legacy state and objects

- 383–388 run the one- and two-dimensional evaluators as direct calls and
  display list commands, including grid points, mesh traversal, automatic
  normals and the float and double vector forms. Coordinates and colour come
  from the enabled maps for that vertex. The current attributes survive.
  Use the previous reserveImmediate and listBytes protocol for whole meshes.
  There is no colour-index lane in a canonical vertex.
- `generatedVertex(unit, x, y, z, w, G)` returns 104 bytes. Offsets 0 and 16
  are primary and secondary float4, 32 is transformed normal double3 and
  56, 72 and 88 are eye, clip and generated texture float4. It uses front
  material, colour material, lights, normalisation and the unit's generators.
  `builtinMatrix(stack, flags, G)` writes float values for stacks 0–17,
  modelview-projection 18 or the nine normal-matrix entries 19. Flags 1
  and 2 select transpose and inverse. Consult the return count before use.
- RenderMode keeps the selected mode and reports zero hits. InitNames,
  PushName, PopName, LoadName, PassThrough, SelectBuffer and FeedbackBuffer
  match the loss entries in exports.js. Pass split pointers, then a final
  acknowledgement word. Zero asks for the loss report with -22. One returns
  zero without touching the supplied buffer or creating a name stack.
- 121–124 `storesAsked(key, named, field)` selects pending token, token,
  name, byte length, write version or object serial (0–5). `storeVersion(name)`
  reads the version. `bufferStore(name, token, version, G)` reads CPU bytes
  or asks for device bytes with -16. `takeStore(name, token, version, G)`
  accepts the exact pending extent once. Rewrite or reuse invalidates the reply.
- 177–184 and 240–241 cover bound and named store definition, queries,
  copy, clear, mapping and readback. Map takes the target or name and access,
  or offset, length and flags. Append (guestLow, guestHigh, G) to Map,
  FlushMappedBufferRange and Unmap. Both addresses and the exact extent
  max(1, length) must match on every use. The guest address modulo 64 equals
  offset modulo 64. Map returns one for success, with the supplied guest
  pointer as the DLL answer. The pinned translation excludes other grants.
  Flush offsets are map-relative. Explicit flush leaves other bytes unwritten.
  `refreshBufferMap(name, guestLow, guestHigh, G)` imports persistent writes.
  An unchanged refresh preserves the version. A read of dirty persistent
  bytes returns -19 before copying or issuing a draw. Use `dirtyBuffer()`
  to find a name in the share group, refresh and repeat until zero, then retry.
  Buffer updates, clears, copies, query writes, pixel pack, pixelSupply
  and takeStore mirror the intersection back to the pinned range.
  A dirty map also stops pixelDevice with -19 before assigning a new token.
- 242–243, 248, 265–266 and 545 use named framebuffer, renderbuffer and VAO
  entries without temporary binds. The framebuffer helpers return serials.
  Named clears take name, buffer, index, input G (or depth and stencil for fi)
  and a record G. Measure with null output. Kind 5 word 15 holds the mask,
  16–17 the type and draw index, 18–21 the argument bits. Zero type still
  selects ordinary imageClear. Attachment rows retain their generations.

### Compiler replies and records

- 213–221 keep four debug contexts with group filters, messages, labels and
  callback pointers. Callback and user values are split pointers. Insert
  takes source, type, id, severity, text B. Push takes source, id, text B.
  Append callback G to Insert, Push and Pop. A delivery takes 37 + text length
  bytes including both pointers, source, type, id, severity, length including
  NUL and the terminated text. Without a callback, GetDebugMessageLog takes
  count, total text budget (-1 for headers only) and G. It returns the number
  of messages and stores each five-word header followed by its text.
- 251 and 462 use `glShaderBinary(count, namesG, format, B, ticket, accepted)`
  and `glSpecializeShader(name, entryB, count, indicesG, valuesG, revision,
  error, artifact, logB)`. Zero ticket or revision asks for the producer.
  Retry with programTicket or the shader revision and the same inputs.
  Zero revision on CompileShader or LinkProgram and zero ticket on
  CreateShaderProgramv also request the compiler without installing a result.
  The producer checks SPIR-V and compiles the chosen entry and constants.
  Rust keeps binary status, source bytes, log and artifact generations.
- 291 `activeExecutable(index, field)` gives name, object serial, executable,
  version or stage mask (0–4) for a selected owner. 298 and 300 use
  `validationInput(name, field)` for pipeline serial, vertex, fragment,
  geometry executables and their object serials (0–6). Supply fields 0–3,
  success and log B after name to ValidateProgramPipeline. Zero serial asks
  for composition on a nonempty pipeline. The info log holds up to 2048 bytes.
- Default-block leaf locations may have gaps. Store word offsets stay dense.
  A nested array is represented by separate paths such as table[1][0] with
  the innermost count in word 4. Lookup recognises table[1] and table[1][i].
  Struct fields keep all preceding indices. Vertex input arrays advance by
  the type's slot width. Compatibility attributes keep their semantic slot
  and missing public location. Block members refer to a holder row.
- 335–342 use link classes 0x92e8 + stage ordinal for functions and 0x92ee
  + ordinal for subroutine uniforms. Type zero, size one, word 5 is the
  function index (0–255, sorted, gaps allowed) or uniform location (0–1023).
  Word 6 is the stage bit. Word 13 counts compatible u32 indices immediately
  after the uniform name. Word 14 is zero on input. A command snapshots a
  selected index plus one there. Choices are scoped to the executable.
- 415–425 include shared ARB assembly objects, default objects, environment
  and local parameters, text and error queries. The scalar and vector f/d
  calls use a float parameter file. A double getter widens the stored values.
  Vector setters copy values into lists at capture. ProgramString takes target,
  format, B, ticket, serial, artifact, position and reply G. Query
  `assemblyInput(target, 0|1)` for ticket and bound serial. Zero ticket
  requests parsing. Success takes seven u32 counts in parser order, failure
  takes the diagnostic bytes and preserves the previous program. Capacity
  is 32 rows, 8192 source and 1024 diagnostic bytes. An enabled assembly
  program adds six words (bytes, target, name, serial, artifact, source
  length), 1536 environment bytes, 4096 local bytes and the source before
  the GLSL section in a graphics command.
- 152 uses the active monolithic program or the selected geometry or vertex
  stage. Read `captureSequence(name)`, then supply `captureCount(name, end,
  vertices)` once playback reaches End. `drawTransformFeedback(mode, name,
  stream, instances, mappingG, recordG)` waits for stream zero's count.
  Other streams generate no work. 196–197 append record G to DispatchCompute
  or to a split indirect offset. Kinds 20 and 21 use grid words 15–17 or
  the indirect store reference and offset at 18–21.
- `commandInfo(root, sequence, field)` fields 7–12 are token count, three
  executables, issue and predecessor. Fields 16 onward enumerate held tokens.
  `readCommand(root, sequence, byteOffset, bytes, G)` copies a held range.
  `readGeneration(root, sequence, token, byteOffset, bytes, G)` reads a
  retained store even after renaming. A different token or a completed
  sequence returns -17. Offsets are relative to the store's beginning.
  `waitPlayed(root, sequence)` returns -15 until imagePlayed. Keep the
  producer's record grant immutable and exclusively reserved until then.
  A playback receipt does not signal a fence or invent a GPU result.

## НЕ НАПИСАНО

- Unknown rotation triples, and nonzero axes with nonfinite radians or magnitude above
  524288 radians, stop with -3. The measured profiles cover finite inputs in that range.
- Converting nonfinite values to integer64. The JS export throws RangeError before its
  guest write. Rust refuses the whole query as unsupported, including mixed vectors.
- WGL still needs external handle allocation, real GDI surface notifications,
  procedure and swap dispatch, published Win32 last errors, returned places,
  string pointer lifetime and routing of DLL calls to the selected thread.
  The caller supplies stable numeric drawable keys and reports size changes.
- Ring reservation, cross-thread publication, playback and writeback. No runtime
  switch or renderer changes. The wave 9 order requires explicit recording calls.
  No arbitrary BytePieces walker, general variable-payload interpreter, host
  write-watch history or remote kept-range allocator. The owner uses explicit
  grants and individual drawRing, uploadRing or recordDraw calls. Ring marks
  are per draw, without the JS run summary.
  Copied runs must be contiguous per attribute, mutually disjoint and
  individually representable in the routine's 32-bit process address space.
  A ring record split across input pieces must first be made contiguous.
  Double-width process addresses remain available through recordDraw.
  No automatic submission, divergence diagnostics or command scheduling.
- No renderbuffer pixel plane or separate per-sample backing. The multisample store
  holds one model image, sample count and fixed-location flag. The device must perform
  the actual blit, resolve, per-sample shading and renderbuffer lifetime management.
  Depth and stencil blits produce no transfer. Colour blits select one destination.
  No device copy of the framebuffer for CopyPixels. No automatic discovery of dirty
  regions or device writes. ReadPixels and framebuffer copies require a CPU plane of
  the attached size. Processor painting into a bound draw FBO refuses with -3.
- No sized block mip generation, RGTC/BPTC encoder, compression of ordinary sRGB uploads,
  independent view mip generation or arbitrary conversion between storage layouts.
  No zero-length views, gathering separate cube faces into one array, linear legacy
  S3TC to sRGB views, or expanding a legacy block level to RGBA under a view.
  Named cube updates cover one face per call. CopyImageSubData excludes cube targets,
  renderbuffers and conversions needing repacking.
  The older program snapshot cannot represent block, view or multisample levels.
- No glyph rasterisation, accumulation plane, stencil writes, index or depth pixel
  drawing. Bitmap advances a valid raster position and Accum does nothing as in JS.
  No list recording for frame grants, device records or named ordinary subimages.
  Lit raster colour and fog can differ at rounding boundaries for nonintegral powers
  and exponentials. No general bit-exact transcendental guarantee for these paths.
- List uploads validate the current target and subimage extent during capture. They
  freeze conversion then. A subimage replay against a different internal format
  refuses with -3. There is no deferred device-frame copy or proxy command. Invalid
  pixel map lengths and invalid viewport array ranges are checked at capture.
  No stencil transfer or index shift during conversion.
  Depth scale and bias are query state. More pixel differences are listed below.
- No runtime compiler adapter or external artifact cache. The gate encodes actual
  JS compiler results and separate synthetic metadata. No changes to shader-language
  or the renderer. SPIR-V validation, ARB parsing, pipeline composition, generated
  device code, compute execution and device barriers require an external producer.
  The caller must keep compiler request inputs stable until reply. No guest
  callback execution. CPU-only barriers perform reference validation.
  Geometry, tessellation and feedback fields carry reflection supplied by a producer.
  There is no GPU execution gate. No per-version entry filtering or WGL/DLL marshalling
  for the new calls. The gate uses desktop 4.6 compatibility.
- Arrays use flattened compiler leaf paths and one consecutive inner dimension.
  No aggregate writes, recursive type graph, per-element holes within one leaf,
  or automatic expansion of a compiler's aggregate type. Matrices have 2–4 columns and
  rows, consecutive column slots (two slots for long columns of 3 or 4 doubles) and a
  column-major default store. No independent f64 storage, automatic block repacking or
  automatic insertion of derived matrices in user uniforms. No Unicode or embedded
  NUL translation at the ABI.
- No feedback session output allocation or writeback. Begin uses
  supplied link reflection. Device format, completeness and hazard checks remain.
  Separate stage snapshots do not merge same-name uniforms across programs.
  No list compilation or conditional rendering for the new records. Negative or
  overflowing biased indices and insufficient stores refuse. Zero-work draws
  elide empty renderer requests. Indirect counts and first vertices fit signed i32.
- No automatic guest allocator, scan of unrelated persistent stores, discontiguous
  ranges within one attribute or complete DLL spelling and EXT alias coverage.
  The process adapter must select the ABI, translate and pin guest spans, expand
  pointer arrays for shader strings, names and draw indices, and marshal pointer-sized
  return values and handles. The separate multibind inputs need no row packing.
  Querying a pointer outside the guest width refuses with -2.
- Generated attributes are available explicitly. No two-sided triangle lighting,
  colour-index evaluator output, or implicit rewriting of a raw vertex stream.
  Polynomial rounding can differ from JS exponentiation. Reset status reports
  zero. No hit testing, name stack or feedback token generation behind the DLL
  loss entries. No new list encodings for debug, mapping, DSA or GPU records.
- Drawing under a condition, poll-triggered replay, GPU counter acquisition, scheduling,
  timers, waking a guest and issuing a device flush. The queue receipt protocol has
  no submission adapter here. The original positive
  wait returns -15 and a repeat after signalling observes ALREADY_SIGNALED. Use the
  explicit waitStart and waitResume protocol to preserve the original wait.
- Recording, copying, stack restoration and deletion effects for the missing operations
  above. Unsupported operations must stop at the owner. No JS fallback or runtime switch.

### Pixel model and differences

- Legacy colour formats keep RGBA8 even for RGB16, RGBA16 and RGB10_A2. Normalised,
  signed normalised, integer, half, float, sRGB, packed RGB, depth and stencil formats
  follow formats.js and texture-transfer.js. An ordinary TexImage request for RGTC,
  BPTC or sRGB S3TC keeps its uncompressed twin. Legacy S3TC requests keep RGBA bytes
  and report the requested block size. The bound compressed getter encodes ordinary
  legacy rows on demand. The named getter reads zeros when no original blocks remain.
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
running the nine integration files with the installed Cellar. Run one test at a time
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
reference profile and individual mismatched samples on both widths. The wave 7 gate
injects the two complete triples in separate empty directories.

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

### Wave 6 gate

`programs.itest.js` is separate from the previous gates. Use the same preload and
one-at-a-time runner above. The generated module still
needs regeneration and both widths need central verification. No GPU or new dependency
is required. Keep the existing no-data, no-stack, no-indirect-call wasm checks enabled.

Eight seeded runs per width share programs between two actual contexts and use
`compileShader` and `linkProgram` from the reference as the independent producer.
`programs.fixture.js` encodes their public results for the test only. The gate checks
errors in order, source boundaries, stale requests, malformed rows, corrupted resident
metadata, aliased and short grants, active and absent names, reflected properties,
uniform stores and versions. Refused transactions compare both states, the directory,
the arena and guarded guest bytes twice. Memory64 uses reached addresses above 4 GiB
with a distinct low-word guard. Targeted cases cover failed compilation and interface
links, relink recovery, a third isolated context, conventional semantics, signed zero
and NaN payloads, doubles, storage blocks, atomic counters, image and sampler units,
pending bytes, duplicate store holds, deletion, name reuse and release after teardown.

The compiler lifetime case fills all 32 pending bindings and replaces the final
output while an input has the same spelling. A failed compilation invalidates two
outstanding link requests. The peer checks the attachment bytes with an exact grant.
An in-use program then fails relink, receives a uniform write and supplies a snapshot
of its last successful executable. The record must survive reuse of both public names
and destruction of both contexts. Old replies to the reused names must return -17.
The gate also retries invalid high address words and a compile log crossing one byte
into the peer context before accepting the real compiler log.

Two independent mutations to check after regenerating both widths each time

1. In `apply_uniform` replace the transposed source index by `k`. The deterministic
   second mat2x3 should read back 1, 3, 5, 2, 4, 6. The mutation keeps 1 through 6.
2. In the final hold loop of `capture_program` increment only when held is zero.
   The same buffer supplies a vertex array and a uniform block. The gate expects two
   holds for its pending-then-supplied generation before the first replacement.

### Wave 7 gate

`operations.fixture.js` assigns numbers 1 through 552 in JS context installer order,
including helpers used by the DLL. There are 465 gl-prefixed methods and 87 other
methods. Wave 7 had 405 named entries and 147 refusals. Wave 8 moves 27 rows to
concrete entries, leaving 432 named rows and 120 explicit -3 responses. A family row identifies
a representative entry with its own numeric ABI. This is a gate inventory and does
not dispatch runtime calls. A named row does not imply support for every argument,
device path or alias. The differences above still apply.

`state.itest.js` checks the inventory against the installed reference functions,
compares the complete gl-prefixed set, checks the corresponding wasm entries and
requires a loud unsupported response for negative rows. It reuses the real Cellar
fixture with the distinct low-address guard on memory64. The seeded cases compare
indexed state, masks, EXT stencil selection, environment restore, map and stipple
payloads, texture definitions, priorities and ordinary uniform writes. The program
comes from the JS compiler and linker and its actual chosen location is queried.
A sharing context plays a list after the creator is destroyed. Another list writes
a uniform before reaching a device-only subimage. Refusing twice must leave both
that uniform and the complete directory, arena and guest memory untouched.
The gate also checks query buffers, split timestamps, sync output overlap, deletion
during a wait and thread/DC conflicts. The parked wait and WGL status cases exercise
the numeric engine contract directly.

Source only. Regenerate both widths centrally before running any gate. Keep the existing
no-data, no-stack and no-indirect-call checks. Run the exact matrix sweep on both Apple
ARM64 Node versions as well as the original host. No checks were run on the worker.

Two mutations for the central runner

1. In `waitResume`, replace `>= c.wait_duration` by `> c.wait_duration`. Starting at
   (0xfffffffd, 0) and resuming at (4, 1) must expire after exactly seven nanoseconds.
2. In `query_buffer`, change the signed 32-bit upper limit from 2147483647 to
   4294967295. The result 2^32 + 17 must store ff ff ff 7f at buffer offset 13.


### Guest ABI follow-up

`guest.itest.js` uses real OPENGL32 handlers, process ports of both widths and both
Cellar widths. The memory64 destination and inputs have live guards at the same low
word. The x86 port uses the last 64 KiB of the 32-bit address space. The gate checks
the final legal byte, overflow, unaligned exact and oversized grants, repeated short
and alias refusals, null destinations and null values, client restore, mapped colour
fetch, normalisation flags, unmapped buffers and signed multibind arrays. A short
generic pointer query after PopClientAttrib must preserve the restored colour pointer
for an exact-width retry through both the generic and conventional names. It also
checks two independent owners in one run. The 193-context lifecycle test uses 80 MiB
of hot memory. Context count and retirement order are unchanged.

Two additional mutations for the lead

1. In `pointer_output`, replace `let bytes = c.pointer_bytes();` by
   `let bytes = LEGACY_POINTER;`. The x86/memory64 case must reject this mutation
   on the four-byte retry and on the guarded sixteen-byte grant.
2. In `circular` replace the fused Horner steps by ordinary multiply and add while
   retaining the fused final corrections. The forced OTHER case in `state.itest.js`
   checks the sine entry at 49.22717683017254 degrees. Its expected value is
   0.7573049043210669, one rounding step above 0.7573049043210668.

### Wave 8 gate

`images.itest.js` adds six cases per width. The objects fixture creates two sharing
desktop contexts and real Cellar memory. On memory64 the unaligned guest spans start
above 4 GiB with a guard at the matching low word. Use freshly generated bytes from
this lib.rs on each width. No browser, GPU or separate shader compilation is needed.

- Four seeds exercise all sixteen block formats, including BC6H mode prefixes and
  the eight BC7 modes. Compare raw, decoded and boxed answers, GL errors, changes
  through a peer, list replay after input replacement and legacy mip levels.
  DXT1 alpha 127 and 128 isolate zero and one contributing colour sample. Cube
  reads cover a short grant, six distinct faces, a zero-depth box and a three-face
  range with a patched middle face whose named compressed bytes read as zeros.
- The view case patches one layer of a nested immutable view, compares the root
  and a copy and checks the retained compressed generation through a replacement.
  A deleted texture leaves a free settings slot before the source. Queries check
  the filter copied into each view and the original's independent filter.
- Snapshot and queue cases compare shared sampler state, integer borders, local
  image bindings, environment and generation contents. The queue crosses contexts
  and wraps once. A 33rd issue must refuse before any write, then succeed after
  playing the first record.
- Raster and framebuffer cases compare actual JS window colour and depth bytes,
  clear masks, raster position, bitmap motion, zoom, fragment operations, maps
  and overlapping copies. The device rectangle payload is compared with JS window
  pixels. The frames case checks both fixed-location values across redefinition
  and named storage. Equal sample counts with differing fixed-location flags must
  pass JS status and refuse capture before either hold. Matching attachments then
  produce a clear with two occupied rows. The resolve checks the source flag and endpoints.
  There is no device execution oracle. Opaque record regions
  are saved after capture to check immutability on subsequent calls.
- Refusals repeat with byte comparisons over both context places, the directory,
  arena and guest span. These include stale order, invalid context, short final
  bytes, one-byte overlaps, device supply and a mixed-sample capture.

Two mutations for the central runner

1. In `block_upload`, set `slice` to zero instead of using `s.slice(face_of(target))`
   for an array. The view case expects the patch in root level 1 at bytes 16–31.
2. In `imagePlayed`, remove `sequence != queue.played + 1 ||`. The snapshots case
   must reject receipt 2 before receipt 1 with -17 and both holds unchanged.

Source only. Regenerate centrally and run one test at a time across both machines.
Keep the existing wasm checks for imports, data, stack usage and indirect calls.
The worker did not run builds, tests, lint, type checks or mutations.

### Wave 9 gate

Regenerate both glContext byte modules centrally from this lib.rs before running
`commands.itest.js`. Run serially across both hosts. Each of eight cases has three
configurations, x86 in memory32, x86 in memory64 and x64 in memory64. The wide run
needs the Cellar 4 GiB reaching placement plus 32 MiB hot. A second Wasm instance
takes the same root for draw submission and retirement. The JS capture reads real
context renderer requests synchronously. No browser, GPU or remote adapter is used.

- The seeded client case compares indexed instanced draws with both restart modes,
  three index widths, signed base vertex, divided attributes, high pointers and
  source replacement. The direct batch uses unaligned split pointer tables and a
  final short range, then 31 occupied receipts before a two-draw retry. Counted
  indirect draws compare the GL draw IDs and element offsets.
- Store and program cases cover missing bytes, supplied tokens, peer replacement
  and deletion, a detached and reused shader number, reusing a program number,
  and compressed 2D and cube data, a multisample level and a mip view in one
  real shader. Check the linked bytes against the JS executable. Keep queued
  generations through release of both contexts and retire once in order.
- Compare a pipeline uniform and reuse the deleted program name in a peer.
  Public lookup must find the new program while the bound pipeline still records
  the old serial and executable. Retire its two records separately.
- Compare named feedback points and the JS Begin session. Pause, change a binding,
  resume and end. Restore the object name at byte 400 after the ACTIVE query
  overwrites it. Check deletion, the default binding and the pending holds through
  relink and each of the five acknowledgements.
- The mixed order checks a query, clear, End, fence, server wait, program and
  barriers, including queue wrap and delivery of the query answer. Repeated host
  refusals compare both contexts, directory, arena and client/output bytes.
- The wave 8 image gate keeps its original oracle. On an earlier failure cleanup
  diagnostics accompany the original exception. On success every cleanup error
  fails the test. No successful path drains unacknowledged records for the test.

Keep the release checks for imports, data, indirect calls and `__stack_pointer`
on both widths. The scalar loops in `ShaderTable::named` and `ShaderTable::serial`
avoid the iterator stack frames reported for glCreateShaderProgramv and pipelineStages.

Two isolated mutations for the central runner

1. Add `&& o.public()` to the match in `ShaderTable::serial`. The pipeline case
   must still find its deleted stage by serial after a peer reuses the public name.
  The mutated stage query returns zero.
2. In `feedbackDelete`, omit `write_bytes(o, 0, 1)` for the named object.
   After the name is restored at byte 400, glIsTransformFeedback must return
   zero in both implementations. The mutation leaves Rust reporting one.

Source changes only. Generated bytes are unchanged. The worker ran no compiler,
builder, test, type checker, linter, benchmark or mutation.

### Wave 10 gate

Regenerate context.bytes.js centrally from this lib.rs for both targets before
running owner.itest.js. Run one test at a time across the machines. Keep all
previous gates including the Wasm import, data, indirect-call and stack checks.
This checkout has no wave 10 build or test results. Generated bytes are unchanged.

The new gate uses actual OPENGL32 handlers and a Cellar guest port for 4- and
8-byte pointers in each memory width. Memory64 needs a reached range above
4 GiB and the untouched low-word guard. A second Wasm instance imports the same
state. The fixture supplies scratch mapping storage and external replies. No
browser, driver or real GPU is needed. Seeded list replay compares the JS
immediate pieces and current state. Other cases compare DLL buffers, queries,
errors, ARB parser counts, lighting, linked metadata, validation logs, grants,
persistent writes, stale answers and retained command and buffer bytes after
renaming. Slot 52 uses a DLL subdata call as oracle. Slots 47 and 49 check
the recorded payload after the input is overwritten. The sparse compute
packet is synthetic. The gate does not run every alias or every ring slot.

Two mutations to try after regeneration, separately, regenerating both widths
for each change. Neither mutation was run here.

1. In map_finish copy from at instead of at + start. The explicit flush of five
   bytes starting at two must change the named readback against the DLL.
2. In copy_choices omit the +1 written to resource word 14. The saved compute
   command must contain 6 for function index 5 even after the program changes.
