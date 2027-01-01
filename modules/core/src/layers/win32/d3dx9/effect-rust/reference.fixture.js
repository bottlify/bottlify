/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { freshSpace } from '../../../cache/testing.fixture.js';
import { guestOf, oleEnv } from '../../ole32/wide-ole.fixture.js';
import { IID_ID3DXEFFECT } from '../effect.js';
import { GetTechnique } from '../effect-commit.js';
import { Resolve, SetFloat } from '../effect-setters.js';
import { createD3dxFunctions } from '../functions.js';

const HIGH = 2 ** 32;
const DEVICE = [44, 49, 51, 53, 57, 65, 67, 69, 79, 89, 92, 94, 96, 98, 107, 109, 111, 113];
/** @param {number} x */
const high = x=>Math.floor(x / HIGH);
/** @typedef {{ handler: (args: number[]) => number | Promise<number> }} Handler */
/** @typedef {{ D3DXCreateEffect: Handler, D3DXCreateEffectPool: Handler }} Functions */
/** @typedef {{ name: string, invoke: (self: unknown, args: number[]) =>
 *     number | Promise<number> }} Method */

/**
 * @param {4 | 8} width
 * @param {(width: 4 | 8, base: number) => any} processAt  graphics' (`seam/wide.fixture.js`), a
 *     layer of its own: the test's to bring
 */
export function reference(width, processAt){
    const process = processAt(width, width === 8 ? HIGH + 0x20000000 : 0x90000000);
    const guest = guestOf(process);
    const { ole } = oleEnv(process);
    const code = process.allocateFar(128);
    function object(){
        const table = process.allocateFar(width * 128);
        const at = process.allocateFar(width);
        guest.setPtr(at, table);
        for (let i = 0; i < 128; i++)
        {
            guest.setPtr(table + i * width, code + i);
        }
        return at;
    }
    const device = object();
    const manager = object();
    const blocks = Array.from({ length: 8 }, object);
    let madeBlocks = 0;
    const proposal = ()=>blocks[madeBlocks];
    const texture = object();
    const shader = process.allocate(32);
    const out = process.allocateFar(256);
    /** @type {number[]} */
    const calls = [];
    /** @type {number[]} */
    const addRefs = [];
    /** @param {{ entry: number, args: number[] }} step */
    async function callGuest({ entry, args: [on, ...args] }){
        const slot = entry - code;
        if (slot === 91 || slot === 106)
        {
            guest.set32(args[1], shader);
            return 0;
        }
        if (slot === 1)
        {
            addRefs.push(on);
            return 0;
        }
        if (slot === 2 && !blocks.includes(on))
        {
            return 0;
        }
        const method = on === manager ? DEVICE[slot - 3] : slot;
        let [a = 0, b = 0, c = 0] = args;
        let address = 0;
        let units = 0;
        if (method === 61)
        {
            const block = blocks[madeBlocks++];
            guest.setPtr(a, block);
            a = block;
            b = high(a);
        }
        else if (method === 44 || method === 51 || method === 49)
        {
            units = method === 44 ? 16 : method === 51 ? 26 : 17;
            address = method === 49 ? a : b;
            a = method === 49 ? 0 : a;
            b = 0;
        }
        else if ([94, 96, 98, 109, 111, 113].includes(method))
        {
            units = c * (method === 98 || method === 113 ? 1 : 4);
            address = b;
            b = c;
            c = 0;
        }
        else if (method === 65)
        {
            c = high(b);
        }
        else if (method === 92 || method === 107)
        {
            b = high(a);
        }
        calls.push(slot, on >>> 0, high(on), a >>> 0, b >>> 0, c >>> 0, units);
        for (let i = 0; i < units; i++)
        {
            calls.push(guest.u32(address + i * 4));
        }
        return 0;
    }
    const host = { guest, heap: { allocate: process.allocate, free: ()=>true },
        vtables: ole.vtables, currentThread: ()=>undefined, callGuest,
        compiles: freshSpace('d3dx-compiles'), images: freshSpace('d3dx-images') };
    const made = createD3dxFunctions(/** @type {Parameters<typeof createD3dxFunctions>[0]} */
        (/** @type {unknown} */ (host)));
    const functions = /** @type {Functions} */ (/** @type {unknown} */ (made));

    /** @param {string} text */
    function string(text){
        const p = process.allocateFar(text.length + 1);
        guest.writeAnsi(p, text);
        return p;
    }
    async function pool(){
        assert.equal(await functions.D3DXCreateEffectPool.handler([out]), 0);
        return guest.ptr(out);
    }
    /** @param {Uint8Array} data @param {number} shared @param {number} [flags] */
    async function open(data, shared, flags = 0){
        const src = process.allocateFar(data.length);
        guest.setBytes(src, data);
        const status = await functions.D3DXCreateEffect.handler([device, src, data.length, 0,
            0, flags, shared, out, 0]);
        assert.equal(status, 0);
        return methodsOf(guest.ptr(out));
    }
    /** @param {number} pointer */
    function methodsOf(pointer){
        const target = process.vtables.objectAt(pointer);
        const methods = /** @type {Method[]} */ (target.interfaceFor(IID_ID3DXEFFECT).methods);
        const self = process.allocate(2 * width);
        guest.setPtr(self + width, target.guestState());
        const fields = { pointerBytes: width, u8: guest.u8, u32: guest.u32, ptr: guest.ptr,
            setU32: guest.set32, host: ()=>assert.fail('expected a direct guest method'),
            /** @param {number} fn @param {number} state @param {number} address
             * @returns {number} */
            callStd: (fn, state, address)=>{
                assert.ok(fn);
                return Resolve(access, state, address);
            } };
        const access = /** @type {Parameters<typeof Resolve>[0]} */
            (/** @type {unknown} */ (fields));
        /** @param {string} name @param {...number} args */
        async function call(name, ...args){
            if (name === 'releaseEffect')
            {
                return /** @type {number} */ (target.release());
            }
            if (name === 'guestTechnique')
            {
                return GetTechnique(access, self, args[0]);
            }
            if (name === 'guestFloat')
            {
                return SetFloat(access, self, args[0], args[1]);
            }
            const method = methods.find(m=>m.name === name);
            assert.ok(method, name);
            return await method.invoke(target, args);
        }
        return call;
    }
    return { device, manager, proposal, texture, shader, process, guest, calls, out, string,
        open, pool, methodsOf, addRefs };
}
