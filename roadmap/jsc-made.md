# What our JavaScript makes on JavaScriptCore, place by place

Status: a measurement, no plan and no code. 2026-12-25, one run.

**What it is.** Bytes of cells our code had made on each thread, garbage or not, by the function
that made them: what a collector finds lying depends on the collector, what is made only on us.
Buffers of 1 MB and more are left out.

**Conditions.** WebKitGTK 2.52.6 on Linux x64, 4 cores, a page of its own, no company;
`JSC_useWasmIPIntSIMD=1` as Safari 26.2 and later; the shipped build of dev 549f04d74 with its
names kept and shorthand properties spelled out (`{ x: x }`); Doom 3's demo, its first level, a
bottle of 1024 MB, one executor, a stand-in card. The level loads from 60 to 95 s, and is played
from 180 to 235 s, slowly: 1,646 frames in 244 s, so a second of play here is not a second on a
Mac. The build matters: with `{ x }` inside an arrow function this engine makes an `arguments`
object at every call of the function around it, which minified code does not have.

**How to read it.** The bytes of a thread are exact (`JSC::Heap::didAllocate`, told of each free
list used up); a place is where a list ran out, so a line of few samples is rough. `a < b`: `a`,
called by `b`. A name is a compiled function: what the optimiser inlined into it counts as its
own, and an anonymous function has none. `not yet compiled` is code still interpreted, told by
the engine's entry that ran it. The kind is read off the engine's own stack: `scope` is a closure's
variables, `butterfly` an array's or object's storage; `function` may hold a few objects of
others. In the graphics thread a line that begins with a method of the device (`beginRenderPass`,
`createBindGroup`, `createBuffer`, `ownedBuffer`) is the stand-in card's, not ours. The kind
`count` is no memory: a buffer that was there already and is counted whole as new, a bundle's one
read buffer at each read, a message's buffer handed over, a view asked for its `buffer`. It costs
collections sooner, and nothing lies there. A place under 0.15 %
of its thread is left out.

**What a form of code costs there.** Bun 1.5.0, collector off, `heapStats` around a loop, the same
with the optimising compiler off (77a21f6a3, 37bcf252c):

- a Set or Map whose keys come and go: its table made anew every few deletes, a quarter of a table
  a delete at small sizes
- a Map walked by its entries: an iterator, and an array an entry
- an options object, given or defaulted (`{ a } = {}`): an object a call
- `[a, b] = [b, a]`: an array; `f(...list)`: the list copied
- an arrow made at a call: a function and a scope
- `for...of` over an array and `([a, b]) =>`: nothing in Bun; on WebKitGTK 2.52.6 48 bytes a time until
  the code is optimised, so they cost while a game loads

## engine: 2023.9 MB made in 238 s; 60 to 95 s 605.4 MB, 180 to 235 s 77.8 MB (1.42 MB/s); of these 405.3 and in the load 181.4 are a count alone
MB/s by 20 s: 26.1 8.8 18.7 20.1 12.9 3.1 2.7 2.5 2.3 2.6 1.2 0.1

| all, MB | load, MB | play, MB | kind | place | samples |
| ---: | ---: | ---: | --- | --- | ---: |
| 321.5 | 148.2 | 0.0 | count | (anonymous) < (anonymous) < next | 5137 |
| 99.4 | 34.3 | 8.1 | iterator | leave < run | 6486 |
| 48.4 | 17.9 | 0.0 | scope | unspecified < run | 3593 |
| 42.1 | 12.7 | 2.9 | iterator | answerAsked < run | 2744 |
| 41.6 | 12.5 | 2.8 | iterator | enter < run | 2717 |
| 38.6 | 12.5 | 2.9 | iterator | tick < run | 2521 |
| 38.4 | 12.7 | 3.0 | iterator | drainRings < drainRings < run | 2507 |
| 34.4 | 12.7 | 3.1 | iterator | tick < tick < run | 2247 |
| 27.8 | 9.6 | 0.2 | promise | (not yet compiled: JSC::JSPromise::performPromiseThenWithInternalMicrotask) | 1820 |
| 26.5 | 4.0 | 2.2 | count | (not yet compiled: JSC::Wasm::Module) | 89 |
| 25.5 | 9.3 | 0.0 | other | wait < run | 1673 |
| 23.5 | 11.5 | 0.0 | count | (anonymous) < next < pour | 376 |
| 23.4 | 1.6 | 1.0 | iterator | drain < leave < run | 1528 |
| 21.4 | 0.0 | 0.0 | iterator | (not yet compiled: llint_op_call_ignore_result) | 1408 |
| 19.9 | 2.1 | 1.0 | butterfly | uncoverKeys < publishOn < translateNow | 611 |
| 16.6 | 0.0 | 0.0 | other | growMemory < growMemory < holding | 68 |
| 14.3 | 1.1 | 1.0 | butterfly | cover < onWorkerResults < (anonymous) | 272 |
| 13.9 | 5.1 | 0.0 | function | unspecified < run | 1033 |
| 13.7 | 5.1 | 0.0 | butterfly | unspecified < run | 1035 |
| 13.6 | 7.0 | 0.0 | count | (not yet compiled: JSC::Heap::addReference) | 217 |
| 13.2 | 1.2 | 0.5 | iterator | applyBuilt < place < publishOn | 1120 |
| 12.8 | 4.6 | 0.0 | promise | wait < run | 842 |
| 12.4 | 4.5 | 0.0 | promise | waitForAsync < idleAsync < wait | 820 |
| 11.1 | 0.0 | 0.0 | other | growMemory < holding < topOver | 90 |
| 10.4 | 0.0 | 0.0 | iterator | waveTick < run | 677 |
| 10.1 | 0.8 | 0.4 | scope | applyBuilt < place < publishOn | 801 |
| 9.6 | 1.2 | 0.5 | function | (not yet compiled: llint_call_javascript) | 4328 |
| 9.5 | 0.5 | 0.0 | butterfly | missAt < run < runSliceInside | 53 |
| 9.3 | 3.3 | 0.7 | function | cross < dispatch < (anonymous) | 5598 |
| 8.4 | 1.5 | 0.6 | function | (not yet compiled: llint_op_call) | 5587 |
| 8.0 | 3.8 | 0.0 | iterator | handler < cross < (anonymous) | 521 |
| 7.6 | 0.5 | 0.1 | Uint8Array | regionOfSummary < regionOfSummary < (anonymous) | 1272 |
| 7.6 | 0.1 | 0.0 | iterator | run | 500 |
| 7.6 | 3.6 | 0.0 | count | (not yet compiled: llint_op_call) | 230 |
| 7.5 | 4.3 | 0.0 | butterfly | returnSpan < free < handler | 301 |
| 7.5 | 2.3 | 0.7 | object | unspecified < answerAsked < run | 559 |
| 7.4 | 2.5 | 0.0 | other | idleAsync < run | 484 |
| 7.1 | 1.2 | 0.1 | butterfly | finishBatch < formOn < translateNow | 335 |
| 6.9 | 0.9 | 0.3 | other | (not yet compiled: llint_op_call) | 2091 |
| 6.8 | 1.6 | 0.5 | other | (not yet compiled: llint_call_javascript) | 4238 |
| 6.4 | 0.3 | 0.0 | butterfly | unqueue < formOn < translateNow | 322 |
| 6.2 | 1.9 | 0.0 | scope | wait < run | 457 |
| 5.3 | 1.1 | 0.5 | other | cross < dispatch < (anonymous) | 2938 |
| 5.3 | 1.0 | 0.1 | butterfly | readAnswer < (anonymous) < deliver | 502 |
| 5.2 | 0.2 | 0.2 | butterfly | applyBuilt < place < publishOn | 255 |
| 5.1 | 0.3 | 0.0 | butterfly | formOn < translateNow < translatePending | 399 |
| 4.9 | 1.8 | 0.0 | scope | idleAsync < run | 403 |
| 4.7 | 0.3 | 0.3 | Uint8Array | packRegion < keepBuilt < publishOn | 2322 |
| 4.6 | 1.7 | 0.0 | Uint8Array | handPart < handPart < readHot | 342 |
| 4.6 | 1.1 | 0.0 | butterfly | enqueue < noteHot < interpretWasm | 138 |
| 4.3 | 0.3 | 0.3 | typed array | insert < add < applyBuilt | 285 |
| 4.3 | 3.2 | 0.0 | iterator | allocate < handler < cross | 279 |
| 4.2 | 0.5 | 0.2 | typed array | (not yet compiled: JSC::Wasm::Module) | 13838 |
| 4.1 | 1.4 | 0.0 | array | pour < (anonymous) | 132 |
| 4.1 | 1.2 | 0.4 | function | (not yet compiled: llint_op_call_ignore_result) | 2994 |
| 3.9 | 1.0 | 0.4 | object | unspecified < drainRings < drainRings | 286 |
| 3.8 | 1.2 | 0.0 | promise | idleAsync < run | 252 |
| 3.8 | 2.5 | 0.0 | butterfly | takeKept < allocate < handler | 216 |
| 3.8 | 1.3 | 0.0 | promise | waitForAsync < idleAsync < idleAsync | 251 |
| 3.8 | 0.4 | 0.0 | iterator | (not yet compiled: JSC::Interpreter::executeCall) | 245 |
| 3.8 | 0.7 | 0.5 | typed array | turn < run | 355 |
| 3.7 | 0.1 | 0.0 | butterfly | (anonymous) < deliver | 288 |
| 3.7 | 0.4 | 0.0 | function | cross < (anonymous) < raiseTrap | 1628 |
| 3.3 | 0.0 | 0.0 | butterfly | enqueue < noteHot < runSliceInside | 79 |
| 3.3 | 1.4 | 0.0 | object | open < (anonymous) < attempt | 234 |
| 3.2 | 1.5 | 0.0 | scope | readInto < handler < cross | 234 |
| 3.1 | 1.1 | 0.4 | object | unspecified < drain < leave | 242 |

## translator: 1404.3 MB made in 238 s; 60 to 95 s 237.2 MB, 180 to 235 s 105.8 MB (1.92 MB/s); of these 63.6 and in the load 23.8 are a count alone
MB/s by 20 s: 11.0 11.2 8.7 7.4 8.1 7.9 5.0 2.4 3.3 3.1 2.1 0.0

| all, MB | load, MB | play, MB | kind | place | samples |
| ---: | ---: | ---: | --- | --- | ---: |
| 86.5 | 14.1 | 3.5 | iterator | formAll < formBatch < (anonymous) | 1202 |
| 32.0 | 2.3 | 1.2 | iterator | formAll < (anonymous) < receive | 465 |
| 31.2 | 5.0 | 1.6 | scope | emitForm < emitX87 < emitInstructions | 2481 |
| 25.2 | 1.8 | 0.0 | function | goesOn < run2 < formRegion | 1725 |
| 22.9 | 2.6 | 0.6 | Uint8Array | sourcesOf < run2 < formRegion | 4057 |
| 22.4 | 6.9 | 0.0 | other | compileFunctions < aheadHere < (anonymous) | 7629 |
| 22.1 | 1.2 | 0.4 | butterfly | _RegionEmitter < emitRegion < (anonymous) | 1578 |
| 21.4 | 3.5 | 0.9 | typed array | createHeldReader < formAll < formBatch | 727 |
| 18.2 | 1.8 | 0.5 | butterfly | emit < emitRegion < (anonymous) | 1348 |
| 16.4 | 5.0 | 4.5 | iterator | formAll | 244 |
| 15.9 | 10.6 | 0.0 | Uint8Array | (anonymous) < readHot < with | 121 |
| 15.7 | 1.3 | 0.4 | butterfly | trackTables < trackRegion < trackedAt | 1091 |
| 15.5 | 1.3 | 0.0 | butterfly | (anonymous) < forEach < goesOn | 1076 |
| 15.1 | 1.4 | 0.6 | Uint8Array | take < encode < toBytes | 113 |
| 14.2 | 2.3 | 2.0 | array | (not yet compiled: JSC::Wasm::Module) | 1936 |
| 14.2 | 1.7 | 9.8 | iterator | (not yet compiled: llint_call_javascript) | 179 |
| 13.2 | 8.0 | 0.0 | count | (anonymous) < readHot < with | 44 |
| 11.8 | 2.1 | 1.0 | scope | guard2 < emitForm < emitX87 | 920 |
| 10.9 | 1.4 | 0.0 | function | unspecified < emitX87 < emitInstructions | 721 |
| 10.0 | 1.0 | 0.0 | typed array | run2 < run2 < formRegion | 1141 |
| 8.9 | 0.7 | 0.3 | count | toBytes < emitJobs < relinkBatch | 26 |
| 8.7 | 0.9 | 0.6 | iterator | stackRunLength < stackRun < push2 | 572 |
| 8.6 | 1.0 | 0.0 | butterfly | formAll < formBatch < (anonymous) | 350 |
| 8.6 | 1.8 | 1.2 | scope | loadFloat2 < emitForm < emitX87 | 711 |
| 8.5 | 1.8 | 0.5 | other | emitForm < emitX87 < emitInstructions | 762 |
| 8.2 | 0.8 | 0.0 | function | unspecified < trackTables < trackRegion | 576 |
| 8.2 | 1.1 | 0.2 | array | emit < emitRegion < (anonymous) | 654 |
| 8.0 | 2.1 | 2.2 | other | (not yet compiled: llint_op_call) | 2648 |
| 7.8 | 0.6 | 0.3 | typed array | formAll < (anonymous) < receive | 270 |
| 6.8 | 1.3 | 0.0 | typed array | run2 < formRegion < formFirst | 613 |
| 6.7 | 1.7 | 2.6 | other | from | 1726 |
| 6.6 | 0.3 | 0.0 | butterfly | formAll < (anonymous) < receive | 171 |
| 6.6 | 0.7 | 0.4 | butterfly | emitBlockCode < emitRange < emitFunction | 510 |
| 6.3 | 0.7 | 0.3 | typed array | unspecified < helperAt < expand | 516 |
| 6.3 | 1.7 | 2.0 | function | (not yet compiled: llint_op_call) | 3844 |
| 6.2 | 0.5 | 0.2 | function | trackTables < trackRegion < analyseX87 | 417 |
| 6.1 | 1.7 | 1.4 | count | (not yet compiled: JSC::Interpreter::executeCall) | 20 |
| 6.0 | 0.6 | 0.3 | butterfly | leafOf < run2 < formRegion | 477 |
| 6.0 | 0.9 | 0.2 | scope | thunkCall < run2 < formRegion | 663 |
| 6.0 | 0.3 | 0.1 | butterfly | _RegionEmitter < emitCopies < emitFunction | 434 |
| 5.8 | 0.4 | 0.0 | array | flatOf < (anonymous) < from | 459 |
| 5.8 | 1.1 | 0.1 | count | (anonymous) < receive | 1422 |
| 5.7 | 1.1 | 0.3 | object | emitForm < emitX87 < emitInstructions | 455 |
| 5.5 | 0.5 | 0.0 | iterator | run2 < formRegion < formFirst | 401 |
| 5.5 | 0.6 | 1.1 | object | Recorded < (anonymous) < from | 394 |
| 5.5 | 0.7 | 0.0 | count | encode < toBytes < emitJobs | 11 |
| 5.0 | 1.0 | 0.1 | butterfly | emitRegion < (anonymous) < from | 362 |
| 4.9 | 0.2 | 0.0 | object | _RegionEmitter < emitRegion < (anonymous) | 365 |
| 4.8 | 0.0 | 0.0 | object | unspecified < (anonymous) < from | 340 |
| 4.7 | 0.3 | 0.0 | object | unspecified < run2 < formRegion | 388 |
| 4.7 | 1.3 | 1.8 | function | from | 1833 |
| 4.7 | 0.1 | 0.0 | function | (anonymous) < receive | 1748 |
| 4.7 | 0.6 | 0.3 | scope | storeFloat2 < emitForm < emitX87 | 375 |
| 4.7 | 0.9 | 1.0 | other | (not yet compiled: llint_op_call_ignore_result) | 1002 |
| 4.6 | 0.2 | 0.1 | other | (anonymous) < receive | 1409 |
| 4.4 | 1.3 | 1.1 | typed array | formAll | 152 |
| 4.4 | 3.3 | 0.0 | Uint8Array | take < bufferOf < room | 73 |
| 4.3 | 0.6 | 0.5 | typed array | unspecified < next < decodeAt | 347 |
| 4.3 | 0.3 | 0.1 | iterator | run2 < formRegion < (anonymous) | 302 |
| 4.2 | 0.9 | 1.3 | function | (not yet compiled: llint_op_call_ignore_result) | 1274 |
| 4.1 | 0.3 | 0.3 | iterator | formAgain < formAll < formBatch | 322 |
| 4.0 | 0.3 | 0.2 | function | planStack < analyseX87 < _RegionEmitter | 267 |
| 4.0 | 0.2 | 0.0 | function | unspecified < emitInstructions < emitBlockCode | 269 |
| 3.9 | 0.6 | 0.0 | function | trackTables < trackRegion < trackedAt | 264 |
| 3.9 | 0.5 | 2.6 | typed array | (not yet compiled: llint_call_javascript) | 94 |
| 3.8 | 0.4 | 0.2 | function | planCarried < prepareX87 < _RegionEmitter | 255 |
| 3.8 | 0.5 | 0.0 | object | unspecified < goesOn < run2 | 272 |
| 3.6 | 1.3 | 0.6 | Uint8Array | encode | 22 |
| 3.5 | 1.4 | 0.5 | function | emitInstructions < emitBlockCode < emitBlock | 661 |
| 3.5 | 0.3 | 0.0 | butterfly | goesOn < run2 < formRegion | 262 |
| 3.4 | 0.3 | 0.2 | array | span < fillDeferred < emitFunction | 269 |
| 3.3 | 0.6 | 0.1 | butterfly | emitForm < emitX87 < emitInstructions | 269 |
| 3.3 | 0.9 | 0.0 | function | compileFunctions < aheadHere < (anonymous) | 351 |
| 3.2 | 0.2 | 0.1 | array | trackTables < trackRegion < trackedAt | 253 |
| 3.2 | 0.4 | 0.3 | butterfly | freezeKill < emitInstructions < emitBlockCode | 248 |
| 3.1 | 0.1 | 0.0 | object | unspecified < performIteration < _RegionEmitter | 211 |
| 3.0 | 0.7 | 0.0 | butterfly | compileFunctions < aheadHere < (anonymous) | 225 |
| 3.0 | 0.4 | 0.1 | iterator | stackRunLength < stackRun < emitValueCase | 198 |
| 3.0 | 2.9 | 0.0 | count | place < whole < put | 23 |
| 3.0 | 0.2 | 0.1 | butterfly | keptOf < run2 < formRegion | 214 |
| 2.9 | 0.4 | 0.1 | array | keptOf < run2 < formRegion | 226 |
| 2.9 | 0.2 | 0.1 | array | labelBlocks < x87EntryCheck < emitFunction | 226 |
| 2.7 | 0.6 | 0.1 | scope | armFixed < checkAccess < prepare | 245 |
| 2.7 | 1.0 | 0.0 | Uint8Array | take < (anonymous) < receive | 33 |
| 2.7 | 0.3 | 0.1 | typed array | unspecified < maskedHash < isAt | 221 |
| 2.7 | 0.4 | 0.0 | array | _RegionEmitter < emitRegion < (anonymous) | 207 |
| 2.7 | 0.2 | 0.0 | butterfly | WindowPlan < (anonymous) < optionalTables | 209 |
| 2.6 | 2.6 | 0.0 | count | (anonymous) < (anonymous) < readHot | 10 |
| 2.6 | 0.2 | 0.3 | butterfly | returnsOf < inlineReturns < successorTable | 203 |
| 2.6 | 0.5 | 0.6 | other | (not yet compiled: JSC::Interpreter::executeCall) | 3435 |
| 2.5 | 0.3 | 0.2 | array | emitForm < emitX87 < emitInstructions | 206 |
| 2.5 | 0.1 | 0.0 | butterfly | performIteration < _RegionEmitter < emitRegion | 180 |
| 2.5 | 0.2 | 0.2 | butterfly | returnsOf < inlineReturns < _RegionEmitter | 186 |
| 2.5 | 0.1 | 0.0 | array | unspecified < fillDeferred < emitFunction | 177 |
| 2.5 | 0.2 | 0.7 | Uint8Array | (not yet compiled: llint_op_call) | 188 |
| 2.4 | 1.4 | 0.0 | count | unpackRegion < unpackRegion < readHot | 2565 |
| 2.4 | 0.4 | 0.1 | butterfly | openSegment < emitEntryTests < emitRange | 187 |
| 2.4 | 0.1 | 0.1 | array | planCarried < prepareX87 < _RegionEmitter | 177 |
| 2.4 | 0.4 | 0.3 | function | emitForm < emitX87 < emitInstructions | 286 |
| 2.4 | 0.5 | 0.1 | object | unspecified < resolveRm < decodeAt | 243 |
| 2.4 | 0.3 | 0.1 | butterfly | translatable < expand < run2 | 182 |
| 2.3 | 0.1 | 0.0 | count | (anonymous) < (anonymous) < receive | 4522 |
| 2.3 | 1.4 | 0.0 | Uint8Array | unpackRegion < unpackRegion < readHot | 1532 |
| 2.2 | 0.3 | 0.2 | butterfly | flatOf < (anonymous) < from | 175 |
| 2.2 | 0.2 | 0.1 | array | inlineReturns < _RegionEmitter < emitRegion | 162 |
| 2.2 | 0.1 | 0.6 | scope | emitForm2 < emitSimd < emitInstructions | 173 |
| 2.2 | 0.2 | 0.3 | array | x87EntryCheck < emitFunction < emit | 173 |
| 2.2 | 0.2 | 0.0 | array | planStack < analyseX87 < _RegionEmitter | 160 |
| 2.2 | 0.4 | 0.0 | typed array | unspecified < decodeAt < decodeAt2 | 173 |
| 2.1 | 0.1 | 0.4 | function | emitSimd < emitInstructions < emitBlockCode | 82 |
| 2.1 | 0.2 | 0.0 | object | run2 < formRegion < formFirst | 190 |
| 2.1 | 0.0 | 0.0 | object | unspecified < _RegionEmitter < emitRegion | 147 |
| 2.1 | 0.2 | 0.0 | object | Body < layout < fillDeferred | 143 |
| 2.1 | 0.1 | 0.1 | array | trackTables < trackRegion < analyseX87 | 154 |

## graphics: 290.9 MB made in 238 s; 60 to 95 s 132.7 MB, 180 to 235 s 36.3 MB (0.66 MB/s); of these 0.4 and in the load 0.0 are a count alone
MB/s by 20 s: 1.7 0.3 0.1 3.0 4.1 0.6 0.7 1.3 0.9 1.1 0.7 0.0

| all, MB | load, MB | play, MB | kind | place | samples |
| ---: | ---: | ---: | --- | --- | ---: |
| 52.9 | 49.2 | 0.0 | typed array | ownedBuffer < createBuffer < (anonymous) | 21855 |
| 7.2 | 0.1 | 2.2 | function | beginRenderPass < beginPass < beginPass | 473 |
| 4.8 | 0.1 | 2.1 | scope | (anonymous) < setBindings < bindGroup | 317 |
| 4.3 | 0.0 | 1.4 | scope | createBindGroup < get < setBindings | 278 |
| 4.2 | 1.0 | 1.0 | function | (not yet compiled: llint_op_call) | 2611 |
| 4.0 | 0.6 | 0.8 | other | playRun | 876 |
| 3.8 | 0.8 | 0.7 | other | (not yet compiled: llint_op_call) | 1278 |
| 3.2 | 3.2 | 0.0 | typed array | createBuffer < (anonymous) < told | 1700 |
| 3.0 | 0.2 | 0.7 | other | play < play < playCall | 988 |
| 2.6 | 0.5 | 0.0 | function | playRun | 1384 |
| 2.5 | 0.9 | 0.6 | butterfly | play < play < playCall | 177 |
| 2.5 | 2.4 | 0.0 | Uint8Array | repackRows < repackRows < upload | 167 |
| 2.5 | 0.0 | 0.8 | function | createBindGroup < get < setBindings | 161 |
| 2.4 | 0.0 | 0.1 | scope | (anonymous) < setBindings < submit | 158 |
| 2.2 | 0.3 | 0.5 | function | play < play < playCall | 1319 |
| 2.2 | 2.1 | 0.0 | Uint8Array | window < (anonymous) < unpackImage | 144 |
| 2.2 | 0.0 | 0.4 | object | unspecified < setBindings < submit | 141 |
| 2.1 | 0.2 | 0.4 | other | playRun < runCommands < playPieces | 922 |
| 2.0 | 1.9 | 0.0 | butterfly | markDirty < markDirty2 < compressedTexImage | 137 |
| 2.0 | 0.0 | 0.6 | iterator | beginRenderPass < beginPass < beginPass | 129 |
| 1.9 | 0.4 | 0.2 | other | (not yet compiled: llint_call_javascript) | 966 |
| 1.9 | 1.6 | 0.0 | iterator | holderOf < follow < told | 125 |
| 1.9 | 1.7 | 0.0 | butterfly | hold < keptBlocks < uploadedBlocks | 124 |
| 1.9 | 0.6 | 0.3 | function | (not yet compiled: llint_op_call_ignore_result) | 1483 |
| 1.8 | 0.0 | 0.6 | scope | beginRenderPass < beginPass < beginPass | 121 |
| 1.8 | 1.5 | 0.0 | butterfly | set < compressedTexImage < glCompressedTexImage2DARB | 124 |
| 1.7 | 1.5 | 0.0 | butterfly | uploadDirty < textureFor < uploadGiven | 114 |
| 1.6 | 0.0 | 0.5 | Uint8Array | writeBuffer < told < flush | 103 |
| 1.5 | 0.0 | 0.0 | function | createDynamicBuffer < createDynamicBuffer < (anonymous) | 101 |
| 1.5 | 1.3 | 0.0 | function | createBuffer < (anonymous) < told | 105 |
| 1.5 | 0.0 | 0.0 | function | moduleEvaluation < moduleEvaluation < requestImportModule | 294 |
| 1.5 | 0.4 | 0.3 | promise | goOn | 100 |
| 1.4 | 1.1 | 0.0 | scope | createBuffer < (anonymous) < told | 89 |
| 1.3 | 0.0 | 0.4 | typed array | get < get < setBindings | 87 |
| 1.2 | 0.1 | 0.1 | function | (not yet compiled: llint_call_javascript) | 849 |
| 1.2 | 0.5 | 0.1 | butterfly | play < playCall < read | 85 |
| 1.2 | 1.0 | 0.0 | butterfly | letGo < letGoOf < replaceBytes | 84 |
| 1.2 | 1.0 | 0.0 | object | upload < send < uploadRows | 78 |
| 1.1 | 0.0 | 0.4 | array | beginRenderPass < beginPass < beginPass | 75 |
| 1.1 | 1.0 | 0.0 | object | s3tcLevel < compressedTexImage < glCompressedTexImage2DARB | 75 |
| 1.1 | 0.7 | 0.1 | scope | moveTexels < submit < told | 74 |
| 1.1 | 0.8 | 0.0 | object | createBuffer < (anonymous) < told | 74 |
| 1.1 | 1.0 | 0.0 | scope | uploadBlockLevel < uploadDirty < textureFor | 74 |
| 1.1 | 0.1 | 0.1 | other | (not yet compiled: llint_op_call_ignore_result) | 719 |
| 1.1 | 1.1 | 0.0 | butterfly | replaceBytes < textureFor < uploadGiven | 71 |
| 1.0 | 0.9 | 0.0 | object | upload < upload < send | 69 |
| 1.0 | 0.0 | 0.0 | iterator | moduleEvaluation < moduleEvaluation < requestImportModule | 49 |
| 1.0 | 0.0 | 0.0 | other | moduleEvaluation < moduleEvaluation < requestImportModule | 597 |
| 1.0 | 0.4 | 0.0 | array | ownedBuffer < createBuffer < (anonymous) | 404 |
| 1.0 | 0.0 | 0.1 | function | playRun < runCommands < playPieces | 568 |
| 1.0 | 0.9 | 0.0 | butterfly | hold < keptTexels < readPixels | 63 |
| 0.9 | 0.8 | 0.0 | object | Level < s3tcLevel < compressedTexImage | 59 |
| 0.9 | 0.8 | 0.0 | object | settle2 < textureFor < uploadGiven | 58 |
| 0.9 | 0.2 | 0.2 | typed array | turn < goOn | 59 |
| 0.9 | 0.0 | 0.4 | butterfly | beginPass < beginPass < copySurface | 56 |
| 0.9 | 0.9 | 0.0 | object | unspecified < s3tcLevel < compressedTexImage | 56 |
| 0.8 | 0.0 | 0.4 | object | (anonymous) < setPipeline < submit | 55 |
| 0.8 | 0.0 | 0.3 | other | record < drawArraysNumbered < drawArrays | 346 |
| 0.8 | 0.7 | 0.0 | Uint8Array | createBuffer < (anonymous) < told | 52 |
| 0.8 | 0.7 | 0.0 | scope | unpackImage < readPixels < texImage | 51 |
| 0.8 | 0.0 | 0.0 | scope | createDynamicBuffer < createDynamicBuffer < (anonymous) | 50 |
| 0.8 | 0.6 | 0.0 | Uint8Array | HeldRoom < HeldRoom < hold | 51 |
| 0.7 | 0.2 | 0.2 | typed array | lookAsync < waitForAsync < goOn | 49 |
| 0.7 | 0.7 | 0.0 | butterfly | markDirty < markDirty2 < texImage | 51 |
| 0.7 | 0.7 | 0.0 | object | createSurface < (anonymous) < textureFor | 48 |
| 0.7 | 0.5 | 0.0 | butterfly | createBuffer < (anonymous) < told | 50 |
| 0.7 | 0.1 | 0.2 | butterfly | beginPass < beginPass < submit | 48 |
| 0.7 | 0.0 | 0.0 | array | told < upload < send | 145 |
| 0.7 | 0.7 | 0.0 | typed array | unspecified < createBuffer < (anonymous) | 77 |
| 0.7 | 0.0 | 0.0 | other | runCommands < playPieces < play | 131 |
| 0.7 | 0.0 | 0.0 | other | moduleEvaluation < moduleEvaluation | 499 |
| 0.7 | 0.7 | 0.0 | butterfly | set < compressedTexImage < (anonymous) | 45 |
| 0.7 | 0.6 | 0.0 | Uint8Array | upload < send < uploadRows | 45 |
| 0.7 | 0.0 | 0.2 | array | filter < beginRenderPass < beginPass | 44 |
| 0.7 | 0.0 | 0.0 | butterfly | get < setBindings < submit | 28 |
| 0.7 | 0.0 | 0.1 | array | map < beginRenderPass < beginPass | 43 |
| 0.6 | 0.5 | 0.0 | object | follow < told < upload | 42 |
| 0.6 | 0.0 | 0.6 | function | effect | 348 |
| 0.6 | 0.0 | 0.2 | object | beginRenderPass < beginPass < beginPass | 41 |
| 0.6 | 0.6 | 0.0 | object | unspecified < compressedTexImage < (anonymous) | 39 |
| 0.6 | 0.0 | 0.0 | object | newDraw < record < drawArraysNumbered | 39 |
| 0.6 | 0.5 | 0.0 | function | uploadBlockLevel < uploadDirty < textureFor | 38 |
| 0.6 | 0.0 | 0.0 | array | moduleEvaluation < moduleEvaluation < requestImportModule | 45 |
| 0.6 | 0.0 | 0.3 | butterfly | get < setBindings < bindGroup | 7 |
| 0.6 | 0.0 | 0.0 | butterfly | moduleEvaluation < moduleEvaluation < requestImportModule | 38 |
| 0.6 | 0.6 | 0.0 | butterfly | keptBlocks < uploadedBlocks < compressedTexImage | 36 |
| 0.5 | 0.0 | 0.0 | string | link < link < requestImportModule | 1146 |
| 0.5 | 0.5 | 0.0 | iterator | installCopy < textureFor < uploadGiven | 36 |
| 0.5 | 0.5 | 0.0 | butterfly | compressedTexImage < glCompressedTexImage2DARB < (anonymous) | 35 |
| 0.5 | 0.5 | 0.0 | object | upload < uploadRows < (anonymous) | 35 |
| 0.5 | 0.2 | 0.1 | promise | sleptAsync < waitForAsync < goOn | 35 |
| 0.5 | 0.0 | 0.0 | function | moduleEvaluation < moduleEvaluation | 132 |
| 0.5 | 0.5 | 0.0 | function | callProcedure | 290 |
| 0.5 | 0.1 | 0.1 | other | submit < play < play | 203 |
| 0.5 | 0.0 | 0.0 | typed array | run < unspecified < told | 110 |
| 0.5 | 0.0 | 0.2 | array | record < read < read | 34 |
| 0.5 | 0.4 | 0.0 | scope | imageRows < readPixels < texImage | 35 |
| 0.5 | 0.5 | 0.0 | object | upload < upload < uploadRows | 33 |
| 0.5 | 0.5 | 0.0 | butterfly | set < texImage < glTexImage2D | 34 |
| 0.5 | 0.0 | 0.0 | Uint8Array | (not yet compiled: llint_call_javascript) | 27 |
| 0.5 | 0.1 | 0.1 | scope | sleepOver | 32 |
| 0.5 | 0.4 | 0.0 | array | texImage < glTexImage2D < (anonymous) | 32 |
| 0.5 | 0.0 | 0.1 | object | get < get < setBindings | 31 |
| 0.5 | 0.0 | 0.1 | other | beginRenderPass < beginPass < beginPass | 41 |
| 0.5 | 0.0 | 0.1 | object | get < setBindings < bindGroup | 31 |
| 0.5 | 0.4 | 0.0 | object | ownedBuffer < createBuffer < (anonymous) | 31 |
| 0.5 | 0.0 | 0.0 | object | createDynamicBuffer < createDynamicBuffer < (anonymous) | 31 |
| 0.5 | 0.0 | 0.1 | scope | get < setBindings < bindGroup | 30 |
| 0.5 | 0.0 | 0.2 | object | (anonymous) < submit < presentFrame | 30 |
| 0.5 | 0.3 | 0.0 | string | object < createBuffer < (anonymous) | 30 |
| 0.4 | 0.0 | 0.1 | butterfly | hold < (anonymous) | 30 |
| 0.4 | 0.0 | 0.4 | object | unspecified < setBindings < bindGroup | 29 |
| 0.4 | 0.4 | 0.0 | object | Level < texImage < glTexImage2D | 29 |
| 0.4 | 0.4 | 0.0 | butterfly | weigh < follow < told | 9 |

## When the room for machine code is full

Read in WebKitGTK 2.52.6 and tried there, 2026-12-31. A compile may take three quarters of the room an engine
reserves once for all of a process, JavaScript and wasm alike. Past that it is refused, and the refusal is kept:
a wasm function the first compiler (BBQ) has no room for stays in the interpreter (IPInt) for good
(`CompilationStatus::Failed`), and one the second (OMG) has none for stays with the first's code, as its state is
left at `StartCompilation`. Neither is tried again when there is room; a new module begins anew.

| Doom 3's demo, 200 s, 512 MB, one executor, one run each | the usual room | 128 MB |
| --- | --- | --- |
| machine code at the end | 133 MB | 83 MB |
| an instruction in play | 2.55 ns | 8.15 ns |
| frames a second in play | 17.2 | 2.4 |
| wasm held, play from | 29.1 MB, 68 s | 28.7 MB, 71 s |

The same code by who compiled it, the stand's workloads there, millions of guest instructions a second: IPInt 21 to
76, BBQ 240 to 1510, OMG 710 to 4710. So one instruction in twenty left to IPInt halves the pace.

OMG is asked for after 50,000 counts of a function, an entry 15 and a turn of a loop 1, and begun within 0.1 s of it:
its queue held 0 to 11 functions through a load (4362 asked). From BBQ to OMG was 7 to 48 s at the median, and 3395 of
8386 functions never came to it. Machine code made in 170 s: BBQ 79 MB, OMG 32, JavaScript's Baseline 23, DFG 12, FTL 5.

So the last of the room goes to what runs most (`codeRoom`, cork's `hot_starts.rs`): past 84 % of it, a start is
to be hot 4 times as often at 92 %, 29 at 97. It was from half of it on first, as in the table below. What the engine was given and has not collected is
counted for all executors and processes of the run. In the room of 128 MB, two runs an arm by turns:

| Doom 3's demo, 190 s, 512 MB, one executor | none | `codeRoom` 23 MB |
| --- | --- | --- |
| frames a second in play | 2.5 2.5 | 4.1 3.9 |
| an instruction in slices translated | 8.59 9.22 ns | 2.78 2.93 ns |
| wasm held at the end | 27.2 26.0 MB | 14.8 15.5 MB |
| play from | 71 66 s | 68 67 s |

That was decided in JavaScript. Decided by the interpreter, with a region made anew for its calls once and nothing
made anew in the last fifth of the room: 4.4, 4.8 and 4.9 frames a second, play from 69, 71 and 68 s, where none gave 2.2.

In the usual room, one run an arm: 20.8 frames a second with none, 19.8 with 80 MB; play from 67 and 70 s.

### How much machine code a module makes

`tools/translator/jsc-warm.mjs`, jsc 2.52.6 on x64, 2027-01-01: 792 modules of Doom 3's regions, 9.2 MB of wasm,
each region called on a memory of zeros; bytes of machine code a byte of wasm.

| the modules | |
| --- | --- |
| made, none called | 0.1 |
| called 221 times: BBQ's | 2.5 |
| called 10,221 times: OMG's, and BBQ's let go of | 1.8 |
| the same, with one more thread asleep since before | 4.14 |

BBQ's code stays once OMG's is there until every heap of the process has collected (below). So what matters is who
sleeps: the same with 400 of the modules, one thread beside the shell's own.

| the other thread | BBQ's | warm | after a full collection of the shell's heap |
| --- | --- | --- | --- |
| none | 2.55 | 2.15 | 1.81 |
| asleep, never had wasm | 2.54 | 4.18 | 4.18 |
| asleep, has another module | 2.54 | 4.17 | 4.17 |
| begun between the two compiles | 2.54 | 4.18 | 4.18 |
| begun after both | 2.54 | 2.13 | 1.79 |
| collects by itself now and then | 2.57 | 2.20 | 1.81 |
| asleep, ended after both | 2.57 | 4.19 | 4.19, and 1.79 as it ended |

So any heap alive as the code is replaced keeps it, and a thread's end gives it back at once. A thread that has the same
module was not tried. A page cannot be ended, and in a game several heaps collect no more once it plays, as
our code makes them nothing to collect: the code is reckoned as if none were ever given back.

Doom 3's demo there by kinds, `webkit-holds.mjs`, one run, MB: at 110 s BBQ 66.5, OMG 26.2, JavaScript 32; at 300 s
68.0, 30.4, 33; at 600 s 61.0, 27.7, 33.5; at 640 BBQ 43.9.

### How the default was reached

The room is bytes of machine code, reckoned of each module's wasm (`code_room.rs`): 2.5 a byte as it is made, rising
evenly to 4.15 over 200 G instructions of its executor. JavaScriptCore's default is 288 MB: the 336 of ARM64 less 48
for JavaScript. So a load has room for 115 MB of wasm, and what runs on for 69. Past 84 % of it, what does not run is
let go sooner too: after `coldMs` over the root of how much hotter a start is to be.

A bound of wasm bytes came first. On a Mac, The Sims 2 in its house, 2027-01-01, one run each: 75 MB with the curve
from half of it on, ten minutes, 10.6 frames a second in the first five, machine code 287 MB at the most; 82 MB, 14.6 and
303, and twenty minutes of it 269, 291, 330 and 330 MB at 5, 10, 15 and 20 minutes, with some 70 MB of wasm alive all the
while; 88 MB, the house open in 59 to 62 s for 95, and in the eighth minute 353 MB and 4 to 7 frames a second. With none, 349 MB in the
twelfth, and stops of 4 to 12 s. So what grew was not the wasm but what the engine made of it: 2.5 to 4.15 a byte
and 45 MB of JavaScript are those four numbers or more (`code-reckoning.test.js`). The rule by machine code stood
twenty minutes of it: 17 frames a second, the house open in 75 s, 279, 319, 311, 318 and 325 MB a few minutes apart. At
the end it reckoned 247 MB of wasm's where the process had 325 of all code: 78 for JavaScript and the rest, not 48.

## What lets go of code, and when Safari throws all of it away

Read in WebKitGTK 2.52.6 and in WebKit's main of 2026-12-31, but for what is said to be measured.

**Wasm a better compile replaced goes by a collection alone.** As OMG takes over from BBQ, the old code is
handed to every heap of the process, the page's and each worker's, whether it ever ran there or not
(`Callee::reportToVMsForDestruction`). A heap lets go of it as a collection of its own, a small one too, finds it
on no stack (`~ConservativeRoots`), or as the heap itself ends. So it is there till every heap has collected
since. Waking a thread, or having it leave wasm, does nothing.

Measured, `webkit.mjs --gc`, Doom 3's demo, one run of 302 s in play from about 87: the five heaps collected
last at 69, 66, 62, 25 and 2 s. None did in play, as we make next to no garbage there. The heap that stood
since the second second alone keeps all that was replaced after it, so closing idle workers frees nothing
while one such heap is left.

**The room.** On ARM64 it is 512 MB, an eighth of it for jump islands, and a quarter of the rest is not for
optional compiles: 336 MB.

**Past 1.5 GB Safari on a Mac drops all compiled JavaScript every 30 s.** Its process looks at its own footprint
each 30 s, and from half of 3 GB on (`MemoryUsagePolicy::Strict`) each heap forgets the code of all its functions
(`Heap::deleteAllCodeBlocks`). Wasm stays. What runs again is compiled again, and the old code, with its tables, waits
for a full collection.

**That collection is only asked for.** On iOS a worker collects there and then; on a Mac it moves a timer nearer
(`reportAbandonedObjectGraph`): the length of the last full collection over 0.0003125 of a second for each MB it
hopes to free, which is what was made since, and a tenth of the heap for each time asked, by the share the last full
collection freed. One that freed a tenth of a heap of 50 MB in 0.1 s puts the next minutes away; one that freed
nothing, never. A collection by what was allocated does not come either: of compiled code the heap is told
the instructions and not the tables beside them, which are the larger part, and we allocate little.
So whether a run holds one generation of our functions or ten is how its last full collection of the load went.
That this is what differs between two runs on a Mac is not measured.

### Tried: the drop made by hand

The same drop, asked for by gdb in WebKitGTK (`MemoryPressureHandler::triggerMemoryPressureEvent`) while Doom 3's
demo played: 2026-12-31, one run of 420 s, a bottle of 1024 MB, one executor, a build with names, the system's malloc.
`webkit-functions.mjs` before it, and 67 s after. Bytes are of the records a function has, an underestimate, and
leave out machine code; a third of a megabyte or more told of one function is likelier read wrong, 7 to 10 MB in all.

| by part | before, functions | MB | in play again | MB | not again |
| --- | ---: | ---: | ---: | ---: | ---: |
| graphics | 1511 | 27.8 | 1001 | 18.0 | 518 |
| Cellar | 1127 | 11.9 | 662 | 4.4 | 467 |
| cork | 716 | 9.1 | 605 | 3.5 | 115 |
| no file found | 949 | 9.0 | 491 | 3.8 | 474 |
| win32 | 588 | 6.5 | 144 | 0.8 | 445 |
| cpu | 237 | 4.6 | 142 | 2.4 | 95 |
| kernel | 157 | 2.3 | 124 | 2.8 | 37 |
| all | 6189 | 79.0 | 3508 | 39.1 | 2612 |

So a generation in play is half of the one the load leaves, and the graphics' OpenGL is nearly half of that. The rows
of `all` hold smaller parts too. `in play again` counts functions first met after the drop as well; `not again` is
those of before that did not come back. Here the engine's thread collected in the
second of three drops of the four (at 181, 248 and 300 s), so generations did not pile up: whether they do is the timer's, as above.

What a drop costs in frames, ten seconds at a time: 281 to 293 before; 235 in the ten after the first, 210 and 176
after the third and the fourth. gdb stops the tab too, for a second or less, so some of it is its own.
