# Direct3D 10 and 11 engine device

Disabled. No runtime import, flag, COM dispatch or GPU calls. The engine is the sole
writer of this place. The graphics thread can consume sealed records and immutable
objects, never a device or resource table. The references are [device](../device.js),
[pipeline](../pipeline.fixture.js), [states](../states.js), [state blocks](../stateblock.js),
[queries](../queries.js), [validity](../validity.js), [bindings](../binding.js),
[commands](../commands.js), [draw records](../draw-records.js) and
[contexts](../../d3d11/context.js).

## Setup and lifetime

`createDevice10(run, resources, options)` in [device.js](device.js) takes a live
[resource owner](../resources-rust/README.md) on the same run. The result gives
`word`, `bytes`, `api` (raw Wasm exports) and `release()`. Keep the owner and pool
alive through release. Use one device per owner. For compatibility with the W6
wrapper, setup instantiates the same stateless
resource bytes over the same memory, links its raw `env.reference(i32,i32,i32)->i32`,
and supplies the original `resources.word`. No JS function sits on this edge.

Use `createRecorder10(run, resources, options)` for W10. It checks the current
owner's 64-byte request size and calls `own_recording(word)` once immediately
after open, before allocating any object or recording work. The returned fields,
signatures and memory sizes are unchanged. The original constructor keeps the
W6 descriptor interface for existing consumers. There is no runtime switch.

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

`create_so_shader(w,passesWord,serial,input,out)` creates a GS from DXBC and
the live op 6 declaration record of [passes-rust](../passes-rust/README.md).
The recorder ABI is 0x50530001. Keep the table, every pinned record, input and
output disjoint. Supply flags for API, level, pass-through and position, output
signature and declaration rows, GS shape, strides and raster stream. Leave the
VS signature, IA and binding counts zero. Use matching shader translation metadata.
The device checks the recorder seal and generation, declared size, stage, level and
call form and copies the request after DXBC in the shader reservation. Allow
`inputBytes + 960 + 20*signatureCount + 24*entryCount` bytes. The recorder can
retire immediately afterwards. The original `create_shader` has no linked table.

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
`swap_context(w,ctx,next,want)` accepts either immediate identity and gives
deferred contexts their no-op swap with a null previous ID.

`set_slots(w,ctx,k,start,count,extra,input,out)` reads interleaved rows.
`read_slots(w,ctx,k,start,count,extra,out)` returns the same rows except where noted.
Use start zero and count one for scalar state. Give explicit defaults for omitted
arrays. Unused extra is zero. Slots past a setter limit return 5. Getter counts are
capped at the group's capacity independently of start, like [slot-calls.js](../slot-calls.js).
Slots past the end contribute zero rows without AddRef. OM caps RTV and UAV counts
separately. Supply an empty output for deferred setters and immediate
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
flags are independent. SO and UAV aliases remain bound as in pipeline.fixture.js and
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
`apply_block(w,id,out)` also publishes the four-slot SO bind for a captured SO
mask. Reserve `required(w,0,133,4,0)` bytes. A successful apply without an SO
packet sets last_id to zero. Send the packet through passes op 3 before drawing.
The W6 `block(w,id,1)` remains the state-only variant.

## Commands and replies

`checked_command(w,ctx,op,input,out,timeLo,timeHi)` refuses conflicting reads and
writes before issuing an immediate command or appending to a journal. The W6
`command` has the same signature and retains the original hazard flags on
`createDevice10`. The W10 recorder enforces strict checks on both calls. Strict
issue and list playback require misc bit 16 for a GPU indirect buffer. The clock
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

ResolveSubresource (19) requires two Texture2D objects. The source must have
at least two samples. The destination must have one sample and default usage.
The selected destination mip must match the source width and height. Both
indices must be in range. A typed format must match the request exactly.
A typeless resource accepts a typed member of its family. These checks apply
at recording and when validating sealed streams. A wrong object kind returns
E_INVALIDARG. A sample, usage, index, extent or cast mismatch returns 5.

Preflight checks the requested color format and both storage formats at
immediate publication, list execution and `resource_call`. It applies the
single-sample filter requirement to the destination only. The multisampled
source must still support the requested color storage. For example, R16_TYPELESS
bound for depth cannot resolve into R16_FLOAT and returns -1. GenerateMips
keeps its existing sample checks. A successful Resolve batch holds both
revisions until acknowledgement. The owner needs a separate resolved pixel
reply before it can update the destination.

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
pipeline including inherited bindings. A null list leaves immediate bindings alone.
With a deferred destination it clears bindings if restore is false. A null Finish
output (three zero words) disposes the finished commands and returns E_UNEXPECTED
after applying restore. A nonzero short reservation still returns 3 without change.

Deferred Execute takes one public reference on the inner list. Its journal packet
is 100 bytes, opcode 24, expanded child bytes in header word 5, payload list ID
and restore flag, then one use. Lists refer only to older sealed lists. Finish
transfers these references. Immediate Execute validates the graph and expands the
packets in order. The size for op 24 includes expansion, the size for Finish only
the stored journal. Release drains newly unreachable children iteratively. Keep
each list prefix until last Release and each batch prefix through acknowledgement.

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
Only UAV views carry a separate nonzero view revision. Revisions on execution
describe the instant before each operation. Nonempty writes advance the backing,
explicit initial counts and potential shader counter writes advance the view.
The planner follows individual host indirect bytes through earlier partial and
full updates, mapped writes, copies, word clears and known counts. This includes
repeated nested calls. It scans sealed prefixes without allocating a scratch pool.

`pass_request(w,batch,index,out)` fills the 240-word passes prefix for
a draw, dispatch, DrawAuto or SO bind, using a zero-based packet index. Supply
any missing shader metadata, tables and indirect source before recording the pass.
Draws with a linked GS also copy its SO signature and declaration starting at word 240.
Use words 1..3 of each captured use row for the IB, indirect, SO and VB triples.
These are backing ID, projected revision and ByteWidth at that packet. The first
word of a use row identifies the bound object. Strides and offsets are copied
from the image even for empty slots. VS, GS, HS, DS, CS and layout retain their
full creator IDs in request words 8..13. PS stays in the image. Host indirect
arguments start at packet word 10. Pass exactly the word count in word 9. GPU GS
draws also retain the host arguments for starts, base and unbounded instances.
The consumer can retire its own pass records independently. Only after the last
reader finishes, call `ack(w,batch,packetCount)` once, including for empty batches.
Out-of-order completion advances the submitted serial only across a contiguous
prefix. `held(w,id,revision)` counts outstanding device batches naming that
backing generation. A pin keeps identity alive. Hold or rename the backing with
the resource owner or wait before changing bytes.

`linked_request(w,batch,index,input,out)` builds a passes request for 1, 2 and
4..7. With zero output bytes it returns the required byte count on success.
Input starts with VS register count, VS signature count, selector count and
zero-based piece. Supply four-word VS signature rows then three-word selectors
`stage binding storage`. Stage is 8..12 in passes order VS GS HS DS CS. Bindings
0..13 select CB windows, 16..143 select SRVs and 288..351 select compute UAVs.
Give the resolved storage code only for texture UAVs. The device appends signature,
captured layout rows and ten-word bindings after any SO tables. It uses captured
backing triples, clamps CB size at the backing end and keeps storage buffers whole.
Missing slots return 2. Invalid ranges, duplicate selectors and wrong stages fail.

Set bit 31 on the register count to use a 32-word header. Words 4..8 must
match the captured VS GS HS DS CS IDs, including unbound zeros. Words 9..19 give
passes GS fields 28..38, identical to the linked declaration when present. Words
20..26 give HS fields 39..45, word 27 the HS primitive, 28 the optional flag
bits 128/256/512, 29 and 30 the two indirect bounds. Word 31 counts auxiliary
rows after the selectors. Each is eight words, stage, binding, captured object ID,
supplied backing ID, revision, extent, byte offset and size. Use 144..159 for
samplers with a separately held GPU identity and zero range, 160..287 for SRV
range uniforms, 352..415 for compute UAV ranges and 416..479 for their counters.
Buffer rows require an existing resource-owner buffer at that exact generation.
The supplier must populate and hold these independent objects until pass retirement.
Use passes.record to check the completed request against the recorder's own limits.

### Effects and resource scheduling

The W6 device fields and pipeline layout consumed by [effects-rust](../effects-rust/README.md)
and the W7 effect stream retain their offsets. Consume creation requests at the named
owner. Pass binding result pairs and the pairs after the Release count to
`effect_refs(w,pairs)` once. It checks every prefix for repeated IDs before changing
any reference. Zero pairs are padding. For Apply keep the published FX10 stream
alive through retries. `effect_bytes(w,input)` accepts publications up to 256 MiB
and returns at least 16 on success.
`apply_effect(w,ctx,input,out)` validates every setter and full CB upload, takes all
holds before replacements and commits one immediate batch or appends to the deferred
journal. Allow the full size even for a setter-only immediate batch. The deferred
case takes empty output and uses size minus 16 journal bytes. An FX publication
already committed its dirty bits. Retry device consumption of those same bytes.

### Descriptor interface

`resource_call(w,batch,index,step,out)` validates and describes one operation without
changing either owner. Start at step zero for each zero-based packet. Stop at 5.
Only with W6, for a deferred UAV setter also use the context ID as batch and all ones
as index immediately after recording, before the next context call. This borrows
the last journal payload for the initial count applied at recording time. Execute
applies that count again, like pipeline.fixture.js. The ten output words are

| Words | Meaning |
| --- | --- |
| 0..2 | Action, target ID, required backing revision (view revision for 25 and 26) |
| 3..4 | Source ID and required revision, view revision for CopyStructureCount |
| 5..7 | Split byte address and byte count of the sealed command payload |
| 8..9 | Initial count or zero, target backing ID |

The engine Wasm scheduler must serialize publication and consumption for a device.
Drain the preceding batch's owner actions before planning another dependent batch.
Preserve the batch, packet, step and all named revisions until success. Take each
reader at its packet and release or rename before a later write. Submit draw pieces
in order and mark counter writes once per operation. An existing pass reader can
delay the next step. On an owner wait, retry that step, never a successful prefix.
There is no JS consumer in production. The linked gate drives the following raw
[owner exports](../resources-rust/resources.js) to exercise the contract. Here
`r` is resources.word, `p[i]` a payload word, `d,v,s,t` are descriptor words
1..4 and a span expands to three i32 arguments. Each result is i32.

| Action | Required operation |
| --- | --- |
| 10, 11 | `clear_uav(r,d,action-10,span(p+1,16))` |
| 14 | `copy_resource(r,d,s)` |
| 15 | `copy_region(r,d,p[1],p[2],p[3],p[4],s,p[6],box)`, box at word 8 if p[7] |
| 16 | `update(r,d,p[1],box,span(p+12,p[5]),p[2],p[3])`, box at word 6 if p[4] |
| 17 | `write_mapped(r,d,span(p+2,p[1]))` |
| 18 | `generate_mips(r,d)` for CPU RGBA/BGRA, otherwise `gpu_mips(r,d,v,reply)` |
| 19 | `resolve(r,d,p[1],s,p[3],p[4],v,t,reply,pitch)` |
| 20 | `copy_count(r,d,p[1],s,t,reply)` |
| 21 | `set_min_lod(r,d,f32::from_bits(p[1]))` |
| 25, 26 | `counter(r,d,action-24,word8)` |

Pointer additions above count words. An absent box is an empty span, a present
box is 24 bytes. Empty reply may request pixels (10), mip bytes (11) or a GPU
count (13) from the owner. Only advance on 0. Revision checks reject stale calls
including repeated mutations. Minimum LOD leaves revision unchanged, so the
scheduler owns exactly-once progress on W6. A device acknowledgement releases pins.

### W10 engine replay

The recorder executes [resource actions](../resources-rust/README.md#device-resource-actions)
through the existing raw Wasm import `reference(resourcesWord,requestWord,6)`.
It fills the ten descriptor words internally followed by phase, reply span, row
pitch and zero. The scratch area is 16 aligned words in the batch or deferred
object row, cleared before return even on a wait. Its first word must fit a u32
word address. The payload and reply keep their full byte addresses. The device,
resource table, pool, shader storage, lists, batches and supplied reply must be
resident and disjoint. The sealed batch bytes stay immutable.

The recorder uses reserved header word 26 for the pending ID (zero on W6,
all ones while idle). A batch row uses words 9..12 for serial, next packet,
step and byte offset from the first packet. Words 13..28 are the request.
Only the device owns these fields. Read progress through the exports below.

1. Publish with the existing immediate command, setter, Execute, Apply or block
   method. `pending_batch(w)` returns the outstanding batch ID, zero when idle
   or invalid. It survives intervening changes to `last_id`. An empty batch
   just needs ack using its published ID. A second publication and deferred OM
   or UAV setters wait with 15 while work is pending. Other state-only calls
   can proceed. Recording a deferred UAV setter already validates all initial
   counts and applies them in order, including repeated views. Execute applies
   them again. Do not separately execute the W6 descriptors on this device.
2. Read `replay_cursor(w,batch,out)` into ten words. They are batch ID, serial,
   zero-based packet index, zero-based step, packet count, number of owner
   actions in this packet, opcode and the current packet span. When drained,
   index equals count and the last five words are zero. The cursor is readable
   through waits and until ack. Each packet takes max(1, action count) steps.
   The words are sufficient to resume without scanning completed packets in
   the scheduler. `resource_call` can still describe a pending owner step.
3. Call `replay(w,batch,index,step,phase,reply,pitch)` with that exact position.
   Phase 0 preflights without advancing. Phase 1 repeats validation, commits
   one owner action if present and advances only on success. Each invocation
   checks the sealed stream, including repeated pin claims, then hazards,
   leases and projected generations of the remaining suffix before dispatch.
   The owner checks the selected
   action and its grants. Multiple counter writes in a packet have separate
   steps. Successful steps stay committed on a later wait. Retrying an old
   position gives -4 even for SetResourceMinLOD. A stale suffix cannot be
   fixed by replaying the prefix. Keep one writer and serialize other owner
   mutations, including map loans and renames.
4. Initially supply four zeros for reply and pitch. On 10 supply resolved
   pixels and their row pitch, on 11 tightly packed lower mips, on 13 the
   GPU counter bytes. Keep the grant stable for the call. A short owner
   reply returns 6. Only Resolve accepts a pitch. With no owner action,
   phase 1 is the scheduler's receipt for that packet. Validate before
   submitting external work and complete all its pieces once before giving
   the receipt or marking its first counter. Never resubmit the draw for a
   subsequent counter step. Manage reader loans independently.
5. `ack(w,batch,count)` refuses unfinished batches with 15. After the last
   step another batch may publish in a separate span. Keep each batch, all
   borrowed objects and any separate reader loans alive through their last
   use. Retire a drained batch once every downstream consumer has finished.
   There is no cancellation that drops unconsumed data.

For a deferred map, first snapshot with `unmap_deferred` release zero. Lend
the whole buffer as op 17 inline data. Preserve the spare through short grants
or journal refusals. Only after a successful append can the caller return
that spare with release one and an empty output, or keep it for NO_OVERWRITE.

### Shader input and ordinary draw records

`shader_request(w,batch,index,stage,out)` emits the current
[shader wire](../../d3d10-core/wire.rs) from pinned DXBC, omitting SO metadata.
Stages 0..5 select VS GS PS HS DS CS for `translate_shader`, CS only on dispatch.
Stage 6 gives `link_program` mode 0 for an ordinary VS and optional PS. Both
use default translation options and linking assumes one sample. An absent
requested shader returns 5. The shader module has its own memory. Transport
and translation are external to this device.

`draw_record(w,batch,index,input,out)` accepts ops 1..3, 5 and 6 without GS,
HS or DS. Supply VS and PS IDs then the two counted `Reply.entries` arrays
from the linker, excluding both WGSL strings and the final attributes.
The device checks IDs, visibility, lengths, binding ranges, duplicates and
resource classes. It preserves the exact input after the numeric rows.
For both methods use zero output bytes to ask for the byte count, then lend
the full output for a zero status. Identity and revision triples have backing
ID, revision and extent in bytes. All offsets below count words.

| Words | Draw record |
| --- | --- |
| 0..7 | 0x44520001, byte size, batch, index, op, input offset, VS and PS row counts |
| 8..15 | VS, PS, layout, rasterizer, blend, depth state, topology, API |
| 16..20 | Count, instances, first, signed base, first instance. Zeros for Auto or GPU args |
| 21..30 | Argument triple, offset, GPU flag, IB triple, format, offset |
| 31..38 | Four blend factors, mask, stencil reference, predicate ID and value |
| 48..209 | Viewport count and 16 six-word rows, scissor count and 16 four-word rows |
| 210..369 | 32 VB rows, each a triple, stride and byte offset |
| 370..477 | Eight RTVs and DSV, twelve words each |
| 480 onward | Sixteen words per binding, VS then PS, followed by input |

Target rows contain view, triple, format, mip, first slice, count, width,
height, samples and DSV flags. Binding rows start with stage (0 or 2),
binding, wire kind, subtype, object ID, triple and object revision. CBs
append byte offset, readable bytes and declared bytes. Views append format,
mip, levels, first, count, element size and dimension. Missing slots retain
the entry identity with zero object fields. CBs use 0..13, SRVs 16..143,
samplers 144..159 and SRV ranges 160..287. PS UAVs, ranges and counters
use 288..351, 352..415 and 416..479. Range and counter rows identify the
original view. The consumer must supply the actual auxiliary storage.
Use `linked_request` alongside this record for the existing passes interface,
which carries VS GS HS DS CS and layout and has no PS slot.

### Status

Status 0 succeeds. Compare HRESULTs as signed i32. S_FALSE is 1. Negative internal
answers are -1 unsupported command, -2 span or alias, -3 invalid state or integrity,
-4 stale record or measurement and -5 conflicting accesses. Immediate commands
retain W6 hazard flags. Pass and owner extraction and list execution refuse such
draws. Correct the bindings and record again. Capacity errors use E_OUTOFMEMORY. Invalid object
kinds or descriptors normally use E_INVALIDARG. Internal status 5 is an ignored
void call. Surface losses and unsupported work to the integrating journal.

| Retry | Supply |
| --- | --- |
| 2 | Complete input, including descriptor, inline data or query reply |
| 3 | Output capacity, without changing any inputs |
| 4 | Journal space or retirement of children before close |
| 6 | Flushed work for GetData, more reply bytes for replay |
| 7..9 | Complete readback, retire reader, or unmap/close DC respectively |
| 10, 11, 13 | Resolve pixels, mip chain or counter reply for replay |
| 12 | Unsupported typed UAV clear, no retry with the same format |
| 14 | Host indirect bytes depend on a GPU write or unavailable conversion |
| 15 | Complete outstanding replay steps before publishing or retiring |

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

[stream.itest.js](stream.itest.js) is a separate W8 gate. Generate the same three
modules and effect10 from the current sources, then run each gate individually with
the workspace preload and memory64 support. No adapter is needed. It uses real
Cellar memory32 and memory64 with split unaligned addresses across 4 GiB. Each
width runs eight seeded FX10 and D3D11 programs at level 11.0. Compare JS Apply
uploads, getter references, nested list lifetimes, captured argument data,
full and offset region copies, resource bytes, query results, null Finish and
restore. The four Wasm modules share one memory. The setter-only deferred FX
replay, pass records for SO, tessellation and compute, copy-count results without
a GPU, map arbitration and acknowledgement use numeric expectations. Refusals repeat with
snapshots of the entire test window and all live tables. The JS driver here is
test-only. Keep the existing device, effects, resources and passes gates separate.

[resolve.itest.js](resolve.itest.js) needs only generated device and resource
bytes from these engine owners. It accepts the W6 resource interface and uses
`owner.resolve` directly in the gate. This constructor does not use mode 6.
From `modules/core`, run this gate separately after central generation.

```sh
gate=src/layers/graphics/d3d10/device-rust/resolve.itest.js
node --import ../cork/src/testing/workspace.preload.js --test --test-concurrency=1 "$gate"
```

On Cellar memory32 and memory64 it records all eight legal pairs of typeless
or matching typed RGBA8 textures for linear and sRGB resolves, with seeded
slice selection and reply bytes. D3D10 and D3D11 use immediate calls. D3D11
also finishes and executes each case on a deferred list. The reference uses
the JS devices and the checked recording fixture. The gate compares the JS
list arguments, pass format, mip and slice, all 156 bytes of each Rust stream
and the ten descriptor words. It overwrites the original input, which straddles
4 GiB on memory64. The batch, list, reply, pool and descriptor are above it.
Repeated refusals snapshot both owners and the full window. Cases cover invalid
samples, dimensions, usage, indices and formats, lease conflicts, overlapping
and short grants, a damaged packet, stale generations and duplicate ack.
Padded reply rows are fixtures. The gate checks every byte of the resulting
pool and both generation holds through retirement. It does not evaluate a shader.

Two independent negative controls for this gate, rebuilding after each edit.
In op 19 preflight, replace the source's `filterable_storage` with `filterable`.
The legal multisampled source will return -1. Separately remove just the source
storage check. The depth-bound R16 source will then publish a batch instead of
returning -1.

### W10 replay gate

[replay.itest.js](replay.itest.js) is separate. Generate current device10,
resources, effect10 and passes bytes for both widths and keep the existing
`d3d10-core/d3d10.wasm` available. From `modules/core` run just this gate
with memory64 support and workspace preload. It requires no GPU.

```sh
gate=src/layers/graphics/d3d10/device-rust/replay.itest.js
node --import ../cork/src/testing/workspace.preload.js --test --test-concurrency=1 "$gate"
```

Both Cellar widths exercise D3D10 immediate writes after public Release and
eight seeded D3D11 programs with five nested Execute edges, a repeated child,
two executions, mapped snapshots, updates, whole and partial copies and LOD.
The first inline update crosses 4 GiB on memory64. Later packets, inputs,
held resources and reply grants use addresses above it. The JS comparison
observes renderer bytes and LOD after each successful reference operation.
JS has no numeric resource revision. Expected versions start at one and
count the actual nonempty writes observed on each resource. The gate also
compares JS UAV clears, CPU mips, initial hidden counts and FX10 uploads.

The gate drives actual effect creation, Apply and Release, translates the
captured VS and links a replacement PS in the existing shader Wasm. It compares
WGSL and binding entries to JS, feeds CB, structured SRV and range rows to
`draw_record` and submits a host indirect draw with the translated VS register
count to passes-rust. It checks state after clearing bindings and dropping references.
A separate list updates and copies indexed draw arguments, stops behind a reader,
then compares the projected host indirect record before and after the copy. It
also checks signed bases, direct draws, GPU indirect metadata and DrawAuto.
Resolve, GPU mips and counter replies are supplied fixtures. Validation,
duplicate steps and waits check the answer and snapshots of caller memory,
device and owner, including the pool. A final isolated stale generation in
the second packet prevents the first commit and retirement. That run closes
with the batch still pinned intentionally.

Two independent mutation checks for central verification, rebuilding each time.
In `replay` change the mode argument of `dispatch(h, r, mode, reply, n, pitch)`
to zero. The first update will advance the cursor without changing the pool
or revision. Separately change `put(o, NEXT_STEP, step + 1)` to store `step`.
The cursor after the first initial count will still report step zero instead of one.

## НЕ НАПИСАНО

- device.js, states.js, validity.js and d3d11/context.js still need native pointer
  decoding, COM interfaces, private data, class instances, adapter and swap-chain
  publication, shared handles and real context scheduling. Entry points use numeric
  defaults and borrowed spans. Invalid or ignored setters are omitted from journals.
  A null nested Execute has no stored packet. A short DXBC grant asks for bytes.
  Fixed journal exhaustion is a retry refusal. No JS allocation failure emulation,
  automatic splitting or unbounded growth. Nested validation checks all live lists
  when a nested edge is present. Planning may rescan long prefixes many times.
- pipeline.fixture.js, slot-calls.js and stateblock.js still need guest scatter into separate
  optional arrays, divergence reporting and forwarding of SO bind records on Apply. Existing
  state-only callers do not schedule SO. D3D10 weak lifetimes and D3D11 internal
  holds are separate from guest bridge counts.
- resources.js, gpuformats.js, held-bytes.js, uavclear.js and render.js still need
  scheduler integration with resources-rust for creation, map loans, renaming,
  scheduling replay steps, GPU readback, format conversion and matching revisions.
  The device executes owner actions but cannot produce GPU replies. Status 14
  can require a new execution boundary. There is no
  mid-list suspension or supply of GPU-dependent argument bytes. Uint clears
  are traced for raw, structured and R32 integer words only. Buffer alias tests
  are conservative at backing granularity.
- Replay is serial per device. It rescans pin claims and unconsumed prefixes
  on each step. With many small packets a step can be quadratic in batch size.
  No bounded-time indexing for large batches, automatic recovery
  from external generation changes or rollback of completed work. Pass receipts,
  reply provenance and completion of independent readers are scheduler obligations.
- binding.js, draw-records.js, commands.js and render.js still need shader transport,
  nondefault linking options, adapted typed views, proof of linker reply provenance,
  GPU objects for absent slots, creation and population of range
  uniforms, samplers, counter storage, texture twins, ordinary raster work, resident reader
  loans, ring transport, notifications and retirement. Access flags cover all
  bound slots on the relevant stages. They can overestimate shader accesses.
  The graphics thread must receive sealed values and never consult live tables.
- geometry.js, streamout.js, tessellation.js, tessellator-wgsl.js and linked-passes.js
  still need shader translation, semantic interning, proof of signature provenance,
  generation of GS and patch shape metadata, GPU compilation and scheduling. Use
  passes-rust for validation, mapping, pieces, counters and command generation.
- effect*.js parsing, expression evaluation, state creation requests and dirty
  tracking remain with effects-rust. The scheduler must supply creations, adopt
  their references, route Apply and final drops once and preserve each successful
  publication across downstream waits. No cross-owner rollback or automatic
  serial deduplication. No changes to the effect module or its independent gate.
- queries.js needs hardware samples, SO replies and implicit flush scheduling.
  GetData waits for acknowledgement, which can follow submission. One execution
  supplies one timestamp for the entire list. Deliver hardware replies before
  retiring the final hold.
- Runtime activation, central regeneration and verification remain outstanding.
  Generated bytes were left untouched. No local build, tests or measurements.
