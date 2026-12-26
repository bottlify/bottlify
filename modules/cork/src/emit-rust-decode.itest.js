/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the decoder in Rust (`emit-rust/decode.rs`) at both widths: bytes at random, the
 * prefixes, REX and the longer opcodes often among them, decoded as the JavaScript decodes them,
 * field by field, and refused under the same name.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { corpus } from '../../../tools/lib/emit-corpus.mjs';
import { MODE_64, decode } from './decode/decoder.js';
import { flagWordOf } from './decode/flag-word.js';
import { LEFT, MINE } from '../scripts/build-emit-rust.mjs';
import { opcodeText } from './emit-rust-opcodes.js';
import { PLACE_BYTES, createRustEmitter } from './emit-rust.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { tellRegion } from './emit-rust-told.js';
import { formRegion } from './region.js';
import { random } from './testing/sequences.js';

const KINDS = ['', 'reg', 'mem', 'imm', 'rel', '', 'seg', 'x87', 'xmm', 'mm'];
const MODULE = await loadRustEmitter();
/** The operations by their numbers (`tables.rs`). */
const OPERATIONS = [...MINE, ...LEFT];
const FAULTS = ['none', 'halt', 'trap', 'invalid', 'divide'];
const SHORT = 8, LONG = 16, RIP = 32;

/** Two halves as one number. @param {number} low @param {number} high */
const whole = (low, high)=>(high | 0) * 2 ** 32 + low;

/** An operand as the JavaScript's, by its words. @param {Uint32Array} words @param {number} at */
function operandOf(words, at){
    const [kind, size, reg, base, index, told, value, upper] = words.subarray(at, at + 8);
    const way = told >>> 16;
    const name = KINDS[kind];
    return name === 'mem' ? { kind: name, size, base: base | 0, index: index | 0,
        scale: told & 255, disp: whole(value, upper), segment: way & 7,
        addressSize: way & SHORT ? 16 : way & LONG ? 64 : 32, rip: (way & RIP) !== 0 }
        : name === 'imm' ? { kind: name, size, value, upper: size === 8 ? upper : 0 }
            : name === 'rel' ? { kind: name, size, target: whole(value, upper) }
                : name === 'seg' ? { kind: name, reg: value }
                    : { kind: name, size, reg, high: (told >> 8 & 1) !== 0 };
}

/** One of the JavaScript's in that form. @param {any} operand */
function plain(operand){
    const { kind, size, reg, value, upper = value < 0 ? 0xffffffff : 0, target } = operand;
    return kind === 'mem' ? { kind, size, base: operand.base, index: operand.index,
        scale: operand.scale, disp: operand.disp, segment: operand.segment,
        addressSize: operand.addressSize, rip: operand.rip === true }
        : kind === 'imm' ? { kind, size, value: value >>> 0, upper: size === 8 ? upper : 0 }
            : kind === 'rel' ? { kind, size, target }
                : kind === 'seg' ? { kind, reg } : { kind, size, reg, high: operand.high === true };
}

const pages = Math.ceil((PLACE_BYTES + (1 << 20)) / 65536);
const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
const BYTES_AT = 1024, WORDS_AT = 4096, EMITTER_AT = 1 << 16;

for (const bits of [32, 64])
{
    test(`bytes at random decode as the JavaScript decodes them, ${bits} bits`, t=>{
        const { exports, bytes } = createRustEmitter(memory, EMITTER_AT, MODULE);
        const words = new Uint32Array(memory.buffer, WORDS_AT, 40);
        const next = random(bits);
        const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
        const prefixes = [0x66, 0x67, 0xf0, 0xf2, 0xf3, 0x2e, 0x26, 0x64, 0x65];
        const met = { operations: new Set(), refused: new Set() };
        for (let k = 0; k < 600_000; k++)
        {
            const code = Uint8Array.from({ length: 16 }, ()=>pick(256));
            let at = 0;
            for (let left = pick(40) === 0 ? 13 : pick(3); left > 0; left--)
            {
                code[at++] = prefixes[pick(prefixes.length)];
            }
            // A REX byte, and one a prefix after it voids.
            pick(2) === 0 && (code[at++] = 0x40 | pick(16));
            pick(16) === 0 && (code[at++] = prefixes[pick(prefixes.length)]);
            if (pick(2) === 0)
            {
                code[at++] = 0x0f;
                pick(4) === 0 && (code[at] = [0x38, 0x3a, 0xc7][pick(3)]);
            }
            // At either end of 4 GiB too, which a displacement passes.
            const eip = [0x401000, 0, 0xffffffe0][pick(3)];
            bytes.set(code, BYTES_AT);
            const length = exports.decode_one(BYTES_AT, eip, bits === 64 ? 1 : 0, WORDS_AT);
            const one = decode(address=>code[(address - eip) >>> 0] ?? 0, eip,
                bits === 64 ? MODE_64 : undefined);
            const text = ()=>`${Buffer.from(code).toString('hex')} at ${eip.toString(16)}`;
            if ('refused' in one)
            {
                assert.deepEqual([length, opcodeText(words[0])], [0, one.opcode], text());
                met.refused.add(one.opcode);
                continue;
            }
            const { prefixes: told, cc = 255 } = one;
            const flags = words[7];
            const condition = /^(j|set|cmov)/.exec(one.op)?.[1];
            const name = one.cc !== undefined && condition !== undefined ? `${condition}cc`
                : one.op;
            assert.deepEqual({ length, eip: words[1], op: OPERATIONS[words[2]], size: words[3],
                cc: words[5], faults: FAULTS[words[6]], memory: (flags & 1) !== 0,
                rep: (flags & 2) !== 0, repne: (flags & 4) !== 0, operand: (flags & 8) !== 0,
                address: (flags & 16) !== 0, lock: (flags & 32) !== 0,
                segmented: (flags & 64) !== 0,
                rex: words[8], opcode: opcodeText(words[0]),
                flags: flagWordOf({ r: words[9], w: words[10], u: words[11] }),
                operands: Array.from({ length: words[4] }, (_, n)=>operandOf(words, 16 + 8 * n)) },
            { length: one.length, eip: one.eip, op: name, size: one.size, cc, faults: one.faults,
                memory: one.memory, rep: told.rep, repne: told.repne, operand: told.operand,
                address: told.address, lock: told.lock, segmented: told.segment >= 0,
                rex: /** @type {any} */ (told).rex ?? 0, opcode: one.opcode, flags: one.flags,
                operands: one.operands.slice(0, 3).map(plain) }, text());
            met.operations.add(one.op);
        }
        t.diagnostic(`${met.operations.size} operations, ${met.refused.size} opcodes refused`);
        assert.ok(met.operations.size >= 450 && met.refused.size >= 2000, 'few were met');
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a region told is told back the same, its instructions decoded between, ${bits} bits`, t=>{
        const { exports, bytes, words } = createRustEmitter(memory, EMITTER_AT, MODULE);
        const view = new Uint32Array(memory.buffer);
        const met = { regions: 0, switches: 0, before: 0, far: 0 };
        const flat = (/** @type {any} */ blocks)=>blocks.map((/** @type {any} */ { exit })=>exit);
        const told = (/** @type {any} */ region, /** @type {string} */ name)=>{
            const at = tellRegion(region, exports, view, bytes, bits === 64);
            if (typeof at === 'string')
            {
                return;
            }
            const given = view.slice(at.from >>> 2, (at.from >>> 2) + at.count);
            const long = bits === 64 ? 1 : 0;
            assert.equal(exports.retell(at.from, at.count, at.length, long), 0, name);
            // Room for a stub's slot is asked for every block, and taken by those that have one.
            const stubs = region.blocks.filter((/** @type {any} */ { instructions })=>
                instructions.at(-1)?.thunk !== undefined).length;
            assert.equal(words[3], at.count - region.blocks.length + stubs, name);
            assert.deepEqual([...view.subarray(words[2] >>> 2, (words[2] >>> 2) + words[3])],
                [...given.subarray(0, words[3])], name);
            met.regions++;
            met.switches += flat(region.blocks).some((/** @type {any} */ { table })=>table) ? 1 : 0;
            met.before += flat(region.blocks).some((/** @type {any} */ { table })=>
                table?.before !== undefined) ? 1 : 0;
            met.far += flat(region.blocks).some((/** @type {any} */ { targets, next })=>
                [...targets, next].some(to=>to < 0 || to >= 2 ** 32)) ? 1 : 0;
        };
        for (const { name, code, at, entry } of corpus(bits, 60))
        {
            told(formRegion(address=>code[address - at] ?? 0xf4, entry, bits === 64
                ? { mode: MODE_64, translates: ()=>true } : {}), name);
        }
        // Its branches pass either end of 4 GiB: at the start of them, and at the end.
        for (const [entry, code] of /** @type {[number, number[]][]} */ ([
            [0x10, [0x74, 0x80, 0x75, 2, 0x90, 0xc3, 0xc3]],
            [0xfffffff0, [0x74, 0x40, 0x75, 2, 0x90, 0xc3, 0xc3]]]))
        {
            told(formRegion(address=>code[address - entry] ?? 0xf4, entry,
                bits === 64 ? { mode: MODE_64 } : {}), `at ${entry.toString(16)}`);
        }
        // cmp eax, 1; ja out; lea rcx, [rip + table]; movsxd rax, [rcx + rax*4]; add rax, rcx;
        // jmp rax: the index written over by the table's own read.
        const over = [0x83, 0xf8, 1, 0x77, 0x11, 0x48, 0x8d, 0x0d, 11, 0, 0, 0, 0x48, 0x63, 4, 0x81,
            0x48, 1, 0xc8, 0xff, 0xe0, 0xc3, 0xc3, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
        bits === 64 && told(formRegion(address=>over[address - 0x401000] ?? 0xf4, 0x401000,
            { mode: MODE_64 }), 'an index written over');
        t.diagnostic(JSON.stringify(met));
        assert.ok(met.regions >= 300 && met.switches >= 1, JSON.stringify(met));
        assert.ok(bits === 32 || met.far >= 2 && met.before === 1, JSON.stringify(met));
    });
}
