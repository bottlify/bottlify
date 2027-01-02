/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The translation store keeps a region's module under `CACHE_VERSION`, and a
 * store written by an older emitter answers a newer one's lookups unless the
 * version moved -- by hand, which is easy to forget. This test is the reminder:
 * it emits a fixed set of regions (the benchmark's programs, integer, x87, SSE
 * and a switch table) under fixed host features and holds the bytes' digest to
 * the one recorded for the current version. A change to what the emitter emits
 * fails it until the version is bumped and the new digest recorded beside it;
 * a past version's digest never changes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { formRegion } from '../region.js';
import { regionModule } from '../region-module.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { emitRegion } from '../emit/region.js';
import { finishModule, prepareModule } from '../emit/module.js';
import { ownLayout, sharedLayout } from './layout.js';
import { CACHE_VERSION } from './cache.js';

/** The digest of the emitted set, by the cache version that emitted it. */
const EMITTED = {
    40: 'e17f16d74ecb4c98',
    41: 'c5230bdf119b527f',
    42: 'c5230bdf119b527f',
    44: '554b022d79a6d89f',
    45: '6484cc2a873ec56d',
    46: 'ab4be65a98ba9a5d',
    47: 'cafc8d6a7e3bb1dd',
    48: 'be8866386ec313a4',
    49: 'be8866386ec313a4',
    50: '9e0716ca01235740',
    51: '9e0716ca01235740',
    52: 'd1714e6d24c522cf',
    53: 'faa5e86638c6dcb1',
    54: '2a2fbc91848b4ca1',
    55: 'b1ac01abec5c15b8',
    56: 'b1ac01abec5c15b8',
    57: 'b1ac01abec5c15b8',
    58: 'b1ac01abec5c15b8',
    59: 'd6b1da6aa1900443',
    60: 'd6b1da6aa1900443',
    61: 'd6b1da6aa1900443',
    62: 'd6b1da6aa1900443',
    63: 'ef74597e733cadf8',
    64: '084c229541bf949f',
    65: '084c229541bf949f',
    66: '61248f6d7d176c75',
    67: '7e7d1e43509cf689',
    68: '8a43dbe66f04a042',
    69: '4b9bb89828ba6a0d',
    70: 'f4fb69e60a252195',
    71: 'c7182f7bf6fe0988',
    72: 'c7182f7bf6fe0988',
    73: 'b695d86ae96d0bc1',
    74: '30cdac2e6a80e999',
    75: '7515af9494d3d745',
    76: 'ec959179598ea60a',
    77: '30cdac2e6a80e999',
    78: '8c7265661448be1f',
    79: '9ebdc6fde6aeba97',
    80: '9ebdc6fde6aeba97',
    81: '501cc728d19eb39b',
    82: 'c151fd95bf630b39',
    83: '0c64d49d49b14315',
    84: '42f0f2f5d3d51fbe',
    85: 'bbc86e076a900b9f',
    86: 'eb6cfc99e139de77',
    87: '920c8f09ff12fb1b',
    88: '9fbd07aebb029be4',
    89: '92cab94d459b71f1',
    90: '92cab94d459b71f1',
    91: '45c665fef42076be',
    92: '18c624d5b1dedc26',
    93: 'c20886250a565df9',
    94: '2ebe93273ec924dd',
    95: '8ccfab65b1fe8ee0',
    96: '2d93d78aa3f4461b',
    97: '2d93d78aa3f4461b',
    98: '930ad71a5c370912',
    99: 'b502a528beab61b1',
    100: 'b502a528beab61b1',
    101: 'b502a528beab61b1',
    102: 'b502a528beab61b1',
    103: 'b502a528beab61b1',
    104: '774d6a5315dfa3d8',
    105: '774d6a5315dfa3d8',
    106: '774d6a5315dfa3d8',
    107: '774d6a5315dfa3d8',
    108: '774d6a5315dfa3d8',
    109: '774d6a5315dfa3d8',
    110: '774d6a5315dfa3d8',
    111: '774d6a5315dfa3d8',
    112: '6d8c8bb662514d78',
    113: '8cc24535f1f9876a',
    114: 'e4f559ea29955300',
    115: '0097b65a2e8adedd',
    116: '37d0f4ea7b1bd167',
    117: '37d0f4ea7b1bd167',
    118: '79c660aa3e6d877c',
    119: '660a774c16776f5d',
    120: '99056538bc6f8d3a',
    121: '1e8eb545a1c4160b',
    122: 'f02b60b4c5039b44',
    123: '1d137d09c71739e4',
    124: 'fd1ffaf5511f5f9b',
    125: '187e0d1393bb7a19',
    126: '0d361513b22b2434',
    127: '1c99df7486765689',
    128: '619d106ddceb1e30',
    129: '81f253700daacd86',
    130: '0ac9c83831291b76',
    131: '3b7e5f4adab3218a',
    132: 'e40cc79ac1ee68cc',
    133: 'e40cc79ac1ee68cc',
    134: 'e67c503e46de4a04',
    135: '180dd5b5a6ee4c3c',
    136: '70a44ff59debe3e2',
    137: 'b001336f2c642699',
    138: 'adee9637a067da7d',
    139: 'adee9637a067da7d',
    140: 'adee9637a067da7d',
    141: 'adee9637a067da7d',
    142: 'adee9637a067da7d',
    143: 'adee9637a067da7d',
    144: 'adee9637a067da7d',
    145: 'adee9637a067da7d',
    146: 'adee9637a067da7d',
    147: 'ef1d070d764208d6',
    148: '91f4649ece9f6f8b',
    149: 'f990e70f1858c23f',
    150: 'f990e70f1858c23f',
    151: 'f990e70f1858c23f',
    152: 'dd4e0c4c72b1d6af',
    153: 'dd4e0c4c72b1d6af',
    154: 'd1b9411be9a7f2a4',
    155: 'eb7953cd0bceec4d',
    156: '838395c55708bfd2',
    157: '838395c55708bfd2',
    158: '838395c55708bfd2',
    159: '838395c55708bfd2',
    160: '838395c55708bfd2',
    161: '838395c55708bfd2',
    162: '838395c55708bfd2',
    163: '838395c55708bfd2',
    164: 'bc0029bcb0842fa4',
    165: 'bc0029bcb0842fa4',
    166: 'bc0029bcb0842fa4',
    167: 'bc0029bcb0842fa4',
    168: 'bc0029bcb0842fa4',
    169: 'bc0029bcb0842fa4',
    170: 'bc0029bcb0842fa4',
    171: 'bc0029bcb0842fa4',
    172: 'bc0029bcb0842fa4',
    // The same code: 173 is for a wide window's (the resume's block test, far exits).
    173: 'bc0029bcb0842fa4',
    // The same code: 174 is for a wide window's (its lane accesses as they are where the
    // engine reads them past 4 GiB, `wideLanes`).
    174: 'bc0029bcb0842fa4',
    // rdtsc's import answers a double, truncated in the region: no BigInt a read.
    175: 'e8b7c430989bf65f',
    // The same code: 176 is for a wide window's (its modules import the RAM, `wideRam`).
    176: 'e8b7c430989bf65f',
    // Each region's function marks its entry entered (`Tables.USED`): a run's store keeps
    // only the regions it made and entered.
    177: '32b496aa781ac959',
    178: 'b779f2b73ae026aa',
    179: '641b52fb4058746a',
    180: 'c76b7524c72834da',
    181: '7e23ee3563f9a80e',
    182: 'd306c15f0258f7ff',
    183: 'be54cd4b343c12ca',
    184: '2693dd47f3f8b9d0',
    185: '8167aad40abad05d',
    186: '8b489b5e68ebf995',
    // Each region's function marks its module entered (`entered`), whoever enters it.
    187: 'c9454adaff9607ca',
    // The shared layout keeps the interrupt word: the process's own executor runs it too.
    188: 'b4311435203ac2fe',
    189: 'b4311435203ac2fe',
    190: 'fcad0097bd257155',
    191: 'fcad0097bd257155',
    // The same code: 192 is for a process's range made at 0 and moved as it is loaded
    // (`placedLayout`).
    192: 'fcad0097bd257155',
    // A loop that only reads is cleared by its window test no further than a frame.
    193: 'bca6c16def9e51e2',
    // A loop that only reads tests its window again where the turns it cleared are spent.
    194: 'cf2f97b64490d11f',
    // A frame entry's delta is the entry less Cellar's bits (`deltaOf`), not less 3.
    195: '367c90dbfe7757a0',
    // A frame paged out or trimmed faults at its access, for the host to fault it in.
    196: 'f3d1b640b6021d11',
    // The same code: 197 is for a process's range, whose place its instance is given.
    197: 'f3d1b640b6021d11',
    // The same code: 198 is for a process's range carried as a region's last parameter.
    198: 'f3d1b640b6021d11',
    // The same code: 199 is for a 64-bit space past 4 GiB through the frame table, and an
    // x87 operand's NaN test read where its frame puts it.
    199: 'f3d1b640b6021d11',
    // The same code: 200 is for a space's access whose page and frame are found by its
    // whole address alone, and a planned or loose stack access by its low half.
    200: 'f3d1b640b6021d11',
    // The same code: 201 is for a memory64's i64 accesses and 8-byte entries, and a
    // RIP-relative window of a code block past 4 GiB taken at its place in the space.
    201: 'f3d1b640b6021d11',
    // A bulk copy's or a helper's frame delta the entry less its low 16 bits, not two.
    202: '8af9d8fc82899bb4',
    // A window or a global in a frame with a closed page tests its pages, not leaves.
    203: '3f3c8f607ae7b1e2',
    // A call's depth limit read from the thread's state, not compiled in.
    204: '37af6f7ec366be59',
    // A window in a frame with a closed page keeps the page it found open while it stays there.
    205: 'cfc1cbcdacb92f7d',
    // Stack joins share the offsets proven at entry and when a call returns.
    206: 'aa90df2dbf52dbe6',
    // A frame miss at a function's entry finds the block entered by one table for both checks.
    207: '383d90d7a0a6d63d',
    // An access's rare frame exits one inline test and a call of the shared `frameHit`.
    208: '09db0ded8b6e1bbd',
    // Only an access's page test is hinted unlikely, and none inside another guard.
    209: 'f1e94e58711f22f6',
    // Fewer bytes: a set read back is a tee, dead add/sub flags unrecorded, a miss's
    // block distances packed four to an i64.
    210: '788980f4b6d29e1f',
    // A linked call's slow way one function a module; ways out of one code share a tail.
    211: '5cefe6d062df4ae9',
    // The same code: a record's summary lies apart from its header (`summaryOfShape`).
    212: '5cefe6d062df4ae9',
    // Long mode's shared epilogue stores what the parameters do not carry once, and
    // its `ret` to a call goes through it; a trap reloads the state once.
    213: '39b17a88817147a4',
    // A quadword shift through memory by 32 to 63 is planned as a store (it was taken
    // mod 32 there, as no instruction); the digest's code has none.
    214: '39b17a88817147a4',
    215: '15fbcd2528646ad3',
    216: '249fed6548748b71',
    217: '249fed6548748b71',
    // A window that ends before a flagged next page no longer calls its helper.
    218: '367100458d61440c',
    // A bulk run takes its frame's entry once: away it goes an element at a time.
    219: 'b6af2a5ceb76e086',
    // Where a guest call left esp is compared with the stack's bounds the function holds.
    220: 'd1328024ab0c8ae0',
    // An access whose frame entry has CHECK or SEAM leaves by inline tests, no call.
    221: 'f3b3851a0b4bf910',
    // The same code as 221: a region's record holds its summary as words.
    226: 'f3b3851a0b4bf910',
    // An access over a frame's end leaves only where the frame has a seam.
    229: '253fdf3112b87e32',
    // A loop of more than 32 blocks takes the dispatch: the digest's code has none.
    231: '253fdf3112b87e32',
    // A region kept held by a window tests each access by itself.
    232: 'e9dd876dd714ad18',
    // A switch's base read from a register leads near its jump.
    234: 'e9dd876dd714ad18',
    // rdtsc's import takes what is left of the budget.
    237: '32ad4a21a523d4d4',
    // The same code: an x87 operand's page is tested before the stack is.
    238: '32ad4a21a523d4d4',
    // A region marks its entered byte beside the marks of earlier windows (`entered.js`).
    239: '6498a879e6ae2951',
    // Flat over a run, reads off one register share a look at its ends: the digest has none.
    240: '6498a879e6ae2951',
    // And reads off a loose stack at none.
    241: '6498a879e6ae2951',
    // A loop with an entry test in it goes two turns a wasm turn as any other.
    242: '4a692567d6edda63',
    // A 32-bit rep counts one and looks at no budget.
    243: 'be780e0c884622fb',
    // A block charges the count its likeliest way in brings, at a join too.
    244: '3ad3675554ade839',
    // A low byte lies apart from its register until that is read whole.
    245: '3bc9f5553c0086e2',
    // Long mode's switch over a loaded entry is picked by its index.
    246: '4ba3de46c4c4c705',
    // An rdtsc's count is read from the state page, not given back by the host's import.
    247: 'fc6780efa43fa15e',
    // Flat over a run, esp is held to what the run's memory reaches where it is moved anywhere.
    248: '8487526cc1fffbc1',
    // Flat code over a run names its region as it leaves, and at 64 bits there is such code; the
    // digest has a module of each from here on.
    249: '9597e911469cae36',
    // An executor past the first lays out its own tables alone, so every table lies elsewhere.
    250: '48bd1fc05cc85f2b',
    // An offset of a quadword is a whole address, where its high half was left out.
    251: '0a186d2b393666dd',
    // Flat over a run, reads at the code's own addresses are looked at once, at the entry.
    252: 'cebaf8027ae84ae1',
    // A copy that overlaps itself is told by its places in memory where the frame table is read.
    253: '48c171526a267de9',
    // A POPF looks whether the word it pops sets TF, and leaves to the interpreter if so.
    259: 'c8a117020b7027e0',
    // At the frame table, a frame whose one bit is SEAM is asked only whether the bytes cross it.
    261: '7c0b93d7eff5d06f',
    // A guest call and its return are one function a module.
    262: '5d26601d9c1d294b',
    // The transfer leaves with the budget spent.
    263: '6de59ac9ff3a262a',
    // A block of code has slots of its own in the entry hash, and a search leaves a full one.
    264: 'dcbcef466f614463',
    // pextrd and pinsrd with REX.W move the quadword; a string compare's memory lies anywhere.
    265: 'ed0991df20445a24',
    // fsin, fcos, fsincos, fptan, fpatan and f2xm1 answer a NaN themselves; 266 was that alone.
    266: 'dcbcef466f614463',
    267: 'a669976ef6b0f677',
    // A signalling NaN and what is invalid raise IE in every x87 function.
    268: 'bf105dc32355ee89',
    // A function declares a v128 local only where its code names one.
    269: 'a5c8b2fe1475b8a6',
    // A register one block takes off esp is looked at where a later one is entered: none here.
    273: '7c0b93d7eff5d06f',
    // The two together: 269's code, with 273's look.
    274: 'a5c8b2fe1475b8a6',
    // At 64 bits a block tests a pointer's alignment once; flat, accesses off one sum of registers
    // take their displacement in the instruction.
    275: '9aa13d57947d0bd1',
    // A module imports the functions it calls and no other.
    276: '77859eddab2783c2',
    // Flat code holds esp to its thread's stack where it moves it, not to the run.
    277: '176ceb2f97bee55d',
    // A `ret` past the code's 4 GiB is the instruction's rare case, not one that leaves first.
    278: '1435940af8cae515',
    // A dispatch's table has the labels its function is entered with.
    279: '37e2b10f0d621dab',
    // A dispatch no jump goes back to is a block, not a loop.
    280: '7eca19c25e167776',
    // An if of a branch alone is a br_if.
    283: '2e6d50784a96c30b',
    // A region's function reads each place its instance is given once.
    291: '684d6296a525ccd1',
    // A label a function is not entered with stops the run.
    292: '30bbc5fa4c71d21b',
    293: '1435940af8cae515',
    // By the frame table a region takes its frames to have no closed page, and leaves at one.
    294: '0c888749317b2062',
    // Those of 279 to 292 over 294.
    296: '7a90acd63f2a3118',
    // A way out in a loop within one instruction stores what the loop writes past it too.
    295: 'ec8951d75f111aae',
    // Those of 295 and 296.
    297: 'fc6898a9e7c6c654',
    290: 'aa03cfbad8d46e58',
    // Those of 290 and 297.
    300: '33c0b4116ae1d266',
    // A double loaded into the x87 that no operation takes is made quiet.
    302: '33c0b4116ae1d266',
    // A region's copies look at the x87 top before they go back into it.
    311: '4f9a2de6d64d4681',
    // A way out in a loop stores the vector registers the loop writes after it.
    312: '2daa6d8ea17b927b',
    // A string compare's answer in ecx is a register written; a pushad moves the stack window.
    313: '56f17f80f68cc7ee',
    // Each copy of a loop's body tests its vectors' alignment; a predicted call meets a copy.
    314: 'd9345f0919701747',
    // An import's slot and a switch's table are looked at in flat code; none is in these images.
    315: 'd9345f0919701747',
    // The undo ring gone from an executor's tables: the entry hash lies 96 KiB lower.
    316: '914ac07cfc851ed5',
    // A jump with an operand-size prefix goes to 16 bits, one short told for it among these.
    317: '87a26be657c8d820',
    // A loop's vectors looked at ahead of it (`Stream.align`).
    318: '280ac082396038ff',
    // A function's locals numbered by how often it names them, those it never does left out.
    319: '3b59afe641104cbb',
    // A loop that only reads asks for a megabyte of the run at a time: none of these has one.
    320: '3b59afe641104cbb',
    321: 'ee1090b0b400769c',
    322: '5ca1d1f88fe25acd',
    323: 'a7d5fef843d1953e',
    // `cmpxchg16b` writes registers it does not name, which the Rust did not say: none of these has
    // one. It was made beside 321 to 323, without them.
    324: '3b59afe641104cbb',
    325: 'a7d5fef843d1953e',
    326: 'f870ea46d02544e5',
    // A product, or a sum, of singles that a sum takes next is not tested by itself.
    327: 'e1a97a900adbcf24',
    // A long mode's loop is tested once for its turns whatever a count beside its streams does.
    328: '20d9ee24edef0b9e',
    // A quadword on the x87 stack is exact across regions and exchanges; none of these has one.
    329: '20d9ee24edef0b9e',
    // A divide whose dividend was widened anywhere before it in the block is in 32 bits.
    330: '66e825eb2905098c',
    // A region's copies look at the x87 top before they go back into it.
    310: '80fb331187bcee88',
};

/** Features fixed rather than probed, so every host emits the same bytes. */
const FEATURES = { simd: true, tailCalls: true, defaultNaNNegative: false };
const IMAGES = new URL('../../bench/micro/images/', import.meta.url);
const BASE = 0x401000;
const ENTRIES = [0x401000, 0x401010];

/** Every region of the set, emitted in turn, into one digest. */
function digest(){
    const hash = createHash('sha256');
    const layout = ownLayout({ ramSize: 16 << 20 });
    for (const name of readdirSync(IMAGES).filter(file=>file.endsWith('.bin')).sort())
    {
        const image = readFileSync(new URL(name, IMAGES));
        const read = (/** @type {number} */ address)=>image[address - BASE] ?? 0;
        // Both ways a store through esp is translated (`looseStacks`).
        for (const [entry, looseStacks] of ENTRIES.flatMap(at=>[
            /** @type {const} */ ([at, false]), /** @type {const} */ ([at, true])]))
        {
            const region = formRegion(read, entry, {});
            const m = new ModuleBuilder();
            const context = prepareModule(m, layout, FEATURES, {}, { hash: true,
                trapPort: 0xb077, resume: true, callReturn: true, looseStacks });
            const translation = emitRegion(context, region, { entryTop: 0, checked: false });
            finishModule(context, [translation.functionIndex]);
            m.exportFunction('region', translation.functionIndex);
            hash.update(`${name}:${entry.toString(16)}:${looseStacks ? 's:' : ''}`)
                .update(m.toBytes());
        }
    }
    // An indirect call predicted to two callees and sampled past them (`callTargets`,
    // `profileCalls`), which no region of the images is: mov ecx, 16; L: mov eax, ecx;
    // and eax, 15; call [0x1100 + eax*4]; dec ecx; jnz L; hlt; F: add edx, 1; ret;
    // G: add edx, 3; ret.
    const code = [0xb9, 16, 0, 0, 0, 0x89, 0xc8, 0x83, 0xe0, 0x0f, 0xff, 0x14, 0x85, 0, 0x11, 0, 0,
        0x49, 0x75, 0xf1, 0xf4, 0x83, 0xc2, 0x01, 0xc3, 0x83, 0xc2, 0x03, 0xc3];
    const region = formRegion(address=>code[address - 0x1000] ?? 0, 0x1000,
        { callTargets: new Map([[0x100a, [0x1015, 0x1019]]]) });
    const m = new ModuleBuilder();
    const context = prepareModule(m, layout, FEATURES, {}, { hash: true, trapPort: 0xb077,
        resume: true, callReturn: true, profileCalls: true });
    const translation = emitRegion(context, region, { entryTop: 0, checked: false });
    finishModule(context, [translation.functionIndex]);
    m.exportFunction('region', translation.functionIndex);
    hash.update('predicted:').update(m.toBytes());
    // A call into the host from inside a region (`out dx, eax` to the trap port), the integer
    // registers alone and with x87 ones live: what the handler's answer does to the run --
    // EIP moved, the turn ended -- is emitted after the call. mov ebx, 1; mov dx, 0xb077;
    // mov eax, 7; out dx, eax; inc ebx; hlt, then the same after an fld1. And the strings:
    // rep stosd; rep movsd; repne scasb; repe cmpsb; rep lodsb; hlt.
    const trapped = [0xbb, 1, 0, 0, 0, 0x66, 0xba, 0x77, 0xb0, 0xb8, 7, 0, 0, 0, 0xef, 0x43, 0xf4];
    for (const [name, bytes] of /** @type {const} */ ([['trap', trapped],
        ['trap x87', [0xd9, 0xe8, ...trapped]],
        ['counter', [0x0f, 0x31, 0xf4]],                        // rdtsc; hlt
        ['short', [0x40, 0x66, 0x75, 0xfd, 0xf4]], // L: inc eax; jnz L cut to 16 bits; hlt
        ['strings', [0xf3, 0xab, 0xf3, 0xa5, 0xf2, 0xae, 0xf3, 0xa6, 0xf3, 0xac, 0xf4]]]))
    {
        const call = formRegion(address=>bytes[address - 0x1000] ?? 0, 0x1000, {});
        const calls = new ModuleBuilder();
        const callsContext = prepareModule(calls, layout, FEATURES, {}, { hash: true,
            trapPort: 0xb077, resume: true, callReturn: true });
        const atCall = emitRegion(callsContext, call, { entryTop: 0, checked: false });
        finishModule(callsContext, [atCall.functionIndex]);
        calls.exportFunction('region', atCall.functionIndex);
        hash.update(`${name}:`).update(calls.toBytes());
    }
    // Long mode's switch whose index its load writes over (`SwitchTable.before`):
    // lea rdx, [rip + 0x19]; and ecx, 1; movsxd rcx, [rdx + rcx*4]; add rcx, rdx; jmp rcx;
    // two cases: inc eax; hlt; and the table at 0x1020.
    hash.update('switch64:').update(regionModule({ at: 0x1000, bits: 64, hostFeatures: FEATURES,
        code: [0x48, 0x8d, 0x15, 0x19, 0, 0, 0, 0x83, 0xe1, 0x01, 0x48, 0x63, 0x0c, 0x8a, 0x48,
            0x01, 0xd1, 0xff, 0xe1, 0xff, 0xc0, 0xf4, 0xff, 0xc0, 0xf4, 0, 0, 0, 0, 0, 0, 0,
            0xf3, 0xff, 0xff, 0xff, 0xf6, 0xff, 0xff, 0xff] }).wasm);
    // A direct call to an import thunk, formed as the call through its slot (`thunkCall`):
    // call 0x1010; hlt; at 0x1010 jmp [0x1100], whose slot names 0x1200: mov eax, [ecx+8]; ret.
    // Formed in from the slot, and with a callee too large to form in, as a wasm call.
    const thunked = new Uint8Array(0x300);
    thunked.set([0xe8, 0x0b, 0, 0, 0, 0xf4], 0);
    thunked.set([0xff, 0x25, 0x00, 0x11, 0, 0], 0x10);
    thunked.set([0x00, 0x12, 0, 0], 0x100);
    thunked.set([0x8b, 0x41, 0x08, 0xc3], 0x200);
    for (const [name, leafBlocks] of /** @type {const} */ ([['thunk', 16], ['thunk apart', 0]]))
    {
        const call = formRegion(address=>thunked[address - 0x1000] ?? 0, 0x1000, { leafBlocks });
        const calls = new ModuleBuilder();
        const callsContext = prepareModule(calls, layout, FEATURES, {}, { hash: true,
            trapPort: 0xb077, resume: true, callReturn: true });
        const atCall = emitRegion(callsContext, call, { entryTop: 0, checked: false });
        finishModule(callsContext, [atCall.functionIndex]);
        calls.exportFunction('region', atCall.functionIndex);
        hash.update(`${name}:`).update(calls.toBytes());
    }
    // Single precision computed on floats (`floatSingles`): fmath's loop of sums of products,
    // and game's loop of distances entered with two floats held, whose code after an
    // indirect call tests the stack it needs.
    for (const [name, entry, entryTop] of /** @type {const} */ ([['fmath-pc24.bin', 0x401050, 0],
        ['game-pc24.bin', 0x4012e0, 6]]))
    {
        const image = readFileSync(new URL(name, IMAGES));
        const loop = formRegion(address=>image[address - BASE] ?? 0, entry, {});
        const floats = new ModuleBuilder();
        const floatsContext = prepareModule(floats, layout, FEATURES, {}, { hash: true,
            trapPort: 0xb077, resume: true, callReturn: true });
        const onFloats = emitRegion(floatsContext, loop, { entryTop, checked: false,
            precision: 'narrow', floats: true });
        finishModule(floatsContext, [onFloats.functionIndex]);
        floats.exportFunction('region', onFloats.functionIndex);
        hash.update(`floats:${name}:`).update(floats.toBytes());
    }
    // A loop of a process of several executors, whose back edge reads the interrupt word
    // (`spentTest`): on the first executor's layout and on the others' shared one, atomic.
    // mov ecx, 1000; L: dec ecx; jnz L; hlt
    const countdown = [0xb9, 0xe8, 0x03, 0, 0, 0x49, 0x75, 0xfd, 0xf4];
    const several = ownLayout({ ramSize: 16 << 20, processors: 2 });
    // And on the layout with guest RAM from the memory's start, a Windows process's.
    const low = ownLayout({ ramSize: 16 << 20, processors: 2, ramBase: 0 });
    for (const [name, at] of /** @type {const} */ ([['several', several],
        ['shared', sharedLayout(several)], ['low', low], ['low shared', sharedLayout(low)]]))
    {
        const loop = formRegion(address=>countdown[address - 0x1000] ?? 0, 0x1000, {});
        const loops = new ModuleBuilder();
        const loopsContext = prepareModule(loops, at, FEATURES, {}, { hash: true,
            trapPort: 0xb077, resume: true, callReturn: true, atomic: true });
        const atLoop = emitRegion(loopsContext, loop, { entryTop: 0, checked: false });
        finishModule(loopsContext, [atLoop.functionIndex]);
        loops.exportFunction('region', atLoop.functionIndex);
        hash.update(`${name}:`).update(loops.toBytes());
    }
    // A row read and written in a loop of one block and in one of several, by windows of the row
    // and with each access tested by itself (`ownWindows`), as a region kept held by a window
    // is made again. L: add bl, [esi]; mov [edi], bl; (test cl, 1; jz +2; add edx, ecx;)
    // add bl, [esi+1]; mov [edi+1], bl; dec ecx; jnz L; hlt
    const store = [0x02, 0x1e, 0x88, 0x1f, 0x02, 0x5e, 1, 0x88, 0x5f, 1];
    for (const [name, middle] of /** @type {[string, number[]][]} */ ([['row', []],
        ['row of blocks', [0xf6, 0xc1, 1, 0x74, 2, 0x01, 0xca]]]))
    {
        const row = [...store.slice(0, 4), ...middle, ...store.slice(4), 0x49, 0x75,
            256 - 13 - middle.length, 0xf4];
        for (const ownWindows of [false, true])
        {
            const loop = formRegion(address=>row[address - 0x1000] ?? 0, 0x1000, {});
            const rows = new ModuleBuilder();
            const rowsContext = prepareModule(rows, layout, FEATURES, {}, { hash: true,
                trapPort: 0xb077, resume: true, callReturn: true });
            const atRow = emitRegion(rowsContext, loop,
                { entryTop: 0, checked: false, ownWindows });
            finishModule(rowsContext, [atRow.functionIndex]);
            rows.exportFunction('region', atRow.functionIndex);
            hash.update(`${name}:${ownWindows ? 'own:' : ''}`).update(rows.toBytes());
        }
    }
    // Flat over a run on a loose stack, esp is held to the run's memory where it is moved
    // anywhere (`looseInRun`): mov esp, ebp; pop ebp; ret.
    hash.update('stack in run:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        looseStacks: true, ramSize: 2 << 20, run: { at: 32 << 20, bytes: 2 << 20 },
        code: [0x89, 0xec, 0x5d, 0xc3] }).wasm);
    // And at both widths what an access off the run leaves by, its region named (`regionMark`):
    // mov eax, [ebx]; mov [ebx], eax; ret.
    for (const width of [{ bits: /** @type {const} */ (32) },
        { bits: /** @type {const} */ (64), space: 2 ** 33 }])
    {
        hash.update(`reads in run at ${width.bits}:`).update(regionModule({ at: 0x1000,
            hostFeatures: FEATURES, looseStacks: true, ramSize: 2 << 20,
            run: { at: 32 << 20, bytes: 2 << 20 }, ...width,
            code: [0x8b, 0x03, 0x89, 0x03, 0xc3] }).wasm);
    }
    // At an offset past 4 GiB: mov eax, [0x100200100]; ret.
    hash.update('far offset:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        ramSize: 2 << 20, bits: 64, space: 2 ** 33,
        code: [0xa1, 0x00, 0x01, 0x20, 0, 1, 0, 0, 0, 0xc3] }).wasm);
    // Flat over a run, three reads at the code's own addresses, looked at once at the function's
    // entry (`reaches`): mov eax, [0x20000]; add eax, [0x20004]; add eax, [0x20008]; hlt.
    hash.update('own addresses:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        looseStacks: true, ramSize: 2 << 20, run: { at: 32 << 20, bytes: 2 << 20 },
        code: [0x8b, 0x05, 0, 0, 2, 0, 0x03, 0x05, 4, 0, 2, 0, 0x03, 0x05, 8, 0, 2, 0, 0xf4],
    }).wasm);
    // Flags off the stack, a POPF at each width: pushf; popf; ret.
    for (const width of [{}, { bits: /** @type {const} */ (64), space: 2 ** 33 }])
    {
        hash.update('popf:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
            ramSize: 2 << 20, ...width, code: [0x9c, 0x9d, 0xc3] }).wasm);
    }
    // At 64 bits, pextrq rax, xmm0, 1; pinsrq xmm1, rax, 0; pcmpistri xmm0, [rbx], 0; hlt.
    hash.update('sse4 quadwords:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        ramSize: 2 << 20, bits: 64, space: 2 ** 33,
        code: [0x66, 0x48, 0x0f, 0x3a, 0x16, 0xc0, 0x01, 0x66, 0x48, 0x0f, 0x3a, 0x22, 0xc8, 0x00,
            0x66, 0x0f, 0x3a, 0x63, 0x03, 0x00, 0xf4] }).wasm);
    // The x87's functions, whose NaN and invalid operands are answered beside the host's
    // result: fld1 three times; fsin; f2xm1; fpatan; fyl2x; fscale; fxtract; fptan; hlt.
    for (const precise of [false, true])
    {
        hash.update(`x87 functions:${precise}`).update(regionModule({ at: 0x1000,
            hostFeatures: FEATURES, ramSize: 2 << 20, precise,
            code: [0xd9, 0xe8, 0xd9, 0xe8, 0xd9, 0xe8, 0xd9, 0xfe, 0xd9, 0xf0, 0xd9, 0xf3, 0xd9,
                0xf1, 0xd9, 0xfd, 0xd9, 0xf4, 0xd9, 0xf2, 0xf4] }).wasm);
    }
    // Two operands off one pointer, 16 bytes apart: movaps xmm0, [rbx]; movaps [rbx+16], xmm0; hlt.
    hash.update('aligned:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        ramSize: 2 << 20, bits: 64, space: 2 ** 33,
        code: [0x0f, 0x28, 0x03, 0x0f, 0x29, 0x43, 0x10, 0xf4] }).wasm);
    // An address the instruction computes itself, after one off its registers' sum:
    // mov eax, [esp+8]; mov ecx, [esp+12]; bt [ecx+0x520], eax; hlt.
    hash.update('own address:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        ramSize: 2 << 20, run: { at: 32 << 20, bytes: 2 << 20 },
        code: [0x8b, 0x44, 0x24, 8, 0x8b, 0x4c, 0x24, 12, 0x0f, 0xa3, 0x81, 0x20, 5, 0, 0, 0xf4],
    }).wasm);
    // A callee formed into a loop, whose ret may leave it, before the loop writes a vector
    // register, xmm0 and mm0: call +n; paddd; dec ebx; jnz back; hlt; the callee: inc eax; ret.
    for (const add of [[0x66, 0x0f, 0xfe, 0xc1], [0x0f, 0xfe, 0xc1]])
    {
        const loop = [0xe8, add.length + 4, 0, 0, 0, ...add, 0x4b];
        hash.update('ret in a loop:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
            ramSize: 2 << 20, hash: true, callReturn: true, form: { formDepth: 2 },
            code: [...loop, 0x75, 0xfe - loop.length, 0xf4, 0x40, 0xc3] }).wasm);
    }
    // A string compare that answers in ecx, between a count set there and the rep that takes it:
    // mov ecx, 8; pcmpistri xmm0, xmm0, 0x0c; rep movsb; hlt.
    hash.update('compared in ecx:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        ramSize: 2 << 20, code: [0xb9, 8, 0, 0, 0, 0x66, 0x0f, 0x3a, 0x63, 0xc0, 0x0c, 0xf3, 0xa4,
            0xf4] }).wasm);
    // In a loop written more than once, off a boundary or on one, at 64 bits:
    // 1: movaps xmm1, [rax]; movaps [rax+32], xmm1; add rax, 16; dec ecx; jnz 1b; hlt.
    hash.update('aligned in a loop:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        ramSize: 2 << 20, bits: 64, code: [0x0f, 0x28, 0x48, 0, 0x0f, 0x29, 0x48, 0x20,
            0x48, 0x83, 0xc0, 0x10, 0xff, 0xc9, 0x75, 0xf0, 0xf4] }).wasm);
    // A push past a pushad, across a frame's start where the block is entered just above one, its
    // stack untested: pushad; push ecx; pop ebx; popad; hlt.
    hash.update('past a pushad:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        looseStacks: true, ramSize: 2 << 20, code: [0x60, 0x51, 0x5b, 0x61, 0xf4] }).wasm);
    // A dividend widened before the instruction that stands before its divide:
    // xor edx, edx; mov esi, ecx; div ecx; hlt.
    hash.update('widened before:').update(regionModule({ at: 0x1000, hostFeatures: FEATURES,
        ramSize: 2 << 20, code: [0x33, 0xd2, 0x8b, 0xf1, 0xf7, 0xf1, 0xf4] }).wasm);
    return hash.digest('hex').slice(0, 16);
}

test('what the emitter emits is the digest recorded for this cache version', ()=>{
    const now = digest();
    assert.equal(EMITTED[/** @type {keyof typeof EMITTED} */ (CACHE_VERSION)], now,
        `the emitted code is ${now}: if the emitter changed on purpose, bump CACHE_VERSION`
        + ' (runtime/cache.js) and record the digest under the new version');
});
