/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Vulkan runtime over guest memory that is a byte array and a GPU that is
 * the recording double, for the tests.
 *
 * A program's side of every call is a structure in memory and a pointer to
 * it, so the fixture is mostly a way to lay structures out: `put` takes a
 * layout and named fields and returns the address, and a field's width comes
 * from how the value is spelled -- a number is a dword, `quad(n)` two, `single(x)`
 * the bits of a float. Anything not named is zero, which is what a program's
 * zero-initialised structure has.
 */

import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createVulkan } from './runtime.js';
import { structsAt } from './structs.js';
import { fieldOf } from '../../../system/layout.js';
import { wholeAddress } from '../../../system/address.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';

/** Where the fixture's memory starts: a program never hands out address zero, and a 64-bit
 * one's lies past 4 GiB, where an address cut to a dword is not there. */
const RAM_BASE = { 4: 0x00100000, 8: 0x1_0010_0000 };
const RAM_SIZE = 4 << 20;

/** @typedef {{ u64: number } | { f32: number } | number} FieldValue */

/** @param {number} value @returns {{ u64: number }} */
export const quad = value=>({ u64: value });
/** @param {number} value @returns {{ f32: number }} */
export const single = value=>({ f32: value });

/**
 * @param {{ screen?: { width: number, height: number },
 *           compressedTextures?: boolean,
 *           openDevice?: () => Promise<void> | null,
 *           pointerSize?: 4 | 8,
 *           make?: typeof createVulkan }} [options]  `make`: what builds the root, for one
 *     a machine's own graphics builds.
 */
export function createFixture(options = {}){
    const ram = new Uint8Array(RAM_SIZE);
    const pointerSize = options.pointerSize ?? 4;
    const base = RAM_BASE[pointerSize];
    const guest = portOver(ram, {}, pointerSize, base);
    let next = base + 0x1000;

    const gpu = createFakeDevice();
    /** @type {import('../webgpu/contract.js').PresentedFrame[]} */
    const presented = [];
    /** @type {any} */
    let backend = null;
    /** @type {string[]} */
    const divergences = [];
    /** @type {[number, number][]} */
    const resolutions = [];

    /** @type {[number, boolean][]} */
    const shownIn = [];
    /** @type {any[]} */
    const makers = [];
    const vulkan = (options.make ?? createVulkan)({
        guest,
        shownIn: (window, fullscreen, maker)=>{
            shownIn.push([window, fullscreen]);
            makers.push(maker);
        },
        backend: ()=>{
            backend ??= createBackend({
                scratches: testScratch,
                device: gpu.device,
                queue: gpu.queue,
                presentTo: frame=>presented.push({ ...frame }),
                now: ()=>0,
            });
            return backend;
        },
        screen: ()=>options.screen ?? { width: 4, height: 4 },
        resolution: (width, height)=>resolutions.push([width, height]),
        divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
        compressedTextures: options.compressedTextures,
        openDevice: options.openDevice,
        adapter: ()=>({ vendor: 'test', description: 'the recording device' }),
    });

    /**
     * @param {number} bytes
     * @returns {number} an address, 16-aligned so an eight-byte field is aligned
     */
    const alloc = bytes=>{
        const at = next;
        next += (bytes + 15) & ~15;
        return at;
    };

    /**
     * @param {number} at
     * @param {Readonly<Record<string, number>>} layout  one of `structsAt`'s, whose pointers
     *     are written at the width
     * @param {Record<string, FieldValue>} fields
     * @returns {number} the address
     */
    const putAt = (at, layout, fields)=>{
        for (const [name, value] of Object.entries(fields))
        {
            const offset = layout[name];
            if (offset === undefined)
            {
                throw new Error(`no field ${name} in that layout`);
            }
            if (typeof value === 'number' && fieldOf(layout, name)?.kind === 'ptr')
            {
                guest.setPtr(at + offset, value);
            }
            else if (typeof value === 'number')
            {
                guest.set32(at + offset, value);
            }
            else if ('u64' in value)
            {
                guest.set64(at + offset, value.u64);
            }
            else
            {
                guest.setF32(at + offset, value.f32);
            }
        }
        return at;
    };

    /**
     * @param {Readonly<Record<string, number>>} layout
     * @param {Record<string, FieldValue>} fields
     * @returns {number} the address
     */
    const put = (layout, fields)=>putAt(alloc(layout.SIZE), layout, fields);

    /** @param {readonly number[]} values @returns {number} an array of dwords */
    const u32s = values=>{
        const at = alloc(Math.max(4, values.length * 4));
        values.forEach((value, index)=>guest.set32(at + index * 4, value));
        return at;
    };

    /** @param {readonly number[]} values @returns {number} an array of qwords */
    const u64s = values=>{
        const at = alloc(Math.max(8, values.length * 8));
        values.forEach((value, index)=>guest.set64(at + index * 8, value));
        return at;
    };

    /** @param {string} value @returns {number} a NUL-terminated string */
    const str = value=>{
        const encoded = new TextEncoder().encode(`${value}\0`);
        const at = alloc(encoded.length);
        guest.setBytes(at, encoded);
        return at;
    };

    /** @param {readonly number[]} values @returns {number} an array of pointers or of
     *     dispatchable handles */
    const ptrs = values=>{
        const at = alloc(Math.max(pointerSize, values.length * pointerSize));
        for (let index = 0; index < values.length; index++)
        {
            guest.setPtr(at + index * pointerSize, values[index]);
        }
        return at;
    };

    /** @param {readonly string[]} values @returns {number} an array of string pointers */
    const strs = values=>ptrs(values.map(str));

    /**
     * Calls a command as the guest would, with the arguments already split
     * into stack words: a 64-bit handle is passed as `quad(handle)` and becomes
     * two words.
     *
     * @param {string} name
     * @param {...(number | { u64: number })} args
     * @returns {any}  a number, or its promise where the call waits
     */
    const call = (name, ...args)=>{
        /** @type {number[]} */
        const words = [];
        for (const arg of args)
        {
            if (typeof arg === 'number')
            {
                words.push(wholeAddress(arg));
            }
            else
            {
                words.push(arg.u64 >>> 0, Math.floor(arg.u64 / 0x100000000));
            }
        }
        return vulkan.handlers[name](words);
    };

    return {
        vulkan,
        gpu,
        presented,
        shownIn,
        makers,
        divergences,
        resolutions,
        guest,
        alloc,
        put,
        putAt,
        u32s,
        u64s,
        ptrs,
        structs: structsAt(pointerSize),
        str,
        strs,
        call,
        /** @param {number} address */
        u32: address=>guest.u32(address),
        /** @param {number} address  a pointer, or a dispatchable handle */
        ptr: address=>guest.ptr(address),
        /** @param {number} address */
        u64: address=>Number(guest.u64(address)),
        /** An out-parameter slot. */
        out: ()=>alloc(8),
    };
}
