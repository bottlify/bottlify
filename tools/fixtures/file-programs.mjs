/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs over files and their views, written as a list of steps and built for
 * either width: calls whose answers later steps use, words read and written
 * through a pointer, and a journal of what was seen, which the program leaves
 * in a file for the test to read.
 */

import { mkdtemp, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExe } from './make-pe.mjs';
import { fileFetcher, writeBundle } from '../../modules/core/src/bundle-node.js';

/** How many words of the journal an exception takes (`catches`). */
const CAUGHT = 5;

/** What hands an exception to the program, by how it `catches` it. */
const CATCHERS = { filter: 'SetUnhandledExceptionFilter',
    vectored: 'AddVectoredExceptionHandler' };

/** What a variable holds: an answer, or a structure a call fills. */
const VARIABLE = 256;

/** Where a program leaves its journal. */
export const JOURNAL = 'C:\\journal.bin';

/**
 * A step's operand: a number, the text of a string constant, a variable an
 * earlier call answered into (`plus` bytes on), or the address of one (`v:`, its name).
 *
 * @typedef {number | { text: string } | { of: string, plus?: number }
 *     | { to: string }} Operand
 */

/**
 * @typedef {{ call: string, dll?: string, with: Operand[], into?: string, note?: boolean }
 *     | { peek: string, at: number } | { poke: string, at: number, value: number }
 *     | { catches: 'filter' | 'vectored' } | { note: string }
 *     | { sweep: string, at: number, stride: number, count: number }} Step
 *     `sweep`: the sum of `count` words `stride` bytes apart, noted. `catches`: from here
 *     an exception ends the program, noted here by its top-level filter or a vectored
 *     handler: its code, how many parameters, the first
 *     three (`CAUGHT` words, zeros where there was none).
 */

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * The program that takes `steps` in turn, writes its journal - the low word of every
 * answer noted and every word peeked - and exits with 0.
 *
 * @param {32 | 64} bits @param {Step[]} steps @param {string} [journal]
 * @param {{ imageBase?: number, carried?: number }} [options]  where it asks to lie, below
 *     2 GiB, and how many bytes it carries that nothing reads
 */
export function programOf(bits, steps, journal = JOURNAL, { imageBase, carried = 0 } = {}){
    const wide = bits === 64;
    const pointer = bits / 8;
    /** @type {Step[]} */
    const all = [...steps,
        { call: 'CreateFileA', with: [{ text: journal }, 0x40000000, 0, 0, 2, 0, 0], into: 'out' },
        { call: 'WriteFile', with: [{ of: 'out' }, { to: 'journal' },
            4 * steps.reduce((sum, step)=>sum + ('catches' in step ? CAUGHT
                : 'call' in step || 'poke' in step ? 0 : 1), 0),
            { to: 'done' }, 0] },
        { call: 'CloseHandle', with: [{ of: 'out' }] },
        { call: 'ExitProcess', with: [0] }];
    /** @type {Record<string, number[]>} */
    const data = { done: [0, 0, 0, 0],
        journal: new Array(4 * CAUGHT * (steps.length + 1)).fill(0),
        ...carried > 0 ? { carried: new Array(carried).fill(0x5a) } : {} };
    /** Each function called, by its library. @type {Map<string, string>} */
    const calls = new Map();
    /** @type {Map<string, string>} */
    const texts = new Map();
    for (const step of all)
    {
        if ('catches' in step)
        {
            calls.set(CATCHERS[step.catches], 'KERNEL32.dll');
        }
        if (!('call' in step))
        {
            continue;
        }
        calls.set(step.call, step.dll ?? 'KERNEL32.dll');
        for (const name of step.into === undefined ? [] : [`v:${step.into}`])
        {
            data[name] ??= new Array(VARIABLE).fill(0);
        }
        for (const one of step.with)
        {
            if (typeof one === 'object' && 'text' in one && !texts.has(one.text))
            {
                texts.set(one.text, `t:${texts.size}`);
                data[`t:${texts.size - 1}`] = [...one.text].map(c=>c.charCodeAt(0)).concat(0);
            }
            if (typeof one === 'object' && 'to' in one && one.to.startsWith('v:'))
            {
                data[one.to] ??= new Array(VARIABLE).fill(0);
            }
        }
    }
    /** @type {Record<string, string[]>} */
    const imports = {};
    for (const [name, dll] of calls)
    {
        (imports[dll] ??= []).push(name);
    }
    return buildExe({
        bits, data, imageBase, codeSize: 256 + all.length * 200, imports,
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const out = wide ? [0x48, 0x83, 0xec, 0x68] : [];
            // An absolute address: the image lies below 2 GiB and does not move.
            const abs = (/** @type {number} */ address)=>[...(wide ? [0x04, 0x25] : [0x05]),
                ...u32(address)];
            const rex = wide ? [0x48] : [];
            /** The operand in eax or rax. @param {Operand} one */
            const load = one=>{
                if (typeof one === 'object' && 'of' in one)
                {
                    out.push(...rex, 0x8b, ...abs(at(`v:${one.of}`)));
                    if (one.plus)
                    {
                        out.push(...rex, 0x05, ...u32(one.plus));
                    }
                    return;
                }
                const value = typeof one === 'number' ? one
                    : at('text' in one ? /** @type {string} */ (texts.get(one.text)) : one.to);
                if (value >= 2 ** 32)
                {
                    out.push(0x48, 0xb8, ...u32(value), ...u32(value / 2 ** 32)); // mov rax, imm64
                    return;
                }
                out.push(...rex, 0xc7, 0xc0, ...u32(value));
            };
            let noted = 0;
            const note = ()=>{
                out.push(0x89, ...abs(at('journal') + 4 * noted++));
            };
            /** Where the handler's address goes, and the journal's word it notes from. */
            let caught = { patch: -1, word: 0 };
            let tail = 0;
            for (const [turn, step] of all.entries())
            {
                if (turn === steps.length)
                {
                    tail = out.length;
                }
                if ('catches' in step)
                {
                    // SetUnhandledExceptionFilter(handler) or (1, handler)
                    const second = step.catches === 'vectored';
                    out.push(...wide ? second ? [0xb9, 1, 0, 0, 0, 0xba] : [0xb9] : [0x68]);
                    caught = { patch: out.length, word: noted };
                    out.push(0, 0, 0, 0, ...second && !wide ? [0x6a, 1] : [], 0xff,
                        ...(wide ? [0x14, 0x25] : [0x15]), ...u32(iat(CATCHERS[step.catches])));
                    noted += CAUGHT;
                    continue;
                }
                if ('call' in step)
                {
                    const order = step.with.map((one, index)=>({ one, index }));
                    for (const { one, index } of wide ? order : order.reverse())
                    {
                        load(one);
                        // Beside the call's frame on x64, in the four registers too.
                        out.push(...wide ? [0x48, 0x89, 0x84, 0x24, ...u32(index * pointer)]
                            : [0x50]);
                    }
                    if (wide)
                    {
                        out.push(0x48, 0x8b, 0x0c, 0x24, 0x48, 0x8b, 0x54, 0x24, 0x08,
                            0x4c, 0x8b, 0x44, 0x24, 0x10, 0x4c, 0x8b, 0x4c, 0x24, 0x18);
                    }
                    out.push(0xff, ...(wide ? [0x14, 0x25] : [0x15]), ...u32(iat(step.call)));
                    if (step.into !== undefined)
                    {
                        out.push(...rex, 0x89, ...abs(at(`v:${step.into}`)));
                    }
                    continue;
                }
                if ('sweep' in step)
                {
                    load({ of: step.sweep, plus: step.at });
                    out.push(0xb9, ...u32(step.count), 0x31, 0xd2, //  mov ecx, count; xor edx, edx
                        0x03, 0x10, ...rex, 0x05, ...u32(step.stride), // add edx, [eax]; add eax
                        0xff, 0xc9, 0x75, wide ? 0xf4 : 0xf5, //       dec ecx; jnz
                        0x89, 0xd0); //                                mov eax, edx
                    note();
                    continue;
                }
                load({ of: 'peek' in step ? step.peek : 'poke' in step ? step.poke : step.note });
                if ('peek' in step)
                {
                    out.push(0x8b, 0x80, ...u32(step.at));
                }
                if ('poke' in step)
                {
                    out.push(0xc7, 0x80, ...u32(step.at), ...u32(step.value));
                    continue;
                }
                note();
            }
            if (caught.patch >= 0)
            {
                out.splice(caught.patch, 4, ...u32(code(out.length)));
                // The record of the EXCEPTION_POINTERS handed over, then on as the program ends.
                out.push(...wide ? [0x48, 0x83, 0xec, 0x68, 0x48, 0x8b, 0x01]
                    : [0x8b, 0x44, 0x24, 0x04, 0x8b, 0x00]);
                const fields = wide ? [0, 0x18, 0x20, 0x28, 0x30] : [0, 0x10, 0x14, 0x18, 0x1c];
                for (const [k, field] of fields.entries())
                {
                    const to = at('journal') + 4 * (caught.word + k);
                    out.push(0x8b, 0x88, ...u32(field), //      mov ecx, [eax + field]
                        0x89, ...(wide ? [0x0c, 0x25] : [0x0d]), ...u32(to));
                }
                out.push(0xe9, ...u32(tail - out.length - 5));
            }
            return out;
        },
    });
}

/** The words a journal holds. @param {Uint8Array | null} bytes */
export const wordsOf = bytes=>(bytes === null ? null : Array.from(
    { length: bytes.length >> 2 }, (_, k)=>new DataView(bytes.buffer, bytes.byteOffset)
        .getUint32(k * 4, true)));

/** A file's word at `offset` in `patterned`: every word its own. @param {number} offset */
export const wordAt = offset=>Math.imul(offset >>> 2, 0x9e3779b1) >>> 0;

/** What a sweep over `patterned` notes. @param {number} at @param {number} stride
 * @param {number} count */
export function sweptOf(at, stride, count){
    let sum = 0;
    for (let k = 0; k < count; k++)
    {
        sum = sum + wordAt(at + k * stride) >>> 0;
    }
    return sum;
}

/** `length` bytes that say where they lie. @param {number} length */
export function patterned(length){
    const words = new Uint32Array(Math.ceil(length / 4));
    for (let k = 0; k < words.length; k++)
    {
        words[k] = Math.imul(k, 0x9e3779b1);
    }
    return new Uint8Array(words.buffer, 0, length);
}

/**
 * A bundle of `files`, its fetcher counting the bytes read: `local` answers at
 * once as a file on this device does. While `read.broken` every read of it fails.
 *
 * @param {Record<string, Uint8Array>} files
 * @param {{ local?: boolean, blockSize?: number, store?: boolean,
 *     retry?: { attempts: number } }} [options]
 */
export async function countedBundle(files, { local = true, retry, ...options } = {}){
    const root = await mkdtemp(join(tmpdir(), 'btl-view-'));
    const out = await mkdtemp(join(tmpdir(), 'btl-view-out-'));
    for (const [name, bytes] of Object.entries(files))
    {
        await mkdir(join(root, name, '..'), { recursive: true });
        await writeFile(join(root, name), bytes);
    }
    const path = join(out, 'bundle.btl');
    await writeBundle({ root, output: path, store: true, ...options });
    const handle = await open(path, 'r');
    const inner = fileFetcher(handle);
    const read = { bytes: 0, calls: 0, broken: false };
    const alive = ()=>{
        if (read.broken)
        {
            throw new Error('the bundle cannot be read');
        }
    };
    /** @type {import('../../modules/core/src/bundle-fetch.js').BundleFetch} */
    const fetch = async(offset, places)=>{
        alive();
        read.calls++;
        read.bytes += places.reduce((/** @type {number} */ sum, one)=>
            sum + (typeof one === 'number' ? 0 : one.length), 0);
        await inner(offset, places);
    };
    if (local)
    {
        fetch.now = (offset, into)=>{
            alive();
            read.calls++;
            read.bytes += into.length;
            return /** @type {NonNullable<typeof inner.now>} */ (inner.now)(offset, into);
        };
    }
    return {
        read,
        bundle: { fetch, prefix: '', prefetch: false, store: null,
            ...retry ? { retry } : {}, ...local ? { local } : {} },
        cleanup: async()=>{
            await handle.close();
            await rm(root, { recursive: true, force: true });
            await rm(out, { recursive: true, force: true });
        },
    };
}
