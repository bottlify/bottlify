/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The map of an image's code (`code-map.js`) and the scan it is made by (`scan.js`): which
 * starts, blocks and loops they find in images whose code is known, and that the map answers
 * as a plain search over what the scan found does, at every offset.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { imageSteps } from '../image.js';
import { isLooped, isStart, isWeak, scanCode } from '../scan.js';
import { finish, imageFile, little, readerOf } from '../testing/images.js';
import { random } from '../testing/sequences.js';
import { functionAt, hasX87In, isBlockIn, isCodeMap, isLoopedIn, isWeakIn } from './code-map.js';
import { codeMapSteps, packCodeMap } from './code-map-made.js';

const RET = 0xc3, NOP = 0x90, INT3 = 0xcc;
const CODE = 0x1000, DATA = 0x3000, RELOCATIONS = 0x4000;
const BASES = /** @type {const} */ ([[32, 0x400000], [64, 0x140000000]]);

/** Bytes with `parts` at their places and `INT3` between. @param {number} length
 * @param {Record<number, number[]>} parts */
function laid(length, parts){
    const bytes = new Array(length).fill(INT3);
    for (const [at, part] of Object.entries(parts))
    {
        bytes.splice(Number(at), part.length, ...part);
    }
    return bytes;
}

/** @param {Uint8Array} file */
const mapOf = file=>/** @type {Uint8Array} */ (finish(codeMapSteps(readerOf(file))));

/** The block a relocation directory of one page is. @param {number} page @param {number[]} at
 * @param {32 | 64} bits */
const fixups = (page, at, bits)=>[...little(page), ...little(8 + at.length * 2),
    ...at.flatMap(one=>little((bits === 64 ? 10 : 3) << 12 | one, 2))];

for (const [bits, base] of BASES)
{
    /** @param {number} at */
    const pointer = at=>little(base + at, bits / 8);

    test(`${bits}-bit: calls name functions, jumps back a loop, and data only weak starts`, ()=>{
        const code = laid(0x1200, {
            // The entry: a call, a loop of two blocks, a return.
            0x00: [0xe8, ...little(0x3b), NOP, NOP, 0x74, 0x02, NOP, NOP, 0x75, 0xf8, RET],
            0x40: [NOP, RET],
            // Named by the data alone, and what it calls by nothing else.
            0x80: [0xe8, ...little(0x1000 - 0x85), RET],
            0x1000: [RET],
        });
        const map = mapOf(imageFile({ bits, base, entry: CODE, sections: [
            { at: CODE, bytes: code, code: true },
            { at: DATA, bytes: [...pointer(CODE + 0x80), ...pointer(CODE + 0x40)] }] }));
        assert.ok(isCodeMap(map));
        const starts = [0, 0x40, 0x80, 0x1000].map(at=>CODE + at);
        for (const at of starts)
        {
            assert.equal(functionAt(map, at), at);
        }
        assert.deepEqual(starts.map(at=>isWeakIn(map, at)), [false, false, true, true]);
        assert.deepEqual([0, 5, 9, 0xb, 0xd].map(at=>isLoopedIn(map, CODE + at)),
            [false, true, true, true, false]);
        assert.ok(isBlockIn(map, CODE + 0xd) && !isBlockIn(map, CODE + 1));
        assert.equal(functionAt(map, CODE + 0xb), CODE);
        for (const outside of [0, 0xfff, 0x3000, 0xfffff000])
        {
            assert.equal(functionAt(map, outside), -1);
            assert.equal(isBlockIn(map, outside), false);
        }
    });

    test(`${bits}-bit: relocations tell pointers from numbers, and end a switch's table`, ()=>{
        const code = laid(0x100, { 0x00: [RET], 0x40: [RET], 0x60: [RET] });
        const data = [...pointer(CODE + 0x40), ...pointer(CODE + 0x60)];
        /** @param {number[]} at */
        const functions = at=>{
            const map = mapOf(imageFile({ bits, base, entry: CODE, sections: [
                { at: CODE, bytes: code, code: true }, { at: DATA, bytes: data },
                { at: RELOCATIONS, bytes: fixups(DATA, at, bits), dropped: true }],
            directories: { 5: [RELOCATIONS, 8 + at.length * 2] } }));
            return [0x40, 0x60].filter(one=>functionAt(map, CODE + one) === CODE + one);
        };
        assert.deepEqual(functions([0]), [0x40]);
        assert.deepEqual(functions([bits / 8]), [0x60]);
        assert.deepEqual(functions([]), [0x40, 0x60], 'none told: every word may be one');
    });

    test(`${bits}-bit: an image cut anywhere or no image is a hint less, never an error`, ()=>{
        const whole = imageFile({ bits, base, entry: CODE, sections: [
            { at: CODE, bytes: laid(0x100, { 0: [0xe8, ...little(0x3b), RET], 0x40: [RET] }),
                code: true },
            { at: DATA, bytes: pointer(CODE + 0x40) }], directories: { 0: [DATA, 40],
            3: [DATA, 0x7ffffff0], 5: [DATA, 0x7ffffff0] } });
        const drawn = random(bits);
        const next = (/** @type {number} */ below)=>Math.floor(drawn() * below);
        let maps = 0;
        for (let round = 0; round < 300; round++)
        {
            const file = whole.slice(0, round % 3 === 0 ? next(whole.length) : whole.length);
            for (let k = 0; k < round % 5 && file.length > 0; k++)
            {
                file[next(Math.min(file.length, 0x200))] = next(256);
            }
            const map = finish(codeMapSteps(readerOf(file)));
            assert.ok(map === null || isCodeMap(map));
            maps += map === null ? 0 : 1;
        }
        assert.ok(maps > 50 && maps < 300, `${maps} of 300 had a map`);
        assert.equal(finish(codeMapSteps(readerOf(new Uint8Array(0)))), null);
    });
}

test('a switch of a 32-bit program names its cases as blocks, up to where its table ends', ()=>{
    const at = CODE + 0x100;
    const code = laid(0x140, {
        0x00: [0xff, 0x24, 0x85, ...little(0x400000 + at)],
        0x20: [RET], 0x30: [RET], 0x40: [RET],
        0x100: [0x20, 0x30].flatMap(one=>little(0x400000 + CODE + one)),
    });
    const map = mapOf(imageFile({ bits: 32, base: 0x400000, entry: CODE,
        sections: [{ at: CODE, bytes: code, code: true }] }));
    assert.deepEqual([0x20, 0x30, 0x40].map(one=>isBlockIn(map, CODE + one)),
        [true, true, false]);
    assert.equal(functionAt(map, CODE + 0x30), CODE, 'cases of the function, no functions');
});

test('a 64-bit switch is followed by a table whose address an earlier block made', ()=>{
    const tableAt = 0x80;
    const code = laid(0x100, {
        // lea r13, [rip + table]; jz +2; and past the branch: movsxd rcx, [r13 + rcx*4];
        // lea rdx, [rip + elsewhere]; add rcx, r13; jmp rcx
        0x00: [0x4c, 0x8d, 0x2d, ...little(tableAt - 7), 0x74, 0x02, NOP, NOP,
            0x49, 0x63, 0x4c, 0x8d, 0x00, 0x48, 0x8d, 0x15, ...little(0x60),
            0x4c, 0x01, 0xe9, 0xff, 0xe1],
        0x30: [RET], 0x40: [RET], 0x50: [RET],
        [tableAt]: [0x30, 0x40].flatMap(one=>little(one - tableAt + 2 ** 32)),
    });
    const map = mapOf(imageFile({ bits: 64, base: 0x140000000, entry: CODE,
        sections: [{ at: CODE, bytes: code, code: true }] }));
    assert.deepEqual([0x30, 0x40, 0x50].map(one=>isBlockIn(map, CODE + one)),
        [true, true, false]);
});

for (const [bits, base] of BASES)
{
    test(`${bits}-bit: a function with x87 or MMX of its own is told apart from its callee`, ()=>{
        const map = mapOf(imageFile({ bits, base, entry: CODE, sections: [{ at: CODE, code: true,
            bytes: laid(0x100, {
                // A call of one that has some; jz over fld1, fstp st; ret. Then movd mm0, eax.
                0x00: [0xe8, ...little(0x3b), 0xe8, ...little(0x56), 0xe8, ...little(0x71), RET],
                0x40: [0x74, 0x04, 0xd9, 0xe8, 0xdd, 0xd8, RET],
                0x60: [0x0f, 0x6e, 0xc0, RET],
                0x80: [NOP, RET] }) }] }));
        assert.deepEqual([0, 0x40, 0x60, 0x80].map(at=>functionAt(map, CODE + at) - CODE),
            [0, 0x40, 0x60, 0x80]);
        assert.deepEqual([0, 0x40, 0x60, 0x80].map(at=>hasX87In(map, CODE + at)),
            [false, true, true, false]);
    });
}

test('what an instruction reads is no function, though relocations point at it', ()=>{
    // As compilers lay a sparse switch out: bytes that pick an entry, then the entries.
    const [bytesAt, tableAt] = [0x60, 0x70];
    const code = laid(0x100, {
        0x00: [0x0f, 0xb6, 0x80, ...little(0x401000 + bytesAt),
            0xff, 0x24, 0x85, ...little(0x401000 + tableAt)],
        0x20: [RET], 0x30: [RET], 0x80: [RET],
        [bytesAt]: [0, 1, 0, 1],
        [tableAt]: [0x20, 0x30].flatMap(one=>little(0x401000 + one)),
    });
    const relocated = [0x03, 0x0a, tableAt, tableAt + 4];
    const map = mapOf(imageFile({ bits: 32, base: 0x400000, entry: CODE, sections: [
        { at: CODE, bytes: code, code: true }, { at: DATA, bytes: little(0x401080) },
        { at: RELOCATIONS, dropped: true, bytes: [...fixups(CODE, relocated, 32),
            ...fixups(DATA, [0], 32)] }],
    directories: { 5: [RELOCATIONS, 26] } }));
    assert.deepEqual([bytesAt, tableAt].map(at=>isBlockIn(map, CODE + at)), [false, false]);
    assert.ok(isWeakIn(map, CODE + 0x80), 'what follows them is found all the same');
});

for (const [bits, base] of BASES)
{
    test(`${bits}-bit: of a packed image the map knows the unpacker alone`, ()=>{
        // The program's own code has room in memory and no byte in the file; the unpacker
        // calls into it, jumps to its entry, and data points at it.
        const [room, stub] = [0x10000, 0x11000];
        const at = (/** @type {number} */ from, /** @type {number} */ to)=>little(
            to - from - 5 + (to < from ? 2 ** 32 : 0));
        const map = mapOf(imageFile({ bits, base, entry: stub, sections: [
            { at: CODE, bytes: [], size: room, code: true },
            { at: stub, code: true, bytes: laid(0x100, {
                0x00: [0xe8, ...at(stub, stub + 0x40), 0xe8, ...at(stub + 5, CODE + 0x500),
                    0xe9, ...at(stub + 10, CODE + 0x1234)],
                0x40: [RET] }) },
            { at: 0x12000, bytes: little(base + CODE + 0x800, bits / 8) }] }));
        assert.equal(functionAt(map, stub + 0x40), stub + 0x40);
        for (let offset = CODE; offset < CODE + room; offset++)
        {
            if (isBlockIn(map, offset) || functionAt(map, offset) !== -1)
            {
                assert.fail(`the map tells of ${offset.toString(16)}, unpacked as it runs`);
            }
        }
    });
}

test('of an address that is no block the map knows, it tells no function', ()=>{
    // Code unpacked over the file's, or one the scan missed: formed as with no map.
    const map = mapOf(imageFile({ bits: 32, base: 0x400000, entry: CODE, sections: [
        { at: CODE, bytes: laid(0x2000, { 0: [NOP, NOP, RET] }), code: true }] }));
    assert.equal(functionAt(map, CODE), CODE);
    assert.deepEqual([1, 2, 3, 0x800, 0x1800].map(one=>functionAt(map, CODE + one)),
        [-1, -1, -1, -1, -1]);
});

for (const name of ['bench-x87.exe', 'bench-x64.exe'])
{
    test(`the map of ${name} answers as a search over what the scan found, at any offset`, ()=>{
        const file = readFileSync(new URL(`../../bench/bin/${name}`, import.meta.url));
        const image = finish(imageSteps(readerOf(file)));
        assert.ok(image);
        const { blocks, marks } = scanCode(image);
        const map = mapOf(file);
        assert.deepEqual(map, packCodeMap({ blocks, marks }), 'the same at each scan');
        assert.ok(marks.some(isStart) && marks.some(isLooped));
        const [from, to] = [blocks[0], blocks[blocks.length - 1]];
        let owner = -1;
        for (let at = from, k = 0; at <= to + 16; at++)
        {
            const here = k < blocks.length && blocks[k] === at ? marks[k++] : 0;
            owner = isStart(here) ? at : owner;
            if (functionAt(map, at) !== (here === 0 ? -1 : owner)
                || isBlockIn(map, at) !== (here !== 0)
                || isLoopedIn(map, at) !== isLooped(here) || isWeakIn(map, at) !== isWeak(here))
            {
                assert.fail(`the map differs at ${at.toString(16)}`);
            }
        }
    });
}

test('a file whose bytes are not here yet is waited for, and the map is the same', ()=>{
    const file = readFileSync(new URL('../../bench/bin/bench-x64.exe', import.meta.url));
    const read = readerOf(file);
    let asked = 0, later = 0;
    const steps = codeMapSteps((offset, into)=>asked++ % 2 === 1 && read(offset, into));
    for (;;)
    {
        const { done, value } = steps.next();
        if (done)
        {
            assert.deepEqual(value, mapOf(file));
            break;
        }
        later += value === 'later' ? 1 : 0;
    }
    assert.ok(later > 2);
});
