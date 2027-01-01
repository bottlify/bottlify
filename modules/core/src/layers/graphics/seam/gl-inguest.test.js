/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * glDrawArrays from the program's memory in the guest writes the record its JavaScript writes, byte
 * for byte, or leaves the same calls to the host, at both widths: blocks of every kind of array,
 * set and not, strides, sizes and types, rings with room and without. That the record draws what
 * the call would have is `opengl/gl-ring-contract.itest.js`'s gate.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { COMPILED } from './gl-inguest.calls.js';
import * as sources from './gl-inguest.js';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { COMMAND, GL_BLOCK, GL_BOUND, GL_DOUBT, GL_NO_ERROR_KEPT, GL_POINTERS,
    GL_RECORD_BYTES, SHADOW } from './block.js';
import { TEB64_GL_CONTEXT, TEB_GL_CONTEXT } from './routines/assemble.js';
import { GL_COMMANDS } from '../opengl/commands.js';
import { GL } from '../opengl/constants.js';
import { glCommandCode } from './routines/gl-command.js';
import { MODE_64, decode } from '../../../../../cork/src/decode/decoder.js';
import { callerFrameAt } from '../../win32/kernel32/routine-frames.js';
import '../../../../scripts/guest-code/loaded.mjs';

const { same, sameAt64 } = equivalence(COMPILED, sources);
const HANDED = { host: ()=>0x1234 };

test('the offsets the guest code reads are the block\'s', async()=>{
    const text = await readFile(new URL('./gl-inguest.js', import.meta.url), 'utf8');
    /** @param {string} name */
    const literal = name=>Number(new RegExp(`^const ${name} = (\\d+);`, 'm').exec(text)?.[1]);
    const expected = { ARRAYS: GL_BLOCK.ARRAYS, CLIENT_ARRAYS: GL_BLOCK.CLIENT_ARRAYS,
        COMMANDS: SHADOW.COMMANDS, COMMAND_BYTES: SHADOW.COMMAND_BYTES,
        COMMAND_HEAD: SHADOW.COMMAND_HEAD, POINTERS: GL_POINTERS.AT,
        POINTER_BYTES: GL_POINTERS.WORDS * 4, POINTER_BUFFER: GL_POINTERS.BUFFER * 4,
        KIND_NORMAL: GL_POINTERS.KIND.NORMAL, KIND_GENERIC: GL_POINTERS.KIND.GENERIC,
        DOUBT: GL_DOUBT.CALL, PRIMITIVE: GL_BLOCK.PRIMITIVE, NO_ERROR_KEPT: GL_NO_ERROR_KEPT,
        SLOT: GL_COMMANDS.commandSlot('glDrawArrays'),
        HEADER: COMMAND.ARGS + 4 * GL_COMMANDS.COMMANDS.glDrawArrays.args,
        ELEMENT_BUFFER: GL_BLOCK.ELEMENT_BUFFER,
        IMAGE_SLOT: GL_COMMANDS.commandSlot('glTexSubImage2D'),
        IMAGE_HEADER: COMMAND.ARGS + 4 * GL_COMMANDS.COMMANDS.glTexSubImage2D.args,
        UNPACK_ALIGNMENT: GL_BOUND.UNPACK_ALIGNMENT, UNPACK_ROW: GL_BOUND.UNPACK_ROW,
        UNPACK_OTHER: GL_BOUND.UNPACK_OTHER,
        COPIED_SLOT: GL_COMMANDS.commandSlot('glDrawElementsCopied'),
        LIST: COMMAND.ARGS + 4 * GL_COMMANDS.COMMANDS.glDrawElementsCopied.args,
        MOST_BYTES: GL_RECORD_BYTES,
        TEB_CONTEXT: TEB_GL_CONTEXT, TEB64_CONTEXT: TEB64_GL_CONTEXT };
    for (const [name, value] of Object.entries(expected))
    {
        assert.equal(literal(name), value, name);
    }
});

const TEB = DATA;
const BLOCK = DATA + 0x2000;
const RING = DATA + 0x4000;
const VERTICES = DATA + 0x8000;
const VERTEX_BYTES = 0x3000;
const TYPES = [GL.FLOAT, GL.FLOAT, GL.UNSIGNED_BYTE, GL.BYTE, GL.SHORT, GL.UNSIGNED_SHORT, GL.INT,
    GL.UNSIGNED_INT, GL.DOUBLE, 0x8368];

/**
 * A thread, its context's block with arrays of any kind, a ring and vertices.
 *
 * @param {() => number} next @param {boolean} plain  arrays near each other, as a program's are
 * @returns {[number, Uint8Array][]}
 */
function memoryOf(next, plain){
    const block = new Uint8Array(0x1000);
    const view = new DataView(block.buffer);
    /** @param {number} at @param {number} value */
    const put = (at, value)=>view.setUint32(at, value >>> 0, true);
    const pick = (/** @type {readonly number[]} */ list)=>list[next() % list.length];
    const enabled = 1 | next() & 0x070f | (plain ? 0 : next() % 6 === 0 ? 1 << 16 : 0);
    put(GL_BLOCK.ARRAYS, next() % 12 === 0 ? enabled & ~1 : enabled);
    put(GL_BLOCK.CLIENT_ARRAYS, next() % 3 === 0 ? next() : 0xffffffff);
    put(SHADOW.COMMANDS, RING);
    put(SHADOW.COMMAND_BYTES, 0x3000);
    put(SHADOW.COMMAND_HEAD, next() % 8 === 0 ? 0x2fe0 : 4 * (next() % 64));
    const near = VERTICES + next() % (plain ? 0x800 : VERTEX_BYTES);
    for (let array = 0; array < 16; array++)
    {
        const at = GL_POINTERS.AT + array * GL_POINTERS.WORDS * 4;
        const kind = next() % 20 === 0 ? 0 : array >= 8 ? GL_POINTERS.KIND.TEXTURE
            : array === 0 ? pick([1, 5]) : array === 2 ? 2 : array === 3 ? 3 : 5;
        const size = next() % 30 === 0 ? 0x80e1 : 1 + next() % 4;
        const type = plain ? GL.FLOAT : pick(TYPES);
        const stride = pick(plain ? [0, 36] : [0, 0, 12, 36, 64, 5000, 0xffffffff]);
        const address = next() % 30 === 0 ? 0 : near + next() % (plain ? 24 : 600);
        const args = kind === 2 ? [type, stride, address]
            : kind === 5 ? [array, size, type, 0, stride, address] : [size, type, stride, address];
        put(at, kind);
        args.forEach((value, k)=>put(at + 4 + 4 * k, value));
        put(at + GL_POINTERS.BUFFER * 4, next() % 25 === 0 ? 7 : 0);
    }
    const teb = new Uint8Array(0x1300);
    const context = next() % 40 === 0 ? 0 : BLOCK;
    new DataView(teb.buffer).setUint32(TEB_GL_CONTEXT, context, true);
    new DataView(teb.buffer).setUint32(TEB64_GL_CONTEXT, context, true);
    return [[TEB, teb], [BLOCK, block],
        [VERTICES, Uint8Array.from({ length: VERTEX_BYTES + 0x800 }, ()=>next())]];
}

test('glDrawArrays in the guest writes the record its JavaScript writes, or leaves the draw', ()=>{
    const next = random(47);
    const taken = { near: 0, any: 0 };
    for (let round = 0; round < 1500; round++)
    {
        const plain = round % 2 === 0;
        const input = { stack: [next() % 10, next() % 3 === 0 ? next() % 9 : 0,
            next() % 20 === 0 ? pickCount(next) : 3 + next() % 12], teb: TEB,
        memory: memoryOf(next, plain) };
        same('glDrawArrays', input, HANDED);
        const { handedOver } = sameAt64('glDrawArrays', input, HANDED);
        taken[plain ? 'near' : 'any'] += handedOver ? 0 : 1;
    }
    assert.ok(taken.near > 200 && taken.near < 700, `${taken.near} of 750 taken`);
    assert.ok(taken.any > 20 && taken.any < 500, `${taken.any} of 750 taken`);
});

test('glDrawElements in the guest writes its JavaScript\'s record, or leaves the draw', ()=>{
    const next = random(53);
    const INDICES = DATA + 0x10000;
    const taken = { near: 0, any: 0 };
    for (let round = 0; round < 1500; round++)
    {
        const plain = round % 2 === 0;
        const type = next() % 40 === 0 ? 0x1402 : [0x1401, 0x1403, 0x1403, 0x1405][next() % 4];
        const width = type === 0x1401 ? 1 : type === 0x1405 ? 4 : 2;
        const count = next() % 20 === 0 ? pickCount(next) : 3 + next() % 200;
        const reach = plain ? 40 : 1 + next() % 300;
        const list = new Uint8Array(0x8000);
        for (let k = 0; k < 400; k++)
        {
            const index = next() % 400 === 0 ? 0xffffffff : next() % reach;
            list.set([index & 255, index >>> 8 & 255, index >>> 16 & 255, index >>> 24]
                .slice(0, width), k * width);
        }
        const memory = memoryOf(next, plain);
        new DataView(memory[1][1].buffer).setUint32(GL_BLOCK.ELEMENT_BUFFER,
            next() % 20 === 0 ? 3 : 0, true);
        const input = { teb: TEB, stack: [next() % 10, count, type,
            next() % 40 === 0 ? 0 : INDICES], memory: /** @type {[number, Uint8Array][]} */ ([...memory, [INDICES, list]]) };
        same('glDrawElements', input, HANDED);
        const { handedOver } = sameAt64('glDrawElements', input, HANDED);
        taken[plain ? 'near' : 'any'] += handedOver ? 0 : 1;
    }
    assert.ok(taken.near > 200 && taken.near < 700, `${taken.near} of 750 taken`);
    assert.ok(taken.any > 20 && taken.any < 600, `${taken.any} of 750 taken`);
});

test('glTexSubImage2D in the guest writes its JavaScript\'s record, or leaves the image', ()=>{
    const next = random(71);
    const PIXELS = DATA + 0x10000;
    const pick = (/** @type {any[]} */ list)=>list[next() % list.length];
    let taken = 0;
    for (let round = 0; round < 800; round++)
    {
        const memory = memoryOf(next, true);
        const view = new DataView(memory[1][1].buffer);
        const often = (/** @type {number} */ usual, /** @type {number[]} */ others)=>
            (next() % 12 === 0 ? pick(others) : usual);
        view.setUint32(GL_BOUND.UNPACK_ALIGNMENT, often(pick([1, 2, 4, 8]), [0, 3, 16]), true);
        view.setUint32(GL_BOUND.UNPACK_ROW, often(0, [20, 64, 5000]), true);
        view.setUint32(GL_BOUND.UNPACK_OTHER, often(0, [1]), true);
        const pixels = Uint8Array.from({ length: 0x8000 }, ()=>next() & 255);
        const [format, type] = pick([[GL.RGBA, GL.UNSIGNED_BYTE],
            [0x80e1, GL.UNSIGNED_BYTE], [GL.RGB, GL.UNSIGNED_BYTE], [GL.ALPHA, GL.UNSIGNED_BYTE],
            [GL.LUMINANCE_ALPHA, GL.UNSIGNED_BYTE], [GL.RGB, 0x8363], [0x80e1, 0x8367],
            [GL.RGBA, 0x8033], [GL.RGBA, GL.FLOAT]]);
        const input = { teb: TEB, stack: [often(GL.TEXTURE_2D, [GL.TEXTURE_3D]), next() % 3,
            next() % 8, next() % 8, often(1 + next() % 40, [0, 0xffffffff, 2000]),
            often(1 + next() % 40, [0, 0xffffffff]), format, type, often(PIXELS, [0])],
        memory: /** @type {[number, Uint8Array][]} */ ([...memory, [PIXELS, pixels]]) };
        same('glTexSubImage2D', input, HANDED);
        taken += sameAt64('glTexSubImage2D', input, HANDED).handedOver ? 0 : 1;
    }
    assert.ok(taken > 200 && taken < 700, `${taken} of 800 taken`);
});

/** A count at an edge. @param {() => number} next */
const pickCount = next=>[0, 1, 0xffffffff, 4096, 4097, 0x7fffffff][next() % 6];

test('the caller\'s frame is read at every instruction of the routine a 64-bit process runs', ()=>{
    const AT = 0x10000;
    const code = glCommandCode(AT, AT - 0x100, 'glDrawArrays', 64);
    const instructionAt = (/** @type {number} */ at)=>/** @type {any} */ (decode(
        address=>code[address - AT] ?? 0, at, MODE_64));
    let read = 0;
    for (let at = AT; at < AT + code.length; at += instructionAt(at).length)
    {
        assert.notEqual(callerFrameAt(instructionAt, { from: AT, to: AT + code.length }, at), null,
            `+${at - AT}`);
        read++;
    }
    assert.ok(read > 250, `${read} instructions`);
});

test('glGetError in the guest answers none only where the host said so, with no doubt raised', ()=>{
    for (const context of [0, BLOCK])
    {
        for (let bits = 0; bits < 8; bits++)
        {
            const teb = new Uint8Array(0x1300);
            new DataView(teb.buffer).setUint32(TEB_GL_CONTEXT, context, true);
            new DataView(teb.buffer).setUint32(TEB64_GL_CONTEXT, context, true);
            const block = new Uint32Array(0x400);
            block[GL_NO_ERROR_KEPT >> 2] = bits & 1;
            block[GL_DOUBT.CALL >> 2] = bits & 2 ? 47 : 0;
            block[GL_BLOCK.PRIMITIVE >> 2] = bits & 4 ? 5 : 0;
            const input = { stack: [], teb: TEB,
                memory: /** @type {[number, Uint8Array][]} */ ([[TEB, teb],
                    [BLOCK, new Uint8Array(block.buffer)]]) };
            const mine = context !== 0 && bits === 1;
            const { handedOver } = same('glGetError', input, HANDED);
            assert.equal(handedOver, !mine, `${context} ${bits}`);
            assert.equal(sameAt64('glGetError', input, HANDED).handedOver, !mine);
        }
    }
});
