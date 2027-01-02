# D3DX9 compiled effects

Dormant engine component `effect9`. The central build needs `lib.rs`, target `effect.bytes.js`,
name `EFFECT9` and `own: ['-C', 'jump-tables=no']`. The two exports of the generated file are
`EFFECT9_32` and `EFFECT9_64`. Only setup imports the generated file and `rustModule`.
No registry, runtime, device, bridge or generated file is changed here.

## Places

`createEffects(run)` returns direct Wasm exports. `placeEffects(run, api, width, room)` places
and initializes one arena named `effect`. Its cold result holds the word index and byte count.
All arguments and results are i32. Interpret HRESULTs by their bits. A span in the signatures
below stands for three arguments `lo, hi, bytes` with an unsigned split **byte address**. Memory32
requires a zero high address word. Use zero for unused arguments. Addresses may be unaligned.
Object pointers also use low and high words and are opaque. The process pointer size, 4 or 8,
is independent of the memory width. A 4-byte guest needs an arena below 4 GiB so names,
strings and token pointers fit. Its input and output grants can still lie above 4 GiB.

* `bytes(room)` includes a 64-byte header, word-rounded room and 65536 bytes of FXLC workspace.
  Zero means too large. `init(w, bytes, width)` takes the **word index** of dedicated storage.
  `extend(w, bytes)` admits more of the same reservation at its existing address. The caller
  must already own the new extent. This does not grow memory or move the arena.
* One writer owns all participating effects and pools from initialization through `close(w)`.
  Keep the arena private, including its returned read-only strings and shader tokens. The seal
  detects accidental changes. It assumes trusted engine-owned metadata. The caller must keep
  all grants resident and stable throughout a call and separate from any other owner's storage.
  Rust checks the linear bounds and overlap with this arena and between simultaneous spans.
* Rows have a 100-byte head and variable payload. Text records have an 8-byte head.
  Handles are nonzero arena-relative byte offsets, scoped to this arena lifetime. Use handles
  exactly as returned. A retired handle is never reused while the arena lives. Parameter
  children share their root's value bytes and version. Compatible SHARED roots in the same
  pool also share both, with one clock per arena. The first writer's effect may retire first.
  A matching declaration after the last sharing effect goes away starts with fresh defaults.
* One arena represents one service and handle table. A live parameter, member, element or
  annotation handle works through any live effect in that arena, including an unrelated
  effect or one created with LARGEADDRESSAWARE. The declaring effect supplies its tree and
  records its changes. The parameter's store supplies the bytes and dirty date. Retiring
  the declaring effect invalidates its handles even when another effect still uses the store.
  An interior offset, technique, pass or block cannot act as a parameter handle.
* `close(w)` refuses live effects or pools. On success give the entire reservation back with
  `run.give(w * 4)` after all issued records and borrowed pointers have been consumed.

Status zero means success. 2 requests input bytes, 3 requests output bytes and 4 requests
arena room. Supply the grant and repeat. -1 means unsupported, -2 invalid span, alias or
argument, -3 invalid or retired state. Guest errors include D3DERR_INVALIDCALL, E_FAIL and
D3DXERR_INVALIDDATA. Handle and size producers give numbers above 4 on success and a lookup
miss gives zero. Counts, pointer parts and predicates have their own result domains.

## Lifetime and reflection

* `pool(w)` creates a pool. `open(w, pool, flags, deviceLo, deviceHi, source, asked, measure)`
  takes pool zero or a live pool, creation flags, the device identity, a span and the full
  input size. With measure 1 it returns the additional room needed. With 0 it returns the
  effect handle. Both traverse the FX 2.0 body, types, defaults, annotations, states, object
  lists, resource targets and programs before publication. The source can then be reused.
  The arena retains the FX body. Array and struct member offsets use the process width.
* `clone_effect(w, e, deviceLo, deviceHi)` reconstructs the model, joins the pool, copies
  ordinary top-level values and skip settings and selects the corresponding technique.
  Materialize shaders on the new device too. Flag 0x800 prevents cloning and hides pass code.
* `shader(w, e, id, op, lo, hi, bytes)` with op 0 enumerates the next shader-bearing row
  after id, starting at zero. Op 1 writes four words to the output span, the creation slot
  (91 VS or 106 PS), token address low and high, and byte length. Op 2 adopts the device
  identity in lo and hi, zero for failed creation. Finish this before validation and drawing.
* `lookup(w, e, parent, role, mode, index, name)` uses zero for the root. Roles 2 through 6
  are parameter/member, element, annotation, technique and pass. Mode 0 selects by index.
  Mode 1 reads Latin-1 text with optional NUL. Parameter paths include `a[2].x` and `a@note`.
  Mode 2 finds a parameter by case-insensitive semantic, with a null span for no semantic.
  Mode 3 resolves a literal parameter name in the receiving effect unless its flag 0x20000
  is set. Use parent zero for this operation. The flag leaves explicit name lookup intact.
  Numeric handles and name spans are separate inputs. Never retry a rejected row as text.
* `describe(w, e, id, role, out)` writes D3DXEFFECT_DESC for role 1 and id e, PARAMETER_DESC
  for role 2 including children and annotations, TECHNIQUE_DESC for role 5 and PASS_DESC for
  role 6. Name, semantic and function pointers are guest-sized arena addresses. Field writes
  preserve padding. Required spans are width + 12, twice width + 36, width + 8 and four
  times width, respectively.
* `control(w, e, op, a, c)` has the following operations. The first three also accept a pool.

| Op | Result or effect |
| --- | --- |
| 0, 1, 2 | References, AddRef, Release. Effects retain their pool |
| 3, 4 | Pool handle, current technique |
| 5, 6 | Set or validate technique a |
| 7 | Next valid technique after a, zero starts the search, zero result means S_FALSE |
| 8 | Is parameter a used in technique c |
| 9 | Set manager pointer a,c. Zero restores the device |
| 10, 11 | Manager low, high |
| 12, 13 | Active pass or zero, started flag |
| 14 | Skip top-level constant a if c is 1, enable if 0 |
| 15 | OnResetDevice |
| 16 | Texture parameter a on loss, c is the returned pool. Clear a default-pool texture |
| 17, 18 | Device low, high |
| 19 | Count of assignments omitted for FXLC or a resource usage past 1: an element picked by an expression (2), which the JavaScript reads, is one |

## Values

`values(w, e, id, write, format, start, count, data)` reads for write 0 and sets for 1.
Scalar inputs too are passed in memory. All numbers are raw little-endian words. Only format
15 takes a start. A transfer checks sizes, indirect pointers, output overlap, string space
and recording capacity before writing. An array setter with zero elements can still date the
store. Bool-to-bool preserves the word. GetValue normalizes BOOL, and SetBoolArray reads ints.
For zero bytes, a null address still fails numeric array getters, SetRawValue and SetString
with D3DERR_INVALIDCALL before any recording or date change. A nonzero address with an empty
grant is valid for zero components, a zero-byte raw write or an empty string. Vector and
matrix array getters with zero count succeed even without a handle. Zero-count array
setters still validate the parameter and can record its current value without input bytes.

| Format | Data and count |
| --- | --- |
| 0 | SetValue or GetValue. Count is the caller's Bytes, grant covers the actual store |
| 1..3 | BOOL, INT, FLOAT scalar. INT includes packed ARGB conversion |
| 4..6 | BOOL, INT, FLOAT arrays, count in components clipped to the store |
| 7, 8 | Vector, vector array, four float words per vector |
| 9, 10 | Matrix, transposed matrix, sixteen float words |
| 11, 12 | Matrix array, transposed array, count in matrices |
| 13, 14 | Same through a guest pointer array |
| 15 | SetRawValue, start and count in bytes, whole words only |
| 16 | SetString takes count text bytes, GetString returns one pointer |
| 17 | Texture pointer |
| 18, 19 | GetPixelShader, GetVertexShader |
| 20 | SetArrayRange hint |

For indirect matrices grant the pointer array followed by a region containing all the
addressed matrices. Getter destinations must be disjoint. For SetValue with embedded strings
grant the fixed data followed by the pointed-to NUL-ended bytes. Null strings become empty.
SetString and embedded strings retain at most 4096 characters. Immutable text in the arena
keeps recorded values alive through replacement. Shader and texture contents are never read.
The object getter returns the pointer from the addressed store for the caller's AddRef.

`block(w, e, op, id)` begins recording with op 0. Op 1 ends and returns the block handle or
zero outside recording. Op 2 applies id in recorded order, including into another recording.
Op 3 deletes it. Applying an empty or deleted block fails. Recording snapshots the complete
addressed parameter on each successful touch.

## Applied records

`draw(w, e, op, arg, blockLo, blockHi, out, measure)` measures with 1 and publishes with 0.
The read-only walk computes the exact length including inline payloads. A shortage changes
neither output nor dates, saved blocks, lights or pass state. Process successful records in
order before their referenced identities can expire. Keep their byte spans alive through
consumption. No record borrows a mutable value or scratch address.

| Op | Operation |
| --- | --- |
| 0 | Begin with flags arg. New state block identity in blockLo, blockHi |
| 1 | BeginPass at zero-based index arg |
| 2 | CommitChanges |
| 3 | EndPass |
| 4 | End |
| 5 | OnLostDevice release of saved blocks, after control 16 for queried textures |

Begin with saving uses the device directly to record all passes once per technique and flags
mask 6. Slot 61 carries the proposed identity, zero for failed EndStateBlock. Subsequent
captures and applies use that identity. BeginPass clears accumulated lights and material.
CommitChanges dates writes through shared stores and checks dependencies of expressions,
shader constants and samplers. Lights follow ordinary setters by increasing index, then material.

The header is `[0x39460001, totalBytes, beginPassCountOrZero, op]`. Each packet is
`[slot, targetLo, targetHi, a, b, c, payloadWords]` followed by payloadWords words.
Slots use the actual device, state manager or state block vtable numbering. Unused words
are zero. Scalars follow the method's argument order. NPatchMode carries FLOAT bits.
Textures carry unit and pointer halves. Shaders and EndStateBlock carry pointer halves.
Transforms and lights carry the index and inline structure, materials just the structure.
Constant setters carry first register and count with the register data inline.

`expression(w, e, source, asked, units, out)` evaluates a standalone preshader into units
float words from output bank 4. State resources and PRES comments use the same interpreter.
It reads CTAB, CLIT and FXLC, supports relative reads, scalar broadcast, dot and swizzled
dot operations, and rounds at each destination bank. Shader outputs are coalesced by adjacent
written registers in float, int and bool order. The direct CTAB path includes structure
members and matrix register packing.

## Gate

`effect.itest.js` needs the central entry, generated bytes, Cork workspace preload, real
Cellar and a memory64-capable Node. Run serially. The wide run reserves 4 GiB and reaches a
small window across the boundary. It uses both guest widths, split addresses, a high arena
and a file crossing 4 GiB. The reference uses the existing compiled-effect reader, D3DX9
handlers, guest GetTechnique, Resolve and SetFloat, and the preshader interpreter.
The fixture covers the 179 file operation numbers, a live shader and sampler, arrays,
structs, strings, annotations, recorded changes and pooled writes. Seeded runs compare
HRESULTs, descriptor fields, bytes and ordered device and manager packets. The gate checks
foreign handles, the JS AddRef target, retirement, independent block recordings and empty
transfers with and without recording against the same JS service. Refusals repeat
against snapshots of the whole reservation and I/O grants. No build or test was run locally.

## НЕ НАПИСАНО

* Activation, COM publication, object AddRef/Release callbacks, device creation and playback,
  guest translation, the graphics ring, GPU work and reporting remain with their owners.
  Records assume successful setters. Reentrancy, failures during playback and rollback across
  device calls are outside this publication API. The caller supplies texture-pool results,
  shader identities and state block identities. The arena only tracks pool and effect refs.
* Input is compiled FX 2.0. HLSL parsing, preprocessing, compilation, BTFX JSON, includes,
  assembly, compiler functions, disassembly and file/resource entry points are absent.
  No JavaScript fallback. Omitted assignments are counted, without textual diagnostics.
* Malformed declarations, unterminated names, nested sampler literals, non-word shader data
  and damaged shader comments may be refused more strictly than JS. Only direct sampler
  parameters and their elements are resource targets. Shader creation enumerates live rows
  in declaration order, without duplicate creations for private state object users.
* Arena and command bounds are 128 MiB each, file 64 MiB, type depth 24, array length 65536,
  CTAB depth 16 and 4096 entries per table, 1024 components per program bank. Out-of-bank
  reads give zero. Transcendentals use local approximations. Exceptional inputs, NaN payloads
  and very large literal angles have no exact equivalence guarantee.
* Reclamation is at arena close. Replaced text, deleted blocks and retired effects consume
  room until then. Integrity checks scan used words and row lookups are linear. No timing
  or allocation measurements were made.
