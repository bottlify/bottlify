/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DecodeWorkspace, MODE_64 } from './decode/decoder.js';
import { fingerprint } from './helpers.js';
import { random } from './testing/sequences.js';
import { eachCall, summaryOf, trackedAt, usesX87 } from './runtime/summary.js';
import { emptyCode, formRegion, formShared, inlineReturns, instructionCount } from './region.js';

/** A region over bytes placed at `base`. @param {number[]} bytes @param {number} [base] */
function regionOf(bytes, base = 0x1000, options = {}){
    const image = Uint8Array.from(bytes);
    return formRegion(address=>image[address - base] ?? 0xcc, base, options);
}

/** @param {number} value */
const rel8 = value=>value & 0xff;
/** @param {number} value */
const le32 = value=>[value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24];

/** By each block that goes back to callers, its start and where to.
 * @param {import('./region.js').Region} region @returns {[number, number[]][]} */
const returnsOf = region=>region.blocks.flatMap(({ start })=>{
    const to = inlineReturns(region).get(start);
    return to === undefined ? [] : [([start, to])];
});

test('a countdown loop forms three blocks with one back-edge into the loop head', ()=>{
    // 1000: mov ecx, 10   (b9 0a 00 00 00)
    // 1005: dec ecx       (49)              <- L
    // 1006: jnz L         (75 fd)
    // 1008: ret           (c3)
    const region = regionOf([0xb9, 0x0a, 0, 0, 0, 0x49, 0x75, rel8(-3), 0xc3]);
    assert.deepEqual(region.entries, [0x1000, 0x1005, 0x1008]);
    const [head, loop, tail] = region.blocks;
    assert.equal(head.exit.kind, 'fallthrough');
    assert.deepEqual(head.exit.targets, [0x1005]);
    assert.equal(loop.exit.kind, 'jcc');
    assert.deepEqual(loop.exit.targets, [0x1005, 0x1008]);
    assert.equal(loop.exit.backEdge, true, 'the jump to its own start goes backwards');
    assert.equal(tail.exit.kind, 'ret');
    assert.equal(tail.exit.backEdge, false);
    assert.equal(region.bytes, 9);
    assert.deepEqual([...region.pages], [1]);
    assert.equal(region.hash.length, 16);
});

test('a diamond forms four blocks and no back-edge', ()=>{
    // 1000: test eax, eax  (85 c0)
    // 1002: jz A           (74 07)   -> 100b
    // 1004: mov ebx, 1     (bb 01 00 00 00)
    // 1009: jmp B          (eb 05)   -> 1010
    // 100b: mov ebx, 2     (bb 02 00 00 00)
    // 1010: ret            (c3)      <- B
    const region = regionOf([
        0x85, 0xc0, 0x74, 0x07, 0xbb, 1, 0, 0, 0, 0xeb, 0x05, 0xbb, 2, 0, 0, 0, 0xc3,
    ]);
    assert.deepEqual(region.entries, [0x1000, 0x1004, 0x100b, 0x1010]);
    assert.deepEqual(region.blocks.map(b=>b.exit.kind), ['jcc', 'jump', 'fallthrough', 'ret']);
    assert.ok(region.blocks.every(b=>!b.exit.backEdge));
});

test('a jump into the middle of a decoded block splits it at the target', ()=>{
    // 1000: mov eax, 1     (b8 01 00 00 00)
    // 1005: mov ebx, 2     (bb 02 00 00 00)   <- the target
    // 100a: jmp 1005       (eb f9)
    const region = regionOf([0xb8, 1, 0, 0, 0, 0xbb, 2, 0, 0, 0, 0xeb, rel8(-7)]);
    assert.deepEqual(region.entries, [0x1000, 0x1005]);
    const [first, second] = region.blocks;
    assert.equal(first.instructions.length, 1);
    assert.equal(first.exit.kind, 'fallthrough');
    assert.equal(second.instructions.length, 2);
    assert.equal(second.exit.kind, 'jump');
    assert.equal(second.exit.backEdge, true);
});

test('a target inside an instruction gets a block of its own: overlapping code', ()=>{
    // 1000: mov eax, 0x90eb0000 (b8 00 00 eb 90) -- bytes 1003..: eb 90 is "jmp -112"? no:
    //       the jump below targets 1003, inside the mov, where "eb 90" decodes as jmp
    // 1005: jmp 1003 (eb fc)
    const region = regionOf([0xb8, 0x00, 0x00, 0xeb, 0x01, 0xeb, rel8(-4)]);
    // 1003: eb 01 -> jmp 1006; 1006: the byte after the second jump, 0xcc (int3)
    assert.ok(region.entries.includes(0x1003), 'the mid-instruction target became a block');
    const overlapping = region.blocks.find(b=>b.start === 0x1003);
    assert.equal(overlapping?.exit.kind, 'jump');
    assert.deepEqual(overlapping?.exit.targets, [0x1006]);
});

test('once code overlaps, a block that runs into another block\'s bytes falls through to it', ()=>{
    // 1000: mov eax, 0x01eb0000 (b8 00 00 eb 01)
    // 1005: jmp 1001            (eb fa)
    // 1001, inside the mov: add [eax], al (00 00), then 1003 is inside the mov's
    // block too -- the first block made holds it -- so the block ends there.
    const region = regionOf([0xb8, 0x00, 0x00, 0xeb, 0x01, 0xeb, rel8(-6)]);
    const inside = region.blocks.find(b=>b.start === 0x1001);
    assert.equal(inside?.instructions.length, 1);
    assert.equal(inside?.exit.kind, 'fallthrough');
    assert.deepEqual(inside?.exit.targets, [0x1003]);
    assert.ok(region.entries.includes(0x1003), 'and 1003 a block of its own');
});

test('a region is cut at an indirect jump, a return, a call, a trap and a fault', ()=>{
    const indirect = regionOf([0xff, 0xe0]); // jmp eax
    assert.equal(indirect.blocks[0].exit.kind, 'indirect');
    assert.equal(indirect.blocks.length, 1);
    const call = regionOf([0xe8, 0x10, 0, 0, 0, 0xc3]); // call +0x10; ret
    assert.equal(call.blocks[0].exit.kind, 'call');
    assert.deepEqual(call.blocks[0].exit.targets, [0x1015]);
    assert.equal(call.blocks[0].exit.next, 0x1005);
    assert.equal(call.blocks.length, 2, 'the callee is not followed; the return address is');
    assert.equal(call.blocks[1].start, 0x1005);
    assert.equal(call.blocks[1].exit.kind, 'ret');
    const table = regionOf([0xff, 0x15, 0x00, 0x20, 0, 0, 0xc3]); // call [0x2000]; ret
    assert.equal(table.blocks[0].exit.kind, 'indirect');
    assert.equal(table.blocks.length, 2, 'the return address after an indirect call too');
    assert.equal(table.blocks[1].start, 0x1006);
    const trap = regionOf([0xef, 0x90]); // out dx, eax; nop
    assert.equal(trap.blocks[0].exit.kind, 'trap');
    assert.equal(trap.blocks[0].exit.next, 0x1001);
    assert.equal(trap.blocks[1]?.start, 0x1001, 'the instruction after the trap is a block');
    const fault = regionOf([0x0f, 0x0b]); // ud2
    assert.equal(fault.blocks[0].exit.kind, 'fault');
    const halt = regionOf([0xf4]);
    assert.equal(halt.blocks[0].exit.kind, 'hlt');
});

test('call $+5 is a push of its own return address: the block goes on past it', ()=>{
    // 1000: call $+5; 1005: pop ebx; fld1; ret -- and with an operand-size prefix,
    // a call of sixteen bits, which stays a call.
    const region = regionOf([0xe8, 0, 0, 0, 0, 0x5b, 0xd9, 0xe8, 0xc3]);
    assert.deepEqual(region.entries, [0x1000]);
    assert.deepEqual(region.blocks[0].instructions.map(one=>one.op),
        ['call', 'pop', 'fld1', 'ret']);
    assert.equal(region.blocks[0].exit.kind, 'ret');
    assert.deepEqual(returnsOf(region), [], 'no return comes back into the region');
    const short = regionOf([0x66, 0xe8, 0, 0, 0x5b, 0xc3]);
    assert.equal(short.blocks[0].exit.kind, 'call');
});

test('a refused instruction ends the block, named, and is counted by opcode', ()=>{
    const region = regionOf([0x90, 0xea, 0, 0, 0, 0, 0, 0]); // nop; jmp far
    assert.equal(region.blocks[0].exit.kind, 'refused');
    assert.equal(region.blocks[0].exit.refusal?.reason, 'not user mode');
    assert.equal(region.blocks[0].exit.next, 0x1001);
    assert.equal(region.blocks[0].instructions.length, 1);
    assert.deepEqual([...region.refused], [['ea', 1]]);
});

test('the caps cut the region and leave the rest as exits to the runtime', ()=>{
    // The diamond of above, with room for two blocks only.
    const bytes = [0x85, 0xc0, 0x74, 0x07, 0xbb, 1, 0, 0, 0, 0xeb, 0x05, 0xbb, 2, 0, 0, 0, 0xc3];
    const none = { blocks: 0, bytes: 0 };
    const capped = regionOf(bytes, 0x1000, { maxBlocks: 2, ownRoom: none });
    assert.equal(capped.blocks.length, 2);
    assert.deepEqual(capped.entries, [0x1000, 0x1004]);
    const second = capped.blocks[1];
    assert.equal(second.exit.kind, 'jump');
    assert.deepEqual(second.exit.targets, [0x1010], 'the target is named though not a block');

    // The byte cap is looked at before each instruction, so the instruction
    // that crosses it is kept and the block is cut after it.
    const small = regionOf(bytes, 0x1000, { maxBytes: 1, ownRoom: none });
    assert.equal(small.blocks[0].exit.kind, 'cut');
    assert.equal(small.blocks[0].exit.next, 0x1002);
    assert.equal(small.blocks[0].instructions.length, 1);
    assert.equal(small.blocks.length, 1);

    // The entry's own function takes the caps again past them unless told otherwise.
    assert.equal(regionOf(bytes, 0x1000, { maxBlocks: 1 }).blocks.length, 2);
    assert.equal(regionOf(bytes, 0x1000, { maxBlocks: 2 }).blocks.length, 4);
});

test('a function past the caps is formed whole in its own room, its callees within the caps', ()=>{
    // 1000: ten of inc eax; jz +0 (a block each); call F; ret. F = 1100: inc ecx; ret.
    const code = [...Array.from({ length: 10 }, ()=>[0x40, 0x74, 0x00]).flat(),
        0xe8, 0xdd, 0x00, 0x00, 0x00, 0xc3];
    const image = [...code, ...Array.from({ length: 0x100 - code.length }, ()=>0xcc), 0x41, 0xc3];
    const starts = (/** @type {object} */ options)=>regionOf(image, 0x1000, options).blocks
        .map(block=>block.start);
    const own = starts({ maxBlocks: 6 });
    assert.equal(own.filter(start=>start < 0x1100).length, 12, 'eleven blocks and the return');
    assert.equal(own.includes(0x1023), true,
        'the block the call returns to, so the call stays a wasm call');
    assert.equal(own.includes(0x1100), false, 'the callee finds the caps passed');
    assert.equal(starts({ maxBlocks: 6, ownRoom: { blocks: 0, bytes: 0 } }).length, 6);
    // Within the caps the callee is formed in as before.
    assert.equal(starts({ maxBlocks: 16 }).includes(0x1100), true);
});

test('a callee is formed in whole or not at all: the caps never cut one in its middle', ()=>{
    // 1000: call F; ret. F = 1100: test eax, eax; jz 1106; inc eax; ret; 1106: dec eax; ret
    // -- three blocks, after the caller's two.
    const code = [0xe8, 0xfb, 0x00, 0x00, 0x00, 0xc3];
    const image = [...code, ...Array.from({ length: 0x100 - code.length }, ()=>0xcc),
        0x85, 0xc0, 0x74, 0x02, 0x40, 0xc3, 0x48, 0xc3];
    const none = { blocks: 0, bytes: 0 };
    const starts = (/** @type {number} */ maxBlocks)=>regionOf(image, 0x1000,
        { maxBlocks, ownRoom: none }).blocks.map(block=>block.start);
    assert.deepEqual(starts(5), [0x1000, 0x1005, 0x1100, 0x1104, 0x1106], 'room for all of F');
    // Room for two of F's three blocks: none of F, the call a wasm call to it.
    assert.deepEqual(starts(4), [0x1000, 0x1005]);
    const region = regionOf(image, 0x1000, { maxBlocks: 4, ownRoom: none });
    assert.equal(region.blocks[0].exit.kind, 'call');
    assert.deepEqual(region.blocks[0].exit.targets, [0x1100]);
    assert.equal(region.blocks[0].exit.apart, undefined, 'apart only for the room: counted full');
});

test('the room a callee needs counts the blocks it shares with a callee taken in once', ()=>{
    // 1000: call F; call G; ret. F = 1100: test eax, eax; jz 1106; inc eax; ret;
    // 1106: dec eax; ret. G = 1108: test ecx, ecx; jz 1106; ret -- G's branch goes to F's
    // last block: three blocks of the caller's, three of F's, two more of G's.
    const code = [0xe8, 0xfb, 0x00, 0x00, 0x00, 0xe8, 0xfe, 0x00, 0x00, 0x00, 0xc3];
    const image = [...code, ...Array.from({ length: 0x100 - code.length }, ()=>0xcc),
        0x85, 0xc0, 0x74, 0x02, 0x40, 0xc3, 0x48, 0xc3, 0x85, 0xc9, 0x74, 0xfa, 0xc3];
    const starts = regionOf(image, 0x1000, { maxBlocks: 8, ownRoom: { blocks: 0, bytes: 0 } })
        .blocks.map(block=>block.start);
    assert.deepEqual(starts, [0x1000, 0x1005, 0x100a, 0x1100, 0x1104, 0x1106, 0x1108, 0x110c]);
});

test('a page the runtime refuses is not entered, and the edge to it stays an exit', ()=>{
    // 1000: jmp 0x2000 (e9 fb 0f 00 00)
    const image = new Uint8Array(0x2000);
    image.set([0xe9, 0xfb, 0x0f, 0, 0], 0);
    image.set([0xc3], 0x1000);
    const region = formRegion(address=>image[address - 0x1000] ?? 0xcc, 0x1000,
        { translatable: eip=>eip < 0x2000 });
    assert.deepEqual(region.entries, [0x1000]);
    assert.deepEqual(region.blocks[0].exit.targets, [0x2000]);
});

test('the hash follows the bytes, not the address the region was formed at', ()=>{
    const a = regionOf([0xb9, 0x0a, 0, 0, 0, 0x49, 0x75, rel8(-3), 0xc3], 0x1000);
    const b = regionOf([0xb9, 0x0a, 0, 0, 0, 0x49, 0x75, rel8(-3), 0xc3], 0x5000);
    assert.equal(a.hash, b.hash);
    const c = regionOf([0xb9, 0x0b, 0, 0, 0, 0x49, 0x75, rel8(-3), 0xc3], 0x1000);
    assert.notEqual(a.hash, c.hash);
});

test('two regions whose bytes agree in 32 bits of FNV-1a still hash apart', ()=>{
    // mov eax, imm32; hlt -- the two immediates were found by a birthday
    // search, a second's work: 32 bits cannot keep a stored translation to
    // the bytes it was made from.
    const a = regionOf([0xb8, 0xbf, 0x20, 0x50, 0x13, 0xf4]);
    const b = regionOf([0xb8, 0x9b, 0xb1, 0xb4, 0x1a, 0xf4]);
    assert.notEqual(a.hash, b.hash);
    assert.equal(a.hash.length, 16);
});

test('a run of zero bytes past a call ends the region as data, not as four thousand adds', ()=>{
    // call [table]; then the page's zero fill
    const region = regionOf([0xff, 0x15, 0x00, 0x20, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(region.blocks.length, 2, 'the call, and the block after it');
    const after = region.blocks[1];
    assert.equal(after.start, 0x1006);
    assert.equal(after.instructions.length, 0, 'not one add of the fill');
    assert.equal(after.exit.kind, 'refused');
    assert.equal(region.refused.get('00 00'), 1);
});

test('a breakpoint ends the code before it: padding past a call is not a block a byte', ()=>{
    // 1000: call F; 1005: int3 x 0x200; F = 1205: inc eax; ret -- a call that
    // does not return, the compiler's padding after it, and the callee past it.
    const F = 0x1205;
    const code = [0xe8, ...[F - 0x1005, 0, 0, 0].map((v, i)=>(F - 0x1005) >>> i * 8 & 0xff),
        ...new Array(0x200).fill(0xcc), 0x40, 0xc3];
    const region = regionOf(code);
    assert.deepEqual(region.entries, [0x1000, 0x1005, F], 'the call, its padding\'s first '
        + 'breakpoint, and the callee formed in');
    assert.equal(region.blocks.find(block=>block.start === 0x1005)?.exit.kind, 'trap');
    // `int 3` returns past itself, as any software interrupt does.
    const interrupt = regionOf([0xcd, 0x03, 0x90]);
    assert.deepEqual(interrupt.entries, [0x1000, 0x1002]);
});

test('a small leaf callee is formed into its caller, and only its rets return inside', ()=>{
    // 1000: call F (e8 01 00 00 00)   1005: ret        F = 1006: inc eax; ret
    const leaf = regionOf([0xe8, 1, 0, 0, 0, 0xc3, 0x40, 0xc3]);
    assert.deepEqual(leaf.entries, [0x1000, 0x1005, 0x1006], 'the callee is a block');
    assert.deepEqual(returnsOf(leaf), [[0x1006, [0x1005]]],
        'the callee\'s ret comes back after the call; the caller\'s own ret is no edge');
    const off = regionOf([0xe8, 1, 0, 0, 0, 0xc3, 0x40, 0xc3], 0x1000, { leafCalls: false });
    assert.deepEqual(off.entries, [0x1000, 0x1005]);
    // A callee that calls on is formed one level deep: its own call stays an
    // exit, and its ret comes back after the call into it.
    const nested = regionOf([0xe8, 1, 0, 0, 0, 0xc3, 0xe8, 0xf5, 0x0f, 0, 0, 0xc3]);
    assert.deepEqual(nested.entries, [0x1000, 0x1005, 0x1006, 0x100b]);
    assert.deepEqual(returnsOf(nested), [[0x100b, [0x1005]]]);
    // Its callee that calls on in turn is not: 1006 F: call G; ret
    // 100c G: call 2000; ret -- G stays a call out of the region.
    const deeper = regionOf([0xe8, 1, 0, 0, 0, 0xc3, 0xe8, 1, 0, 0, 0, 0xc3,
        0xe8, 0xef, 0x0f, 0, 0, 0xc3]);
    assert.deepEqual(deeper.entries, [0x1000, 0x1005, 0x1006, 0x100b]);
});

test('a callee whose far conditional branch goes to cold code is formed in without it', ()=>{
    // 1000: call F; ret   F = 1006: test ecx, ecx; je COLD (0f 84 rel32); inc eax; ret
    // COLD = 3000: call 4000; jmp back to F's ret -- a reporting routine's call, far away.
    const image = new Map();
    const place = (/** @type {number} */ at, /** @type {number[]} */ bytes)=>bytes
        .forEach((one, index)=>image.set(at + index, one));
    const cold = 0x3000;
    place(0x1000, [0xe8, 1, 0, 0, 0, 0xc3, 0x85, 0xc9,
        0x0f, 0x84, ...le32(cold - 0x100e), 0x40, 0xc3]);
    // call 4000 (e8 rel32); jmp 100f (e9 rel32)
    place(cold, [0xe8, ...le32(0x4000 - (cold + 5)), 0xe9, ...le32(0x100f - (cold + 10))]);
    place(0x4000, [0xc3]);
    const form = (/** @type {object} */ options)=>formRegion(address=>image.get(address) ?? 0xcc,
        0x1000, { formDepth: 0, ...options });
    const formed = form({});
    assert.deepEqual(formed.entries, [0x1000, 0x1005, 0x1006, 0x100e],
        'F formed in, its cold path left out');
    const branch = formed.blocks.find(block=>block.start === 0x1006)?.exit;
    assert.deepEqual(branch?.targets, [cold, 0x100e], 'the branch still names its cold target');
    assert.deepEqual(branch?.cold, [cold], 'and says which of them was left out as cold');
    assert.deepEqual(returnsOf(formed), [[0x100e, [0x1005]]]);
    // A branch the run saw taken often is no cold path: followed, F is no leaf either.
    const hot = form({ callTargets: new Map([[0x1008, [cold]]]) });
    assert.deepEqual(hot.entries, [0x1000, 0x1005]);
    assert.equal(hot.blocks[0].exit.apart, 'nested');
    // Named hot for another target, or for none (its samples said cold: `quiet`), it is cold.
    assert.deepEqual(form({ callTargets: new Map([[0x1008, [0x100e]]]) }).entries,
        formed.entries);
    const quiet = form({ callTargets: new Map([[0x1008, []]]) });
    assert.deepEqual(quiet.entries, formed.entries);
    assert.equal(quiet.blocks.find(block=>block.start === 0x1006)?.exit.quiet, true);
    assert.notEqual(quiet.hash, formed.hash, 'a quiet branch decides code: hashed');
    // Sharing what forming found keeps each region's own profile: the leaf found cold for
    // one region is not the one found hot for another.
    const shared = formShared();
    assert.deepEqual(form({ shared }).entries, formed.entries);
    assert.deepEqual(form({ shared, callTargets: new Map([[0x1008, [cold]]]) }).entries,
        hot.entries);
    assert.deepEqual(form({ shared }).entries, formed.entries);
    // Followed, the cold path's call makes F no leaf: the call stays a call out.
    const followed = form({ coldReach: 0 });
    assert.deepEqual(followed.entries, [0x1000, 0x1005]);
    assert.equal(followed.blocks[0].exit.apart, 'nested');
    // A branch within the reach is the callee's own and is followed.
    assert.deepEqual(form({ coldReach: 0x3000 }).entries, [0x1000, 0x1005]);
    // The entry's own function follows its far branches: 1006 as an entry.
    assert.ok(formRegion(address=>image.get(address) ?? 0xcc, 0x1006).entries.includes(cold));
});

test('an indirect call\'s predicted callees are formed in as a direct call\'s are, and'
    + ' only then', ()=>{
    // 1000: call eax (ff d0)   1002: ret   F = 1003: inc eax; ret   G = 1005: dec eax; ret
    const code = [0xff, 0xd0, 0xc3, 0x40, 0xc3, 0x48, 0xc3];
    const plain = regionOf(code);
    assert.deepEqual(plain.entries, [0x1000, 0x1002]);
    assert.equal(plain.blocks[0].exit.kind, 'indirect');
    assert.equal(plain.blocks[0].exit.predicted, undefined);
    const predicted = regionOf(code, 0x1000,
        { callTargets: new Map([[0x1000, [0x1003, 0x1005]]]) });
    assert.deepEqual(predicted.entries, [0x1000, 0x1002, 0x1003, 0x1005]);
    const call = predicted.blocks[0].exit;
    assert.equal(call.kind, 'indirect');
    assert.equal(call.predicted, true);
    assert.deepEqual(call.targets, [0x1003, 0x1005]);
    assert.deepEqual(returnsOf(predicted).sort((x, y)=>x[0] - y[0]),
        [[0x1003, [0x1002]], [0x1005, [0x1002]]],
        'each callee\'s ret comes back after the call');
    assert.notEqual(predicted.hash, plain.hash, 'the prediction is part of what the region is');
    // Another call's prediction, or none with leaf calls off, forms nothing in.
    assert.deepEqual(regionOf(code, 0x1000, { callTargets: new Map([[0x2000, [0x1003]]]) })
        .entries, [0x1000, 0x1002]);
    assert.deepEqual(regionOf(code, 0x1000, { leafCalls: false,
        callTargets: new Map([[0x1000, [0x1003]]]) }).entries, [0x1000, 0x1002]);
});

test('an indirect call named with no callees is quiet, hashed apart, and a fixed slot still'
    + ' predicts its callee', ()=>{
    // 1000: call eax (ff d0)   1002: ret   F = 1003: inc eax; ret
    const code = [0xff, 0xd0, 0xc3, 0x40, 0xc3];
    const plain = regionOf(code);
    const quiet = regionOf(code, 0x1000, { callTargets: new Map([[0x1000, []]]) });
    assert.deepEqual(quiet.entries, plain.entries, 'the same blocks');
    assert.equal(quiet.blocks[0].exit.quiet, true);
    assert.equal(quiet.blocks[0].exit.predicted, undefined);
    assert.equal(plain.blocks[0].exit.quiet, undefined);
    assert.notEqual(quiet.hash, plain.hash, 'other code: no profile at the call');
    // 1000: call [1008] (ff 15 08 10 00 00)   1006: ret   1007: int3   1008: F's address
    // F = 100c: inc eax; ret -- the slot names F as it reads now, quiet or not.
    const slot = [0xff, 0x15, 0x08, 0x10, 0, 0, 0xc3, 0xcc, 0x0c, 0x10, 0, 0, 0x40, 0xc3];
    const read = regionOf(slot, 0x1000, { callTargets: new Map([[0x1000, []]]) });
    assert.equal(read.blocks[0].exit.predicted, true);
    assert.deepEqual(read.blocks[0].exit.targets, [0x100c]);
    assert.equal(read.blocks[0].exit.quiet, true);
    assert.notEqual(read.hash, regionOf(slot).hash);
});

test('a predicted callee is formed into a region its own function fills, within the room'
    + ' past the caps', ()=>{
    // 1000: call ebx; then ten of inc eax; jz +0 (a block each); ret -- twelve blocks of
    // its own; G = 1100: add edx, 1; ret.
    const code = [0xff, 0xd3, ...Array.from({ length: 10 }, ()=>[0x40, 0x74, 0x00]).flat(), 0xc3];
    const image = [...code, ...Array.from({ length: 0x100 - code.length }, ()=>0xcc),
        0x83, 0xc2, 0x01, 0xc3];
    const callTargets = new Map([[0x1000, [0x1100]]]);
    const has = (/** @type {object} */ options)=>regionOf(image, 0x1000,
        { maxBlocks: 6, callTargets, ...options }).blocks.some(block=>block.start === 0x1100);
    assert.equal(has({}), true, 'G in, past the six blocks');
    assert.equal(has({ predictedRoom: { blocks: 0, bytes: 0 } }), false, 'no room, no G');
    assert.equal(regionOf(image, 0x1000, { maxBlocks: 6, callTargets }).blocks
        .filter(block=>block.start < 0x1100).length, 12, 'the function itself in its own room');
    // The room is the callees' alone: a call the runtime did not predict has none.
    assert.equal(regionOf(image, 0x1000, { maxBlocks: 6 }).blocks.length, 12);
});

test('a region formed again with a predicted callee keeps the callees it had: the predicted'
    + ' one is counted against its own room', ()=>{
    // 1000: call ebx   1002: call F   1007: ret -- three blocks of its own;
    // G = 1100: three of inc eax; jz +0, then ret -- four blocks; F = 1200: inc eax; ret.
    const pad = (/** @type {number[]} */ bytes, /** @type {number} */ to)=>
        [...bytes, ...Array.from({ length: to - bytes.length }, ()=>0xcc)];
    const image = [
        ...pad([0xff, 0xd3, 0xe8, 0xf9, 0x01, 0x00, 0x00, 0xc3], 0x100),
        ...pad([...Array.from({ length: 3 }, ()=>[0x40, 0x74, 0x00]).flat(), 0xc3], 0x100),
        0x40, 0xc3];
    const starts = (/** @type {object} */ options)=>regionOf(image, 0x1000,
        { maxBlocks: 4, ...options }).blocks.map(block=>block.start);
    assert.ok(starts({}).includes(0x1200), 'F fits under the cap beside the function');
    const again = starts({ callTargets: new Map([[0x1000, [0x1100]]]) });
    assert.ok(again.includes(0x1100), 'G in, in the room past the cap');
    assert.ok(again.includes(0x1200), 'and F still in: G took none of its room');
});

test('a call through a fixed slot predicts the leaf the slot holds', ()=>{
    // 1000: call [0x3000]; ret; F = 1007: inc eax; ret; G = 1009: call F; ret
    const code = [0xff, 0x15, 0x00, 0x30, 0, 0, 0xc3, 0x40, 0xc3,
        0xe8, 0xf9, 0xff, 0xff, 0xff, 0xc3];
    /** @param {number} target */
    const formed = target=>{
        const memory = new Map([
            ...code.map((byte, i)=>/** @type {[number, number]} */ ([0x1000 + i, byte])),
            ...[0, 1, 2, 3].map(k=>/** @type {[number, number]} */ (
                [0x3000 + k, target >>> (k * 8) & 0xff])),
        ]);
        return formRegion(address=>memory.get(address) ?? 0, 0x1000);
    };
    const leaf = formed(0x1007);
    assert.equal(leaf.blocks[0].exit.predicted, true);
    assert.deepEqual(leaf.blocks[0].exit.targets, [0x1007]);
    assert.deepEqual(leaf.entries, [0x1000, 0x1006, 0x1007]);
    assert.notEqual(leaf.hash, formed(0).hash, 'the prediction is part of what the region is');
    // A callee that calls on is not formed through a slot, nor an empty slot.
    assert.equal(formed(0x1009).blocks[0].exit.predicted, undefined);
    assert.equal(formed(0).blocks[0].exit.predicted, undefined);
});

test('a jump through a bounded table takes the table\'s cases into the region', ()=>{
    // cmp eax, 2; ja D; jmp [0x3000 + eax*4]; C0: ret; C1: ret; C2: ret; D: hlt
    const table = [0x100e, 0x100f, 0x1010];
    const memory = new Map([
        ...[0x83, 0xf8, 0x02, 0x77, 0x0a, 0xff, 0x24, 0x85, 0x00, 0x30, 0x00, 0x00,
            0xc3, 0xc3, 0xc3, 0xc3, 0xc3, 0xf4].map((byte, i)=>/** @type {[number, number]} */ (
            [0x1000 + i, byte])),
        ...table.flatMap((target, i)=>[0, 1, 2, 3].map(k=>/** @type {[number, number]} */ (
            [0x3000 + i * 4 + k, target >>> (k * 8) & 0xff]))),
    ]);
    const region = formRegion(address=>memory.get(address) ?? 0, 0x1000);
    const jump = region.blocks.find(block=>block.start === 0x1005);
    assert.ok(jump);
    assert.deepEqual(jump.exit.table, { index: 0, address: 0x3000, entries: table });
    assert.deepEqual(jump.exit.targets, table);
    for (const target of table)
    {
        assert.ok(region.blocks.some(block=>block.start === target), `case ${target.toString(16)}`);
    }
    assert.ok(region.pages.has(3), 'the table\'s page is the region\'s');
    // Without the bound the jump is an indirect exit like any other.
    memory.set(0x1003, 0x75);
    const unbounded = formRegion(address=>memory.get(address) ?? 0, 0x1000);
    const plain = unbounded.blocks.find(block=>block.start === 0x1005);
    assert.equal(plain?.exit.table, undefined);
    assert.deepEqual(plain?.exit.targets, []);
});

test('a switch whose jump\'s block holds other register writes before it is still one', ()=>{
    // cmp eax, 2; ja D; mov ecx, edx; lea ebx, [esi+1]; jmp [0x3000 + eax*4];
    // C0: ret; C1: ret; C2: ret; D: hlt -- the cases' shared setup scheduled into the
    // jump's block, as a compiler does.
    /** @param {number[]} setup */
    const formed = setup=>{
        const code = [0x83, 0xf8, 0x02, 0x77, 0x0f, ...setup, 0x8d, 0x5e, 0x01,
            0xff, 0x24, 0x85, 0x00, 0x30, 0x00, 0x00, 0xc3, 0xc3, 0xc3, 0xf4];
        const memory = new Map([
            ...code.map((byte, i)=>/** @type {[number, number]} */ ([0x1000 + i, byte])),
            ...[0x1011, 0x1012, 0x1013].flatMap((target, i)=>[0, 1, 2, 3].map(k=>
                /** @type {[number, number]} */ ([0x3000 + i * 4 + k, target >>> (k * 8) & 0xff]))),
        ]);
        return formRegion(address=>memory.get(address) ?? 0, 0x1000)
            .blocks.find(block=>block.start === 0x1005);
    };
    assert.deepEqual(formed([0x89, 0xd1])?.exit.table,
        { index: 0, address: 0x3000, entries: [0x1011, 0x1012, 0x1013] });
    // A write to the index among them unbounds it: inc eax; nop.
    assert.equal(formed([0x40, 0x90])?.exit.table, undefined);
});

test('a switch whose index its own block masks takes every case of the mask', ()=>{
    // and eax, 3; mov ecx, edx; jmp [0x3000 + eax*4]; C0..C3: ret -- `switch (x & 3)` with
    // every case written, which a compiler lays out with no bound test.
    /** @param {number[]} code @param {number[]} table */
    const formed = (code, table)=>{
        const memory = new Map([
            ...code.map((byte, i)=>/** @type {[number, number]} */ ([0x1000 + i, byte])),
            ...table.flatMap((target, i)=>[0, 1, 2, 3].map(k=>/** @type {[number, number]} */ (
                [0x3000 + i * 4 + k, target >>> (k * 8) & 0xff]))),
        ]);
        return formRegion(address=>memory.get(address) ?? 0, 0x1000);
    };
    const jump = [0xff, 0x24, 0x85, 0x00, 0x30, 0x00, 0x00];
    const table = [0x100c, 0x100d, 0x100e, 0x100f];
    const region = formed([0x83, 0xe0, 0x03, 0x89, 0xd1, ...jump, 0xc3, 0xc3, 0xc3, 0xc3],
        [...table, 0x1000]);
    assert.deepEqual(region.blocks[0].exit.table, { index: 0, address: 0x3000, entries: table },
        'four entries, not the fifth word past them');
    assert.deepEqual(region.entries, [0x1000, ...table]);
    // A write to the index after the mask unbounds it.
    const moved = formed([0x83, 0xe0, 0x03, 0x40, ...jump, 0xc3, 0xc3, 0xc3, 0xc3],
        [0x100b, 0x100c, 0x100d, 0x100e]);
    assert.equal(moved.blocks[0].exit.table, undefined);
    assert.deepEqual(moved.entries, [0x1000]);
    // So does a mask of another register.
    const other = formed([0x83, 0xe1, 0x03, ...jump, 0xc3, 0xc3, 0xc3, 0xc3],
        [0x100a, 0x100b, 0x100c, 0x100d]);
    assert.equal(other.blocks[0].exit.table, undefined);
});

test('a switch whose index is loaded after the bound test of the memory it comes from', ()=>{
    // cmp dword [eax], 1; lea ebx, [ebx*3]; ja D; mov edx, [eax]; jmp [0x3000 + edx*4];
    // C0: ret; C1: ret; D: hlt -- as a compiler lays out a switch on a field.
    const code = [0x83, 0x38, 0x01, 0x8d, 0x1c, 0x5b, 0x77, 0x0b, 0x8b, 0x10,
        0xff, 0x24, 0x95, 0x00, 0x30, 0x00, 0x00, 0xc3, 0xc3, 0xf4];
    const table = [0x1011, 0x1012];
    const memory = new Map([
        ...code.map((byte, i)=>/** @type {[number, number]} */ ([0x1000 + i, byte])),
        ...table.flatMap((target, i)=>[0, 1, 2, 3].map(k=>/** @type {[number, number]} */ (
            [0x3000 + i * 4 + k, target >>> (k * 8) & 0xff]))),
    ]);
    const region = formRegion(address=>memory.get(address) ?? 0, 0x1000);
    const jump = region.blocks.find(block=>block.start === 0x1008);
    assert.deepEqual(jump?.exit.table, { index: 2, address: 0x3000, entries: table });
    // A write to the tested register between the test and the branch undoes it.
    memory.set(0x1004, 0x04); // lea eax, [ebx + ebx*2]: eax written
    const moved = formRegion(address=>memory.get(address) ?? 0, 0x1000);
    assert.equal(moved.blocks.find(block=>block.start === 0x1008)?.exit.table, undefined);
});

/**
 * `emptyCode` of the region formed at the first piece's address, over pieces of code placed
 * apart. @param {[number, number[]][]} pieces
 */
function emptyOf(pieces){
    const image = new Map(pieces.flatMap(([at, bytes])=>bytes.map((byte, i)=>[at + i, byte])));
    const region = formRegion(address=>image.get(address) ?? 0xcc, pieces[0][0], {});
    const blocks = new Map(region.blocks.map(block=>[block.start, block]));
    return emptyCode(at=>blocks.get(at), pieces[0][0]);
}

test('a function that does nothing is marked with its jumps and the dwords its ret pops', ()=>{
    assert.equal(emptyOf([[0x1000, [0xc3]]]), 1, 'ret');
    assert.equal(emptyOf([[0x1000, [0xf3, 0xc3]]]), 1, 'rep ret is a ret');
    assert.equal(emptyOf([[0x1000, [0xc2, 0x08, 0x00]]]), 3, 'ret 8: the address and two');
    assert.equal(emptyOf([[0x1000, [0xc2, 0xf8, 0x00]]]), 63, 'ret 248, the most a slot holds');
    // An incremental linker's thunk to an empty virtual method (Engine.dll+0x3f9b3 and its
    // target, 0x30000000 lower: the jump is relative, the bytes the same).
    assert.equal(emptyOf([[0x3f9b3, [0xe9, 0xd8, 0x7c, 0x43, 0x00]], [0x477690, [0xc3]]]),
        1 << 6 | 1);
    // Three jumps, near and short.
    assert.equal(emptyOf([[0x1000, [0xe9, 0xfb, 0x00, 0x00, 0x00]], [0x1100, [0xeb, 0x7e]],
        [0x1180, [0xe9, 0x7b, 0x00, 0x00, 0x00]], [0x1200, [0xc2, 0x04, 0x00]]]), 3 << 6 | 2);
});

test('anything else is not marked', ()=>{
    const none = {
        'four jumps': [[0x1000, [0xeb, 0x0e]], [0x1010, [0xeb, 0x0e]], [0x1020, [0xeb, 0x0e]],
            [0x1030, [0xeb, 0x0e]], [0x1040, [0xc3]]],
        'a jump to itself': [[0x1000, [0xeb, 0xfe]]],
        'ret 6, not dwords': [[0x1000, [0xc2, 0x06, 0x00]]],
        'ret 252, past the slot': [[0x1000, [0xc2, 0xfc, 0x00]]],
        'a word ret': [[0x1000, [0x66, 0xc3]]],
        'a word ret 4': [[0x1000, [0x66, 0xc2, 0x04, 0x00]]],
        'a word jump': [[0x1000, [0x66, 0xe9, 0xfc, 0x00]], [0x1100, [0xc3]]],
        'nop; ret': [[0x1000, [0x90, 0xc3]]],
        'a jump to work': [[0x1000, [0xeb, 0x0e]], [0x1010, [0x40, 0xc3]]],
        'a jump through memory': [[0x1000, [0xff, 0x20]]],
        'a jump to a call': [[0x1000, [0xeb, 0x0e]], [0x1010, [0xe8, 0xeb, 0x0f, 0x00, 0x00]]],
    };
    for (const [name, pieces] of Object.entries(none))
    {
        assert.equal(emptyOf(/** @type {[number, number[]][]} */ (pieces)), 0, name);
    }
});

test('a region formed beside others is the one formed alone, what it read and asked too', ()=>{
    // Every cork-bench image, a region at each direct call's target, formed after all the
    // others with what they found (`formShared`) and alone: the same in every field - its
    // blocks, the bytes it read (`sources`, `reads`) and the pages it was granted
    // (`formable`). A leaf test answered for another region read the callee and asked about
    // its pages; taken from there unsaid, the region's sources lacked the callee, and one
    // kept for other runtimes passed for unchanged after the callee was written over.
    // `translatable` refuses every third page, so the tests ask and are refused too.
    const images = new URL('../bench/micro/images/', import.meta.url);
    const translatable = (/** @type {number} */ address)=>(address >>> 12) % 3 !== 2;
    let regions = 0;
    let shared = 0;
    for (const name of readdirSync(images).filter(file=>file.endsWith('.bin')))
    {
        const image = readFileSync(new URL(name, images));
        const read = (/** @type {number} */ address)=>image[address - 0x401000] ?? 0;
        /** @type {Set<number>} */
        const targets = new Set([0x401000]);
        for (let at = 0; at + 5 <= image.length && targets.size < 48; at++)
        {
            const to = at + 5 + new DataView(image.buffer, image.byteOffset).getInt32(at + 1, true);
            if (image[at] === 0xe8 && to >= 0 && to < image.length)
            {
                targets.add(0x401000 + to);
            }
        }
        const found = formShared();
        for (const entry of targets)
        {
            formRegion(read, entry, { translatable, shared: found });
        }
        shared += found.size;
        for (const entry of targets)
        {
            assert.deepEqual(formRegion(read, entry, { translatable, shared: found }),
                formRegion(read, entry, { translatable }), `${name} at ${entry.toString(16)}`);
            regions++;
        }
    }
    assert.ok(regions > 100 && shared > 50, `${regions} regions, ${shared} leaf tests shared`);
});

test('a region formed in the record of the one before it answers nothing of that one\'s', ()=>{
    // fld1; call +n; ret, or no x87: what a region is summed and tracked by differs each time.
    const codes = [[0xd9, 0xe8, 0xe8, ...le32(0x100), 0xc3], [0xe8, ...le32(0x200), 0xc3],
        [0xd9, 0xe8, 0xd9, 0xe8, 0xe8, ...le32(0x300), 0xc3], [0x40, 0xc3]];
    const answers = (/** @type {boolean} */ once)=>codes.map(code=>{
        const region = formRegion(at=>code[at - 0x1000] ?? 0xcc, 0x1000, { once, records: false });
        /** @type {number[][]} */
        const calls = [];
        eachCall(summaryOf(region, 2), 2, (callee, top)=>calls.push([callee, top]));
        return [calls, usesX87(region), region.entries.slice(), region.hash,
            trackedAt(region, 2).ends.map(end=>end?.top)];
    });
    assert.deepEqual(answers(true), answers(false));
});

test('a 32-bit region never loses its last page to a wrapped instruction pointer', ()=>{
    const end = 2 ** 32;
    const final = formRegion(()=>0x90, end - 2);
    assert.deepEqual([...final.pages], [0xfffff]);
    assert.equal(final.blocks[0].end, end);
    assert.equal(final.blocks[0].exit.next, 0);
    assert.equal(final.blocks[0].exit.kind, 'cut');

    const bytes = [0x90, 0xb8, 1, 0, 0, 0, 0xc3];
    for (let distance = 2; distance <= bytes.length; distance++)
    {
        const at = end - distance;
        const region = formRegion(address=>bytes[(address - at) >>> 0] ?? 0xcc, at);
        assert.equal(region.blocks[0].end, distance < 6 ? at + 1 : end);
        assert.deepEqual([...region.pages], [0xfffff]);
    }
});

for (const mode of [undefined, MODE_64])
{
    test(`borrowed records match owned regions across ${mode?.bits ?? 32}-bit jobs`, ()=>{
        const workspace = new DecodeWorkspace();
        const next = random(0xb077);
        const byte = ()=>Math.floor(next() * 256);
        const entry = 0x1ff0;
        let accepted = 0, rejected = 0, refused = 0;
        for (let i = 0; i < 128; i++)
        {
            // The callee crosses a page. Its branch can reach a refusal, a
            // return or another instruction stream in the middle of a move.
            const code = [0xe8, ...le32(3), 0x75, 0x00, 0xc3,
                0x8b, 0x45, byte(), 0x81, 0xc0, byte(), byte(), byte(), byte(),
                0x75, next() < 0.5 ? 1 : 0xfc, 0xc3,
                ...(i % 3 ? [0xc3] : Array(16).fill(0x66))];
            /** @param {number} at */
            const read = at=>code[at - entry] ?? 0xf4;
            const form = { mode, helpers: false, leafBytes: i % 7 ? 64 : 4,
                translatable: (/** @type {number} */ at)=>i % 5 !== 0 || at < 0x2000 };
            const shared = formShared();
            for (const start of [entry, entry, entry + 20])
            {
                const expected = formRegion(read, start, form);
                const actual = formRegion(read, start, { ...form, workspace, shared });
                for (const block of expected.blocks)
                {
                    for (const one of block.instructions)
                    {
                        one.cc ??= undefined;
                    }
                }
                // What only a region's owner reads is not made for an emitter's.
                assert.deepEqual([actual.entries.length, actual.pages.size, actual.reads?.size,
                    actual.formable?.size], [0, 0, 0, 0]);
                const { entries, pages, reads, formable } = expected;
                assert.deepEqual({ ...actual, entries, pages, reads, formable }, expected,
                    `job ${i} at ${start}`);
                refused += actual.refused.size;
                if (start === entry)
                {
                    if (entries.includes(entry + 8))
                    {
                        accepted++;
                    }
                    else
                    {
                        rejected++;
                    }
                }
            }
        }
        assert.ok(accepted && rejected && refused, JSON.stringify({ accepted, rejected, refused }));
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a helper fits whole or leaves its call for the next region, ${bits}-bit`, ()=>{
        const limit = 24 * 1024;
        const helper = { bits, name: 'two nops', length: 3, body: [0x90, 0x90],
            hash: fingerprint(at=>at === 2 ? 0xc3 : 0x90, 0, 3) };
        for (const room of [1, 2])
        {
            const call = limit - room;
            const code = [...new Array(call).fill(0x90), 0xe8, ...le32(1), 0xf4, 0x90, 0x90, 0xc3];
            for (const records of [true, false])
            {
                const { blocks } = regionOf(code, 0x1000, { mode: { bits }, records,
                    maxBytes: code.length, helpers: [helper] });
                assert.equal(blocks.length, 1);
                const [block] = blocks;
                assert.equal(instructionCount(block), room === 2 ? limit : call);
                assert.equal(block.exit.kind, 'cut');
                assert.equal(block.exit.next, 0x1000 + call + (room === 2 ? 5 : 0));
            }
        }
    });
}

test('a long worker job keeps every record distinct and bounds scratch across jobs', ()=>{
    const workspace = new DecodeWorkspace();
    const read = (/** @type {number} */ at)=>at < 8192 ? 0x90 : 0xc3;
    const block = formRegion(read, 0, { workspace }).blocks[0];
    assert.equal(block.instructions.length, 8193);
    assert.ok(block.instructions.every((one, i)=>one.eip === i));
    assert.ok(workspace.slots.length < block.instructions.length);
    assert.equal(formRegion(read, 8192, { workspace }).blocks[0].instructions[0],
        block.instructions[0]);
});

test('worker blocks and exits are borrowed across jobs, including split tails', ()=>{
    const workspace = new DecodeWorkspace();
    const code = [0x90, 0x90, 0x75, 0xfd, 0xc3];
    const read = (/** @type {number} */ at)=>code[at] ?? 0xcc;
    const first = formRegion(read, 0, { workspace });
    const blocks = first.blocks.slice();
    const exits = new Set(blocks.map(block=>block.exit));
    assert.deepEqual(blocks.map(block=>block.start), [0, 1, 4]);
    const second = formRegion(read, 0, { workspace });
    for (const block of second.blocks)
    {
        assert.ok(blocks.includes(block));
        assert.ok(exits.has(block.exit));
    }
    const last = formRegion(read, 4, { workspace });
    assert.deepEqual({ ...last.blocks[0].exit }, { kind: 'ret', targets: [], next: 5,
        backEdge: false, refusal: undefined, table: undefined, predicted: undefined,
        apart: undefined, quiet: undefined, cold: undefined });
});

test('nested and failed formation leave the outer tables and owned results intact', ()=>{
    const bytes = [...Array(200).fill([0x75, 0]).flat(), 0xc3];
    const expected = regionOf(bytes);
    let nested = false;
    const actual = formRegion(at=>{
        if (!nested && at === 0x1100)
        {
            nested = true;
            assert.throws(()=>formRegion(()=>{ throw new Error('read'); }, 0), /read/);
            assert.deepEqual(regionOf(bytes), expected);
        }
        return bytes[at - 0x1000] ?? 0xcc;
    }, 0x1000);
    assert.ok(nested);
    assert.deepEqual(actual, expected);
});

test('what is asked of a region in the last one\'s room is not the last one\'s answer', ()=>{
    // call leaf; ret; the leaf a ret at one place or the other: as many blocks, other returns.
    const codeOf = (/** @type {number} */ gap)=>[...Array(gap).fill(0x40), 0xe8, 2, 0, 0, 0,
        0x90, 0xc3, 0x41, 0xc3];
    const workspace = new DecodeWorkspace();
    for (const gap of [1, 5, 2, 7])
    {
        const code = codeOf(gap);
        const read = (/** @type {number} */ at)=>code[at] ?? 0xcc;
        const kept = returnsOf(formRegion(read, 0));
        assert.equal(kept.length, 1);
        assert.deepEqual(returnsOf(formRegion(read, 0, { workspace, once: true })), kept);
    }
});
