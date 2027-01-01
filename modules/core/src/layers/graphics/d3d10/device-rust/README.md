# Direct3D 10 and 11 engine device

Disabled. No runtime import, flag, COM dispatch or GPU calls. The engine is the sole
writer of this place. The graphics thread can consume sealed records and immutable
objects, never a device or resource table. The references are [device](../device.js),
[pipeline](../pipeline.js), [states](../states.js), [state blocks](../stateblock.js),
[queries](../queries.js), [validity](../validity.js), [bindings](../binding.js),
[commands](../commands.js), [draw records](../draw-records.js) and
[contexts](../../d3d11/context.js).

## Setup and lifetime

`createDevice10(run, resources, options)` in [device.js](device.js) takes a live
[resource owner](../resources-rust/README.md) on the same run. The result gives
`word`, `bytes`, `api` (raw Wasm exports) and `release()`. Keep the owner and pool
alive through release. Use one device per owner. The resource module does not expose
its raw exports through the public wrapper. Setup instantiates the same stateless
resource bytes over the same memory, links its raw `env.reference(i32,i32,i32)->i32`,
and supplies the original `resources.word`. No JS function sits on this edge.

Rust reads the versioned resource ABI 0x52310002 in place. Its header, object and
lease rows occupy 40, 38 and 7 words. The checksums include the byte address. Coordinate
any change of that layout with this reader. Only the resource module changes those
words. Setup asks it for immutable adapter capabilities in a temporary `dxcaps` place
and gives that place back. There are `formats()` rows of support, four-sample quality,
family and unit size. `tier` defaults to 2 (unspecified), 0 disables tier one, 1
enables it. `rg11` defaults to 1. Set both to match the backend. `flags` defaults to 0.

The `dxdev` place has `room_bytes(slots, places, journal)` bytes. Default limits are
256 local objects, 5 pipeline places including immediate and 65536 journal bytes per
additional place. Choose 1..65536 objects, 1..1024 places and a whole number of words
per journal. The result must fit a positive signed i32. Deferred contexts, state blocks
and saved context states each take a place. A first context swap also needs room for
the implicit state. Only [lib.rs](lib.rs) defines the internal device layout.

- All exports take i32 words. Except for pure sizing and validation calls, give
  `word` first, the 32-bit word index of the device. A span expands to `lo, hi, bytes`,
  a split unsigned byte address and u32 length, high zero on memory32. Zero address is
  valid only with zero length. Words may be unaligned and are little endian. Supply
  float and signed arguments as their original u32 bits.
- Lend exclusive, stable, resident spans for a call. Rust checks bounds and disjointness
  of the declared ranges, device, resource table, pool and live external prefixes.
  Cellar placement, page residency and keeping all other owners away from those prefixes
  are caller obligations. Integrity checks detect accidental damage. They are not an
  authentication mechanism. Use `open` only on a fresh dedicated place.
- A successful create, finish, immediate record or execution publishes `last_id(word)`.
  Read it before the next creation. Treat IDs as unsigned, including in JS tests.
  Local IDs set bit 31 and increase without reuse. Resources and views retain their
  original positive owner IDs. Zero is null. A getter takes one public reference per
  returned nonzero ID. `object_ref(word,id,op)` does AddRef (1) or Release (2), returning
  the new count. Batches retire only by `ack`. Releasing a list retires its contents.
- D3D11 bindings take internal holds. D3D10 keeps the rasterizer, other slots are weak
  and a dead object reads back as zero. A view keeps its backing through its owner.
  Multi-slot replacement holds all incoming objects before dropping old ones.
  Deferred arguments, inherited initial bindings and captured block entries take public
  references. Playback pins are internal and do not change public counts.
- Drain batches, release children, then call `release()`. It refuses live public
  children, outstanding batches or damaged state and gives the place back once.
  All saved words and exports expire when the place is returned.

## State and validation

`validate_ten(driver,software,flags,sdk,level)` uses level 0 for 10.0, otherwise
10.1 creation rules. `validate_eleven(w,adapter,driver,software,flags,want,count,
levels,out)` takes presence bits, an array of feature levels and a four-byte answer.
It writes the chosen level, including on S_FALSE, or zero on a guest error.
`swap_chain(effect,buffers,samples,hasWindow)` checks the descriptor rules.
`back_buffer(effect,buffers,index,usage,what)` returns the highest accessible index,
effective usage or bind flags for selectors 0, 1 and 2.

`check_feature(w,feature,format,asked,out)` is the guest CheckFeatureSupport entry.
Give the exact guest structure size in `asked` and the format word separately for
features 2 and 3. It rejects every unknown feature even for an empty structure.
`capability(w,feature,format,samples,asked,out)` also handles features 0..15.
Selectors 16, 17 and 18 are reserved for CheckFormatSupport, quality levels and
counter info with `asked = 0`. These selectors reject nonzero feature structure sizes.
E_FAIL can write a zero support or quality word, as in the reference.
The two extended format requests preserve the supplied format in word zero.

`property(w,ctx,op,x,y)` returns a scalar or status. Supply zero for unused values.

| op | Meaning |
| --- | --- |
| 0..5 | Level, creation flags, context type, context flags, removed reason, annotation status |
| 6, 7 | Get and set exception mode |
| 8..10 | Text width, height, set both |
| 11, 12 | Get protection, set and return previous |
| 13, 14 | Get and set maximum frame latency |
| 15, 16 | CheckCounter and CreateCounter (x is descriptor presence) |
| 17 | BeginEvent or EndEvent |
| 18..22 | Active saved state, journal bytes used, submitted and recorded serials, state count |

`create_state(w,kind,input)` consumes native descriptors. Kinds 1..5 are blend,
blend1, depth stencil, rasterizer and sampler, respectively 68, 264, 52, 40 and
52 bytes. Disabled fields normalise before interning. Equivalent blend faces share
one ID. `describe(w,id,face,out)` returns the native descriptor, face 0 for blend and
1 for blend1, a query's two words, a shader version token, a layout count and its
elements, deferred flags or the saved face and level. Face 0xffffffff returns six
words for any local object, kind, public references, pins, external bytes, query data
size and measurement. Kinds 6..11 are shaders in stage order, 12 layout, 13 query,
14 linkage, 15 deferred, 16 block, 17 saved, 18 list and 19 batch.

`create_shader(w,stage,so,input,out)` validates the DXBC envelope, SHDR/SHEX kind,
model and buffer declarations. Supply the entire blob and a disjoint immutable
destination of the same length, held until the shader dies. `so=1` permits VS or
DS pass-through on GS creation. The declaration itself needs the separate
[passes](../passes-rust/README.md) declaration call. `create_layout(w,count,inputs,
input)` takes up to 16 seven-word IA rows followed by up to 512 four-word signature
rows from the passes ABI. Use interned uppercase semantic IDs and classify generated
vertex and instance IDs as system values 6 and 8. `create_linkage(w)` makes a class
linkage identity.

## Context and stage coverage

Use context 0 for the device, 0xffffffff for the D3D11 immediate interface, or the
ID from `create_context(w,flags)` for a deferred one. Zero and all ones share the same
pipeline. During emulation of 10 the immediate interface ignores forwarded calls
and returns default state except PS samplers, whose output it leaves alone.
`create_saved(w,face,want,levels,count)` accepts faces 10, 101, 11 and 111.
Device creation rejects an unknown level anywhere in the requested list. As in
CreateDeviceContextState, a saved state uses the first number in the inclusive
range 0xa000 through the device level, including intermediate numeric values.
`swap_saved(w,next,want)` exchanges the entire pipeline and publishes the previous
ID if requested. Pass null to leave the pipeline alone.

`set_slots(w,ctx,k,start,count,extra,input,out)` reads interleaved rows.
`read_slots(w,ctx,k,start,count,extra,out)` returns the same rows except where noted.
Use start zero and count one for scalar state. Give explicit defaults for omitted
arrays. Unused extra is zero. Slots past a setter limit return 5. Clip getter requests
to their slots before entry. Supply an empty output for deferred setters and immediate
setters other than 33 and 35..37. Those four immediate setters publish a batch.

| Stage | Stage number | Shader | Samplers | SRVs | Constant buffers |
| --- | ---: | ---: | ---: | ---: | ---: |
| VS | 0 | 0 | 1 | 2 | 3 |
| GS | 1 | 4 | 5 | 6 | 7 |
| PS | 2 | 8 | 9 | 10 | 11 |
| HS | 3 | 12 | 13 | 14 | 15 |
| DS | 4 | 16 | 17 | 18 | 19 |
| CS | 5 | 20 | 21 | 22 | 23 |

Each stage has one shader, 16 samplers, 128 SRVs and 14 CBs. Rows are a single
ID except CBs, which take `id first count` in constants. Whole windows are 0 and
4096. Both values are multiples of 16, count at most 4096. All six stages apply
output conflicts both when reading a target and when binding it. Mips and array
slices must overlap. Volumes compare mips only. DSV read-only depth and stencil
flags are independent. SO and UAV aliases remain bound as in pipeline.js and
draw/dispatch packets flag simultaneous accesses for the consumer.

| k | Coverage and rows |
| --- | --- |
| 24 | 32 vertex slots, buffer ID, stride, byte offset |
| 25, 26, 27 | Index buffer ID, format, byte offset. Layout ID. Topology |
| 28 | Rasterizer state ID |
| 29, 30 | Up to 16 viewports (six words) or scissors (four). Getter prefixes actual count |
| 31 | Blend ID, four factors, sample mask. Defaults are four float ones and all mask bits |
| 32 | Depth stencil ID and stencil reference |
| 33 | Replace four SO slots with ID and offset pairs. Get returns all ones for a bound offset |
| 34 | Predicate ID and boolean. Predication does not suppress draws |
| 35 | DSV ID, count RTV IDs, extra pixel UAV pairs beginning at start |
| 36, 37 | Replace pixel UAVs or update a run of compute UAVs |

For 29 and 30, the getter copies at most the requested number of rows.
For 35, count or extra all ones on set keeps that group and omits its input.
Use extra all ones for OMSetRenderTargets. Up to eight RTVs. UAV pairs contain view
ID and initial count, all ones to preserve it. Getters return only the IDs. The
reference allows eight writable and 64 readable UAV slots per group. Pixel UAVs
cannot start below a simultaneously supplied RTV count.

`mask_bytes()` gives 76. `mask(w,op,type,first,count,span)` disables, enables or
reads a single raw bit (0, 1, 2). Type zero changes the entire mask. Other types
are D3D10_DST 1..24. `combine(w,op,a,b,out)` computes difference, intersection or
union (0..2) on three disjoint masks. `create_block(w,mask)` copies the mask.
`block(w,id,op)` captures, applies or releases captured objects (0..2). Only VS,
GS and PS and the first 16 IA buffers are in the D3D10 mask. CBs restore whole
windows and bound SO targets restore append offsets, as the JS getters do.

## Commands and replies

`command(w,ctx,op,input,out,timeLo,timeHi)` takes the following payloads. The clock
is unsigned nanoseconds. Normalise non-instanced draws to one instance, base and
start instance zero. Boxes contain left, top, front, right, bottom, back. Include
six reserved words even when hasBox is zero.

| op | Payload |
| --- | --- |
| 1, 2 | Draw, indexed draw. Count, instances, first, base vertex, first instance |
| 3 | DrawAuto, empty |
| 4 | Dispatch X Y Z |
| 5..7 | Indirect draw, indexed draw or dispatch. Argument buffer ID, byte offset, GPU flag |
| 8 | Clear RTV. View ID and four float bits |
| 9 | Clear DSV. View ID, flags, depth bits, stencil (low byte) |
| 10, 11 | Clear UAV Uint or Float. View ID and four words |
| 12, 13 | Begin with query ID. End with query ID and whether a hardware reply will follow |
| 14 | CopyResource destination and source IDs |
| 15 | CopyRegion destination, index, X Y Z, source, index, hasBox, box |
| 16 | Update destination, index, row pitch, depth pitch, hasBox, byte count, box, inline bytes |
| 17 | WriteMapped buffer, byte count and inline bytes |
| 18 | GenerateMips SRV |
| 19 | Resolve destination, index, source, index, format |
| 20 | CopyStructureCount destination, offset, UAV |
| 21 | Resource ID and minimum LOD bits |
| 22, 23 | Flush or clear state, empty |

ClearState has no immediate packet. Deferred Flush does nothing. Deferred calls
copy input into the context journal and take an empty output. Other immediate
commands take a batch reservation. `required(w,ctx,op,count,extra)` gives the size
including a 16-byte header. Use op 100+k and the two counts for a setter, count
equal to inline bytes for 16 and 17, zero counts for other commands. Query op 0
for Finish, 24 with count equal to list ID for immediate Execute. The size of an
individual deferred packet is the corresponding reservation minus 16. The sizing
call assumes valid input and also sizes packets omitted on immediate calls.

`finish(w,ctx,restore,out)` produces a reusable list. True keeps the deferred
pipeline and starts the next journal with its snapshot and references. False
clears it. `execute(w,ctx,list,restore,out,timeLo,timeHi)` makes another immutable
copy with current generations and host indirect arguments. True leaves the
destination pipeline intact. False clears it. Draws already carry their entire
pipeline including inherited bindings. Deferred Execute flattens into the journal.
Keep each list prefix until last Release and each batch prefix until playback ends.

`create_query(w,kind,misc,predicate,want)` supports 0..7, plus 8..15 on 11.
Validation only returns S_FALSE. `get_data(w,id,asked,flags,out)` uses separate
guest data size and available capacity. Asked zero polls. An unissued query
answers DXGI_ERROR_INVALID_CALL. A pending submission returns S_FALSE with flag
1 or requests a flush otherwise. Process that request outside the entry and
retry. `query_reply(w,id,measurement,input)` takes a pending measurement's two
sample words or eight before and eight after SO counter words, written and needed
per stream. Zero address and length report failed measurement. Without hardware,
occlusion uses the first viewport clipped to the first target, pipeline statistics
follow topology and instances, and stream counts are zero. Timestamp disjoint
reports one GHz and TRUE.

### Stream version 0x44310001

All offsets below count words. The four-word header has version, ID, total **bytes**
and packet count (zero on lists). A packet has a 16-word header, payload padded
to words, optional pipeline and seven-word use rows to its end.

| Word | Meaning |
| --- | --- |
| 0..4 | Packet bytes, opcode, payload bytes, first use row relative to packet, explicit row count |
| 5..7 | Start, count, extra for setters |
| 8 | Simultaneous backing aliases. Bit 0 read/write, bit 1 write/write |
| 9..14 | Number of host indirect words then up to five words |
| 15 | Query measurement or indirect buffer misc flags |

Opcodes 1..7 and 99 (inherited initial state) include `pipeline_words()` words.
Setters use 100+k. The image begins with six 159-word stages in table order, then
32 VBs, IB, layout, RS, blend, depth state, four SO, predicate, eight RTV, DSV,
64 pixel and 64 compute UAV IDs. Next are 84 CB window pairs, 32 stride/offset
pairs, index format and offset, topology, four factors, mask, stencil reference,
four SO offsets, predicate boolean, viewport count and 16 rows, scissor count
and 16 rows. A use row contains ID, backing ID, backing revision, backing bytes,
object revision, location and access bits (1 read, 2 write). Location is the
image slot or bit 31 plus the payload word. Non-resource backings are zero.
Only UAV views carry a separate nonzero view revision.

`pass_request(w,batch,index,out)` fills the fixed 240-word passes request for
a draw, dispatch, DrawAuto or SO bind, using a zero-based packet index. Supply
shader metadata, tables and any indirect source before recording the pass.
Use words 1..3 of each captured use row for the IB, indirect, SO and VB triples.
These are backing ID, revision and ByteWidth as of batch creation. The first
word of a use row identifies the bound object. Strides and offsets are copied
from the image even for empty slots. VS, GS, HS, DS, CS and layout retain their
full creator IDs in request words 8..13. PS stays in the image. Host indirect
arguments start at packet word 10. Pass exactly the word count in word 9.
The consumer can retire its own pass records independently. Only after the last
reader finishes, call `ack(w,batch,packetCount)` once, including for empty batches.
Out-of-order completion advances the submitted serial only across a contiguous
prefix. `held(w,id,revision)` counts outstanding device batches naming that
backing generation. A pin keeps identity alive. Hold or rename the backing with
the resource owner or wait before changing bytes.

### Status

Status 0 succeeds. Compare HRESULTs as signed i32. S_FALSE is 1. Negative internal
answers are -1 unsupported command, -2 span or alias, -3 invalid state or integrity,
-4 stale record or measurement. Capacity errors use E_OUTOFMEMORY. Invalid object
kinds or descriptors normally use E_INVALIDARG. Internal status 5 is an ignored
void call. Surface losses and unsupported work to the integrating journal.

| Retry | Supply |
| --- | --- |
| 2 | Complete input, including descriptor, inline data or query reply |
| 3 | Output capacity, without changing any inputs |
| 4 | Journal space or retirement of children before close |
| 6 | Flushed and acknowledged work before another GetData |

Retry refusals leave both owners and all caller spans unchanged. Journal capacity
is fixed at setup. A full journal needs a list boundary or a differently sized
context at setup. It cannot be enlarged in place. Size and scalar getters have
their own return values. On failure `last_id` retains its old value.

## Gate

[device.itest.js](device.itest.js) needs the workspace preload, `PARTS.device10`
with `name: 'DEVICE10'`, `asks: 'reference'` and `-Cjump-tables=no`, and generated device,
resources and passes bytes. The source digest covers only lib.rs. Use one test
at a time. No graphics adapter is required. Cellar memory64 reserves 4 GiB,
reaches a window across the carry, starts input ten bytes below it and places
records and the pool above it. The memory32 run uses unaligned spans too.

For each width the gate drives D3D10 level 10.0 and D3D11 levels 10.1 and 11.0,
32 seeds of 64 state calls each. It compares guest-visible IDs via actual JS
object identity and Release results, capabilities, all stage groups, weak and
strong lifetimes, simultaneous reads, depth and stencil aspects, descriptions,
mask bytes and application, statistics and GetData. Both restore flags vary
independently. The JS device is observed during replay and afterwards, including
a second list inheriting the deferred state, repeated playback and overwritten
clear and update inputs. Rejected multi-slot replacements preserve the previous
bindings and counts. The gate swaps two D3D11 buffers held only by bindings and
checks D3D10 weak reads while a separate batch still pins the objects.

The passes recorder consumes SO binds, direct and indirect draws, DrawAuto and
dispatch. The gate compares all 240 request words and the recorder's copy. It
holds a real reader while DISCARD moves a VB, checks both revisions, and retires
pass, device and reader independently. Negative cases snapshot the entire device,
resource table, pool and test spans twice, including pass state for recorder
refusals. Pending SO replies and out-of-order consumption are numeric fixtures.

## НЕ НАПИСАНО

- No activation, COM publication, vtables, private data, bridge count cells,
  adapter or swap-chain creation, shared handles, page loans, Cellar ring,
  notification, journal or thread teardown integration. The ABI uses numeric
  object IDs and bounded input rows. It does not decode the old JS seam ring.
- Resource creation, views, Map/Unmap, counters and transfers remain in
  resources-rust. This device records the calls, including initial UAV counts,
  clears and minimum LOD. The integrating Wasm consumer still has to execute
  those effects in order, deliver readbacks and keep generations resident.
  An earlier update in a list cannot yet supply a later CPU indirect argument
  or a new revision in that same execution. Revisions resolve at batch creation.
  The sole function import permits reference changes only.
- No shader translation, semantic interning, SO declaration linkage, dynamic
  class instance resolution, generated signature rows, materialized binding
  tables, ordinary draw GPU work, pipeline compilation or GPU scheduling here.
  The shader core, passes-rust and the graphics owner must provide those parts.
  The fixed pass prefix alone suffices only for calls without extra stage data.
  Access flags are conservative over bound slots. Unused shader bindings are
  not pruned, and the consumer must resolve or refuse reported hazards.
- Native optional pointers become explicit defaults. Overlong getter runs
  are refused instead of being clipped by the seam. Malformed shader input
  claiming more bytes requests input. Invalid or ignored setters do not enter
  the journal. Deferred nested lists are flattened and retain the inner arguments
  directly, so their list reference counts differ. No null Finish output disposal,
  JS allocation failure simulation, automatic batch splitting or dynamic growth.
  Applying a block updates SO state without a separate GPU counter packet.
- No hardware query service or implicit GPU flush. GetData waits for batch
  acknowledgement, which can be later than submission. One execution supplies
  a single clock sample for all timestamps in its list. The consumer must issue
  the reply before retiring the last hold on a pending query.
- Central builds and checks are outstanding. This checkout has no generated
  device bytes. No local compilation, test execution or performance measurement.
