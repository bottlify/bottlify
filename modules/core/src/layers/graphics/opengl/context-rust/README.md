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
the directory and every live context in it. The grant protects all other places. A null
destination suppresses the write. A positive result is the number of components written.
Integer64 writes two words per component. No i64 crosses the call boundary. Other GL
calls return zero except IsEnabled and GetError.

A GL error sets only the first pending error. GetError consumes it even inside Begin, as in
the reference. Negative answers require action by the caller before continuing.

| Status | Meaning |
| --- | --- |
| -1 | Invalid context place, layout or creation inputs |
| -2 | Invalid address or span, including short output. No bytes written |
| -3 | Unsupported operation |
| -4, -12, -16, -32, -48, -64, -128 | Short input. The magnitude gives the total bytes required |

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
The directory layout is 0x474c4402. Always use `directoryBytes()` for placement.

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
- Both attribute stacks, 16 levels each. The Rust field groups in `attributes!` define every
  mutable record saved here. As in the reference, unrelated bits save nothing. ENABLE_BIT
  restores texture enables across units. TEXTURE_BIT also restores the active unit.
- Viewport, scissor, depth range, clear values, depth and colour masks, blend functions and
  equations, alpha and depth functions, logic op, culling, winding, polygon mode and offset,
  clip control, point and line parameters, shading, sample coverage and masks, pixel stores.
- Core and forward-compatible restrictions and Begin/End legality for empty primitives.

## НЕ НАПИСАНО

- Rotation on unmatched numerical profiles, including the observed Apple ARM64 Node
  24.24 and 26.15 results. The probe distinguishes the observed profiles. It cannot
  prove equivalence for an arbitrary new math library. On the supported profile a nonzero
  axis with nonfinite radians or magnitude above 524288 radians also stops with -3.
- Converting nonfinite values to integer64. The JS export throws RangeError before its
  guest write. Rust refuses the whole query as unsupported, including mixed vectors.
- WGL integration, context selection and sharing, display lists, drawing, vertex submission,
  records for the graphics thread, and reporting through the live run. Begin/End here only
  guard state calls. There is no framebuffer or program validation for a draw.
- Applying lighting and colour material to vertices, current vertex attributes, evaluator
  and pixel maps, remaining setters, indexed state and queries, pointer and string answers.
  Derived draw matrices and display-list capture remain outside the implemented GL calls.
- Object names, bindings, arrays beyond their enables, textures beyond unit selection and
  enables, transfers, programs and shader state, debug logs, queries and synchronisation.
  Their initial answers apply only until the first unsupported operation, which stops here.
- Attribute data for the above parts and copying attributes between contexts. The stacks
  cover the mutable state listed above. No GPU calls arise in these entries.

## Gate

From the repository root, build the changed bytes with rustc 1.100.1, then run the four
integration tests with the installed Cellar. Use the VM's shared build and measurement
lock for each command.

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
    node --test --test-concurrency=2 --test-isolation=none \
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
