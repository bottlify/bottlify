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
Rust checks the complete write against room, memory size, overflow and overlap with the
current context and its directory. It relies on the grant for all other places. A null
destination suppresses the write. A positive result is the number of components written.
Integer64 writes two words per component. No i64 crosses the call boundary. Other GL
calls return zero except IsEnabled and GetError.

A GL error sets only the first pending error. GetError consumes it even inside Begin, as in
the reference. Host failures are negative. The caller must stop and report these.

| Status | Meaning |
| --- | --- |
| -1 | Invalid context place, layout or creation inputs |
| -2 | Invalid output span, no bytes written |
| -3 | Unsupported operation |

For a missing entry point call `owner.unsupported(operation)` with its numeric identifier.
It reports the loss through the optional `report(operation, status)` and throws. The raw
`unsupported()` export returns -3 to a wasm caller. A nonfinite integer64 result also returns
-3 with the output untouched. The public entry reports that failure by pname and throws.
A 32-bit integer query follows the reference's ToInt32 conversion and writes zero for each
nonfinite component. No call continues in a JS implementation.

## Implemented

- All 468 records of the initial state table, version and profile queries, initial matrix
  and stack queries, and the extra numeric answers of the context installers.
- glGetBooleanv, glGetIntegerv, glGetFloatv, glGetDoublev and glGetInteger64v, including
  normalised integer colours, masks, vectors and invalid enums.
- glEnable, glDisable, glIsEnabled and glGetError. All 84 server enables, per-unit texture
  targets and generation, eight client enables and separate coordinate arrays. Unit selectors
  use the context's glActiveTextureARB and glClientActiveTextureARB names.
- Both attribute stacks, 16 levels each. The Rust field groups in `attributes!` define every
  mutable record saved here. As in the reference, unrelated bits save nothing. ENABLE_BIT
  restores texture enables across units. TEXTURE_BIT also restores the active unit.
- Viewport, scissor, depth range, clear values, depth and colour masks, blend functions and
  equations, alpha and depth functions, logic op, culling, winding, polygon mode and offset,
  clip control, point and line parameters, shading, sample coverage and masks, pixel stores.
- Core and forward-compatible restrictions and Begin/End legality for empty primitives.

## НЕ НАПИСАНО

- Converting nonfinite values to integer64. The JS export throws RangeError before its
  guest write. Rust refuses the whole query as unsupported, including mixed vectors.
- WGL integration, context selection and sharing, display lists, drawing, vertex submission,
  records for the graphics thread, and reporting through the live run. Begin/End here only
  guard state calls. There is no framebuffer or program validation for a draw.
- Changing matrices, lighting, materials and current vertex attributes, evaluator and pixel
  maps, remaining setters, indexed state and queries, pointer and string answers.
- Object names, bindings, arrays beyond their enables, textures beyond unit selection and
  enables, transfers, programs and shader state, debug logs, queries and synchronisation.
  Their initial answers apply only until the first unsupported operation, which stops here.
- Attribute data for the above parts and copying attributes between contexts. The stacks
  cover the mutable state listed above. No GPU or byte requests arise in these calls.

## Gate

From the repository root, build the changed bytes with rustc 1.100.1, then run the three
integration tests with the installed Cellar. Use the VM's shared build and measurement
lock for each command.

```sh
node modules/core/scripts/build-rust-bytes.mjs --changed
cd modules/core
node --test --test-concurrency=2 --test-isolation=none \
    "src/layers/graphics/opengl/context-rust/*.itest.js"
```

The gate compares answers and guarded output buffers on both widths. It exercises
five version/profile settings and interleaves three contexts for each of 24 seeds. A separate
test uses actual shared memory above 4 GiB, with a different live output at the low address.
The DLL gate calls OPENGL32 handlers for low-byte booleans, signed zero and nonfinite
values. The lifetime gate verifies actual placement reuse and retained calls after release.
