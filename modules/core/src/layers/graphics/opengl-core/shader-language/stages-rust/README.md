# GLSL stage linkage and pass entries

Off. The central build key is `glStages`. Its source is this directory's `lib.rs`, its target
`stages.bytes.js` and its constant stem `GL_STAGES`. The two builds share the same ABI.
[stages.js](stages.js) opens one instance with `createGlStages(run)`. It returns `kernel`
(the Wasm exports) and `layout` (the frozen results of the zero-argument exports).
The entry has no live importer. Only the test fixture translates JavaScript checker objects.

The references are [glsl-link-tess.js](../../../opengl/glsl-link-tess.js),
[glsl-link.js](../../../opengl/glsl-link.js),
[glsl-wgsl-tess.js](../../../opengl/glsl-wgsl-tess.js) and
[glsl-wgsl.js](../../../opengl/glsl-wgsl.js). The common body writer lives one directory up.
Rust here merges checked shader objects, walks their calls, links the stage signatures,
allocates register numbers and writes the pass declarations, entries and draw interface.
There are no callbacks. The writer emits literal bytes from instruction immediates.

## Calling convention

All arguments and results are i32. A span is a byte address split into unsigned low and high
words followed by an unsigned byte length. High words are zero on memory32. A zero address
requires zero length. Keep each complete span accessible, contiguous and pinned for the call.
The three full grants must be disjoint even if only a prefix is used. Unaligned is fine.
One caller owns the work and reply exclusively and holds the input immutable.

* `work_bytes(rows)` returns the exact scratch requirement for the total input row count,
  including row zero. Zero means the count is outside 1 through `MAX_ROWS` (65536).
* `stages(inLo, inHi, bytes, workLo, workHi, room, outLo, outHi, capacity)` links and emits.
  The caller can place scratch once with `run.place(bytes, { name: 'stages' })` and give it
  back with `run.give`. Clear the required prefix before first use. Rust restores the zeros
  before returning. It never uses the surplus.
* To size a reply, supply `0, 0, 0` for the last span. A positive return gives the exact
  **total bytes** required. Retry with at least that many. The sizing walk uses the same
  emitter with stores disabled. No previous reply is needed or consulted.
* Return zero means a complete reply, including a rejected program's log. Only the used
  prefix changes. Every nonzero return preserves all bytes on return, including scratch.

| Negative result | Meaning |
| --- | --- |
| `BAD_SPAN` (-1) | Null nonempty span, outside memory, address overflow or alias |
| `BAD_UNIT` (-2) | Bad version, size, row, reference, block, format or body request |
| `NEED_WORK` (-3) | Provide at least `work_bytes(rows)` bytes and retry |
| `DIRTY` (-4) | Scratch has a nonzero word in its required prefix |
| `LIMIT` (-5) | Register limit, opaque interface or result larger than signed i32 |

## Checked input v1

The input contains `rows` fixed records of `ROW` (8) little-endian u32 words followed by
text bytes. Its exact byte length must fit positive i32. Row zero contains `VERSION` (1),
`rows`, byte length, option bits, then four zeros. Option bits are `FLAT_COLOR` (1),
`TWO_SIDE` (2) and `FEEDBACK` (4, an active capture including one with no extra registers).
References are one-based row numbers, zero for an absent optional field. Each following
row starts with the tag in the left column. Fields after the tag are in word order.
Zero every unused word. A text field always names a `TEXT` row. There are no terminators.

| Tag | Following fields |
| --- | --- |
| `TEXT` | Byte offset from input start, positive byte length, wholly after the rows |
| `UNIT` | Stage, language version, one row per checked Shader in attachment order |
| `LAYOUT` | Unit, key text, `INPUT` or `OUTPUT`, numeric value or 0, numeric flag 0 or 1 |
| `TYPE` | Kind, canonical GLSL name text, shape A, shape B as below |
| `FIELD` | 0, member name text, member type |
| `STRUCT` | Unit, record type, once per declared struct in order |
| `GLOBAL` | Unit, name text, type, storage, qualifiers, block name text?, instance text? |
| `MEMBER` | Instance global, name text, type, member qualifiers |
| `FUNCTION` | Unit, signature key text, definitions only |
| `CALL` | Function or unit, callee signature key text |
| `USE` | Function or unit, symbol name text, subroutine type name text? |
| `IMPLEMENTS` | Function, subroutine type name text |
| `STREAM` | Function, nonzero emitted stream number as signed i32 |
| `INITIAL` | Stage, one common writer initializer line text including indentation |
| `PROLOGUE` | Vertex or compute stage, one common input setup line text |
| `CAPTURE` | 0, resolved output path text without stage prefix, captured type |
| `ATTRIBUTE` | Slot, field name text, format text, scalar, component count, byte offset |
| `BODY` | Stage, declarations text?, uniform struct text?, globals text?, functions text |

Use the exported stage numbers `VERTEX CONTROL EVALUATION GEOMETRY FRAGMENT COMPUTE`
(1 through 6). Version is 110, 120, 130, 140, 150, 330, or 400 through 460 by tens.
Preserve declaration order within each stage and the order of the checker's sets.
Each `LAYOUT` comes from a Shader's input or output Layout in iteration order, with
lowercase key and `Some(value)` distinguished from a bare qualifier even for zero.
A missing stage has no unit. A missing layout has no corresponding row.

### Types and symbols

Use the checker's [types](../types.rs), [symbols and functions](../shader.rs).
Keep a type's canonical name as `glslName` spells it, including array dimensions and
the empty brackets for a length of zero. Names compare byte for byte across units.
Text spans may be shared or different handles for the same UTF-8 bytes.

* `FLOAT INT UINT BOOL DOUBLE` are kinds 1 through 5. A is lane count (1 to 4),
  B is zero except for matrices, where A is rows and B is columns (both 2 to 4).
* `RECORD` (6) has A the first of B consecutive `FIELD` rows. The type of each field
  precedes its row. All its fields precede the record. `ARRAY` (7) has A the earlier
  element type and B the declared length including the checker's outer vertex dimension.
  `OPAQUE` (8) has zero shape words and carries a non-interface type by name.
* Storage values 1 through 9 are `INPUT OUTPUT VARYING UNIFORM ATTRIB BUFFER SHARED
  VARIABLE CONSTANT`. Qualifiers use the low two bits for absent, `SMOOTH` (1), `FLAT` (2)
  or `LINEAR` (3, noperspective). OR in `CENTROID SAMPLE PATCH` (4, 8, 16).
* A named block instance has both block and instance names. Supply its `MEMBER` rows
  before the next global, in field order using the very same type IDs as its fields.
  For an anonymous block each global carries just the block name and its own qualifiers.
  Supply every global, including unused outputs. Rust matches `Block.member` or the
  ordinary variable name and applies the array step only at a per-vertex boundary.
* A definition key such as `main()` includes the parameter types. Prototypes contribute
  no definition. Function calls and uses name their containing definition. Initializer
  calls and uses name the unit. Include built-in uses, implementations and stream numbers
  even for dead functions. Rust visits initializers then main, resolves cross-unit calls
  and follows subroutine uses. It selects active inputs and catches undefined calls,
  recursive calls and inconsistent declarations.

### Writer inputs

Use [the common WGSL writer](../wgsl.rs) for expression and statement lowering.
`INITIAL` carries its `StageText.initial` lines without trailing newlines. `PROLOGUE`
carries ordinary attribute assignments or compute setup in that same form. Rust adds
the draw IDs, dispatch built-ins, pass loads and main calls. `ATTRIBUTE` is the draw's
array description, in draw order, slot 0 to 31, scalar `FLOAT INT UINT`, 1 to 4 components.
Supply the original format name. Rust decodes float, uint, sint, unorm and snorm at
8, 16 and 32 bits, `unorm8x4-bgra`, `unorm10-10-10-2` and `rg11b10ufloat`.
`CAPTURE` comes from [feedback](../feedback.rs), one actual value in capture order,
including built-ins but omitting gaps. Rust chooses which already have registers.

Omit `BODY` to request the link and pass fragments alone. For a complete `emitStage.code`
supply one `BODY` per desired pass, with common writer sections in source order. Each
section is already joined internally with two newlines and has no separator at its ends.

1. Declarations contain memory bindings, structs and common declarations.
2. Uniform struct is the complete `struct ...Block { ... };` without the binding.
3. Globals contain the common private and workgroup declarations, including the vertex
   and evaluation position default where needed. Rust here adds geometry's missing
   position, primitive ID and captured point size.
4. Functions include loaders, helpers and checked user functions through main.
   The [statement writer](../wgsl_statements.rs) already lowers emits, cuts and barriers.

The prefix is v, c, e, y, f, c in stage order. Rust inserts the pass declarations before
the uniform struct, adds its group 0 binding (17 vertex/evaluation, 19 control/geometry,
20 compute) and appends the entry. A vertex compute pass exists for tessellation,
geometry or capture. Evaluation runs as compute when followed by geometry, as vertex
otherwise. The fragment and ordinary draw vertex entries stay with their existing writer.

## Reply

The first `HEADER` (58) words have the exported offsets below. Unused words are zero.
Every text result is two words, a byte offset from reply start and byte length, both zero
if absent. Text follows the link records without padding. `TOTAL` includes the header.

| Words | Meaning |
| --- | --- |
| 0 through 3 | `TOTAL OK LOG`. OK is 0 for an error, with only TOTAL and LOG populated |
| 4 and 5 | `MASK` with bit stage minus one, `LINKS` record count |
| 6 through 11 | `DOMAIN PARTITION PRIMITIVE CLOCKWISE POINT_MODE VERTICES` |
| 12 through 15 | `GS_IN GS_OUT MAX_VERTICES INVOCATIONS` |
| 16 through 18 | `LOCAL_X LOCAL_Y LOCAL_Z`, zero without compute |
| 19 through 24 | `VS_REG POINT_REG PATCH_REG GS_REG FIELD_COUNT GS_WRITES` |
| 25 through 40 | `VS_DECL VS_ENTRY TC_DECL TC_ENTRY TE_DECL TE_ENTRY GS_DECL GS_ENTRY` |
| 41 through 46 | `DRAW INTERFACE CS_ENTRY`, draw vertex stage, VertexOut and compute entry |
| 47 through 56 | `VS_CODE TC_CODE TE_CODE GS_CODE CS_CODE`, optional complete stage text |
| 57 | Reserved |

Domain 0, 1, 2 means isolines, triangles, quads. Partition 0, 2, 3 means equal, odd,
even. Primitive 0, 1, 2, 3 means point, line, D3D clockwise, D3D counter-clockwise.
GL ccw maps to D3D clockwise. `VERTICES` is zero without control, otherwise 1 to 32.
`GS_IN` encodes points, lines, triangles, lines adjacency, triangles adjacency by 1, 2,
3, 4, 6 vertices. `GS_OUT` encodes points, line strip, triangle strip by 1, 2, 3.
Invocations default to one, maximum 32. Compute axes default to one in a declaration.
The checker owns per-axis limits, the linker the aggregate 256 invocations.

The four register counts follow `tessRegisters` and `geometryInputRegisters` even for
unused passes. A point starts with position and point size, a patch with outer and inner
levels. A register holds one scalar, vector or matrix column. Arrays and structs expand
in order. `GS_WRITES` includes position, fragment fields, routes and extra capture leaves.

At `HEADER` start `LINKS` records of `LINK` (12) words. Order is control, evaluation,
geometry, fragment, patch, then declaration order within each group.

| Words | Meaning |
| --- | --- |
| 0 and 1 | `LINK_KIND` destination stage or `PATCH_INPUT` (7), `LINK_TYPE` input type ID |
| 2 and 3 | `FIRST REGISTERS` starting register or fragment location and leaf count |
| 4 | `QUALIFIERS` resolved interpolation, centroid and sample for fragment, else zero |
| 5 through 10 | `NAME FROM_PATH PATH` spans, `[]` the vertex placeholder, no prefix |
| 11 | `PRODUCER` source global or member row |

The two row IDs borrow the immutable input. Keep it alive while resolving them.
`INTERFACE` and `DRAW` are separate from stage code, as in the renderer.

## Gate

[stages.itest.js](stages.itest.js) needs the registered source digest, both generated builds,
the workspace preload and Cellar memory64 with a reachable 4 GiB reservation. The gate
places only the pages around its shared spans and the boundary. Run it alone. It uses
[wire.fixture.js](wire.fixture.js) to serialize real checked units before the reference link.
It compares complete replies including logs, handles, padding, offsets, register counts,
pass WGSL, interface and draw text. Whole-code cases use independent body fragments.
It compares the entire guarded grant before and after refusals, exact retries and surplus
capacity, including unaligned spans and each span crossing 4 GiB.

## НЕ НАПИСАНО

* The upstream Rust producer for this wire layout and the split common writer sections.
  The existing shader-language module remains unchanged. This directory has no live adapter,
  activation switch or run reporter.
* This pass does not replace general attribute assignment, uniform and resource linkage,
  transform feedback selection and packing, subroutine indices or the shader body compiler.
  Their own errors belong to those owners. Capture paths and common writer text are trusted
  checked data. This ABI checks their bounds, not their source-language meaning.
* Fixed-function partners, extra user clip fields, draw-time primitive compatibility,
  GPU dispatch and shader validation on a device are outside this pass.
* The wire limits a program to 65536 rows, a signature or capture list to 65536 registers,
  and input and output to positive i32 byte counts. Larger programs need a wider contract.
  There is no JavaScript fallback.
