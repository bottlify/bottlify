/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ID3DXEffect at both widths, the program's memory past 4 GiB in a 64-bit process: its
 * descriptions are laid out as d3dx9effect.h has them, a name is found where it lies, and a pass
 * calls the device's methods by the table's own slots.
 */

import '../../../../scripts/guest-code/loaded.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { freshSpace } from '../../cache/testing.fixture.js';
import { processAt } from '../../graphics/seam/wide.fixture.js';
import { guestOf, oleEnv } from '../ole32/wide-ole.fixture.js';
import { IID_ID3DXEFFECT } from './effect.js';
import { createD3dxFunctions } from './functions.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */

const WIDTHS = /** @type {[4 | 8, number][]} */ ([[4, 0x90000000], [8, 2 ** 32 + 0x20000000]]);
/** IDirect3DDevice9's and IDirect3DStateBlock9's slots a pass here calls. */
const [BEGIN_STATE_BLOCK, END_STATE_BLOCK, SET_RENDER_STATE, CAPTURE, SET_TEXTURE] =
    [60, 61, 57, 4, 65];
const [D3DRS_ZENABLE, D3DRS_ALPHABLENDENABLE] = [7, 27];
const SOURCE = `
    float4 Tint : COLOR0 < string Name = "tint"; > = { 1, 2, 3, 4 };
    technique Plain { pass Only { ZEnable = 0; AlphaBlendEnable = 1; } }`;
const OBJECTS = `
    texture Skin;
    texture Pair[2];
    string Label = "first";
    struct Mixed { float Weight; texture Map; int Count; };
    Mixed One;
    technique Textured { pass Only { Texture[0] = <Skin>; } }`;
const [SET_MATERIAL, SET_LIGHT] = [49, 51];
const NAMED = `
    string Label = "first";
    struct Named { float Weight; string Name; };
    Named Held;
    technique T { pass P { } }`;
const LIT = `
    float4 Colour = { 1, 2, 3, 4 };
    technique Lit {
        pass First { LightRange[2] = 5; LightDiffuse[0] = <Colour>; MaterialPower = 7; }
        pass Second { LightRange[0] = 9; }
    }`;

/**
 * An effect made in a process, over a device of the program's own whose calls are recorded by
 * object and slot.
 *
 * @param {4 | 8} width @param {number} base @param {string} [source]
 */
async function effectAt(width, base, source = SOURCE){
    const process = processAt(width, base);
    const guest = guestOf(process);
    const { ole } = oleEnv(process);
    const code = process.allocateFar(128);
    /** An object of the program's: a table whose slot n is the code at n. */
    const object = ()=>{
        const [at, table] = [process.allocateFar(width), process.allocateFar(128 * width)];
        guest.setPtr(at, table);
        for (let slot = 0; slot < 128; slot++)
        {
            guest.setPtr(table + slot * width, code + slot);
        }
        return at;
    };
    const [device, stateBlock] = [object(), object()];
    /** @type {{ on: number, slot: number, args: number[], given?: number[] }[]} */
    const calls = [];
    /** @type {Set<number>} */
    const freed = new Set();
    const functions = /** @type {any} */ (createD3dxFunctions(/** @type {any} */ ({
        // A process's heap is below 4 GiB at either width (A288).
        guest, heap: { allocate: process.allocate, free: (/** @type {number} */ at)=>{
            // A block let go of twice, or not this heap's, is a fault of a program's heap.
            assert.ok(at !== 0 && !freed.has(at), `${at} freed once`);
            freed.add(at);
            guest.fill(at, 0xdd, 4);
            return true;
        } }, vtables: ole.vtables,
        currentThread: ()=>undefined,
        compiles: freshSpace('d3dx-compiles'), images: freshSpace('d3dx-images'),
        divergence: ()=>{},
        callGuest: async(/** @type {any} */ { entry, args: [on, ...args] })=>{
            const slot = entry - code;
            // What the call reads through its last argument, as it is when it is called.
            const [at] = args.slice(-1);
            calls.push({ on, slot, args, ...(slot === SET_LIGHT || slot === SET_MATERIAL
                ? { given: Array.from({ length: slot === SET_LIGHT ? 26 : 17 }, (_, i)=>
                    guest.f32(at + i * 4)) } : {}) });
            if (on === device && entry - code === END_STATE_BLOCK)
            {
                guest.setPtr(args[0], stateBlock);
            }
            return 0;
        } }), {}));
    /** @param {string} value */
    const text = value=>{
        const at = process.allocateFar(value.length + 1);
        guest.writeAnsi(at, value);
        return at;
    };
    const out = process.allocateFar(width);
    assert.equal(await functions.D3DXCreateEffect.handler([device, text(source), source.length, 0,
        0, 0, 0, out, 0]) >>> 0, 0);
    const effect = guest.ptr(out);
    /** The method itself: a slot of it may be guest code, which nothing here runs. @param {number} on */
    const callsOf = on=>async(/** @type {string} */ name, /** @type {number[]} */ ...args)=>{
        const target = process.vtables.objectAt(on);
        const { invoke } = target.interfaceFor(IID_ID3DXEFFECT).methods.find(
            (/** @type {any} */ one)=>one.name === name);
        return await invoke(target, args);
    };
    const call = callsOf(effect);
    const clone = async(/** @type {number} */ on)=>{
        assert.equal(await call('CloneEffect', on, out), 0);
        return callsOf(guest.ptr(out));
    };
    return { clone, process, guest, device, stateBlock, calls, call, text, object };
}

for (const [width, base] of WIDTHS)
{
    const bits = `${width * 8}-bit`;
    test(`the effect's descriptions are d3dx9effect.h's, their names whole, ${bits}`, async()=>{
        const { process, guest, call, text } = await effectAt(width, base);
        const at = process.allocateFar(64);
        const words = (/** @type {number} */ from, /** @type {number} */ count)=>
            Array.from({ length: count }, (_, i)=>guest.u32(at + from + i * 4));
        const name = (/** @type {number} */ field)=>guest.cstr(guest.ptr(at + field * width), 64);

        assert.equal(await call('GetDesc', at), 0);
        assert.match(name(0), /D3DX/);
        assert.deepEqual(words(width, 3), [1, 1, 0], 'parameters, techniques, functions');

        const tint = await call('GetParameterByName', 0, text('Tint'));
        assert.equal(await call('GetParameterDesc', tint, at), 0);
        assert.deepEqual([name(0), name(1)], ['Tint', 'COLOR0']);
        assert.deepEqual(words(2 * width, 9), [1, 3, 1, 4, 0, 1, 0, 0, 16],
            'class, type, rows, columns, elements, annotations, members, flags, bytes');
        assert.equal(await call('GetParameterDesc', text('Tint'), at), 0, 'a name for a handle');
        const value = process.allocateFar(16);
        [5, 6, 7, 8].forEach((one, i)=>guest.setF32(value + i * 4, one));
        assert.equal(await call('SetVector', text('Tint'), value), 0, 'and of a setter');
        const back = process.allocateFar(16);
        assert.equal(await call('GetVector', text('Tint'), back), 0);
        assert.deepEqual([0, 4, 8, 12].map(offset=>guest.f32(back + offset)), [5, 6, 7, 8]);

        const technique = await call('GetTechnique', 0);
        assert.equal(await call('GetTechniqueDesc', technique, at), 0);
        assert.equal(name(0), 'Plain');
        assert.deepEqual(words(width, 2), [1, 0]);

        guest.fill(at, 0xcc, 64);
        assert.equal(await call('GetPassDesc', await call('GetPass', technique, 0), at), 0);
        assert.equal(name(0), 'Only');
        assert.equal(guest.u32(at + width), 0);
        assert.deepEqual([guest.ptr(at + 2 * width), guest.ptr(at + 3 * width)], [0, 0],
            'no shader of either kind');
        process.end();
    });

    test(`a pass calls the device by its table's slots, its state block whole, ${bits}`,
        async()=>{
            const { process, device, stateBlock, calls, call, guest } = await effectAt(width, base);
            const passes = process.allocateFar(4);
            calls.length = 0;
            assert.equal(await call('Begin', passes, 0), 0);
            assert.equal(guest.u32(passes), 1);
            const states = [[D3DRS_ZENABLE, 0], [D3DRS_ALPHABLENDENABLE, 1]].map(args=>
                ({ on: device, slot: SET_RENDER_STATE, args }));
            assert.deepEqual([calls[0].slot, ...calls.slice(1, 3), calls[3].slot, calls[4]],
                [BEGIN_STATE_BLOCK, ...states, END_STATE_BLOCK,
                    { on: stateBlock, slot: CAPTURE, args: [] }]);
            calls.length = 0;
            assert.equal(await call('BeginPass', 0), 0);
            assert.deepEqual(calls, states);
            process.end();
        });

    test(`a texture, a string and a structure of them are held as the process's pointers, ${bits}`,
        async()=>{
            const { process, guest, call, text, calls, device, object } =
                await effectAt(width, base, OBJECTS);
            const [at, first, second] = [process.allocateFar(64), object(), object()];
            const bytesOf = async(/** @type {string} */ name)=>{
                assert.equal(await call('GetParameterDesc', text(name), at), 0);
                return guest.u32(at + 2 * width + 8 * 4);
            };
            assert.equal(await call('SetTexture', text('Skin'), first), 0);
            assert.equal(await call('GetTexture', text('Skin'), at), 0);
            assert.equal(guest.ptr(at), first);
            assert.equal(await bytesOf('Skin'), width);
            assert.equal(await bytesOf('Pair'), 2 * width);
            assert.equal(await bytesOf('One'), 8 + width, 'its members one after another');

            guest.setPtr(at, second);
            guest.setPtr(at + width, first);
            assert.equal(await call('SetValue', text('Pair'), at, 2 * width), 0);
            assert.equal(await call('SetValue', text('Pair'), at, 2 * width - 1) >>> 0, 0x8876086c,
                'fewer bytes than it holds');
            guest.fill(at, 0, 64);
            assert.equal(await call('GetValue', text('Pair'), at, 64), 0);
            assert.deepEqual([guest.ptr(at), guest.ptr(at + width)], [second, first]);

            assert.equal(await call('SetTexture', text('One.Map'), second), 0);
            assert.equal(await call('SetInt', text('One.Count'), 7), 0);
            assert.equal(await call('GetValue', text('One'), at, 64), 0);
            assert.deepEqual([guest.u32(at), guest.ptr(at + 4), guest.u32(at + 4 + width)],
                [0, second, 7]);

            assert.equal(await call('GetString', text('Label'), at), 0);
            assert.equal(guest.cstr(guest.ptr(at), 16), 'first');
            assert.equal(await call('SetString', text('Label'), text('second')), 0);
            assert.equal(await call('GetString', text('Label'), at), 0);
            assert.equal(guest.cstr(guest.ptr(at), 16), 'second');

            assert.equal(await call('BeginParameterBlock'), 0);
            assert.equal(await call('SetTexture', text('Skin'), second), 0);
            const block = await call('EndParameterBlock');
            assert.equal(await call('SetTexture', text('Skin'), first), 0);
            assert.equal(await call('ApplyParameterBlock', block), 0);
            await call('Begin', 0, 1);
            calls.length = 0;
            assert.equal(await call('BeginPass', 0), 0);
            assert.deepEqual(calls, [{ on: device, slot: SET_TEXTURE, args: [0, second] }]);
            process.end();
        });

    test(`lights and a material are built in the effect's own memory, from zeros a pass, ${bits}`,
        async()=>{
            const { process, calls, call } = await effectAt(width, base, LIT);
            await call('Begin', 0, 1);
            const begun = async(/** @type {number} */ pass)=>{
                calls.length = 0;
                assert.equal(await call('BeginPass', pass), 0);
                await call('EndPass');
                return calls.map(one=>({ slot: one.slot, index: one.args.length > 1 ? one.args[0]
                    : -1, at: one.args.at(-1), set: Object.fromEntries((one.given ?? []).flatMap(
                    (value, i)=>(value === 0 ? [] : [[i, value]]))) }));
            };
            // D3DLIGHT9: Diffuse the words 1 to 4, Range the 19th; D3DMATERIAL9's Power the 16th.
            const first = await begun(0);
            assert.deepEqual(first.map(({ slot, index, set })=>[slot, index, set]), [
                [SET_LIGHT, 0, { 1: 1, 2: 2, 3: 3, 4: 4 }], [SET_LIGHT, 2, { 19: 5 }],
                [SET_MATERIAL, -1, { 16: 7 }]]);
            assert.deepEqual((await begun(1)).map(({ slot, index, set })=>[slot, index, set]),
                [[SET_LIGHT, 0, { 19: 9 }]], 'nothing of the pass before');
            assert.deepEqual((await begun(0)).map(one=>one.at), first.map(one=>one.at),
                'the same memory each time');
            process.end();
        });

    test(`a string set again leaves what a parameter block and a clone hold of it, ${bits}`,
        async()=>{
            const { process, guest, call, text, device, clone } =
                await effectAt(width, base, NAMED);
            const at = process.allocateFar(64);
            const label = async(/** @type {string} */ name)=>{
                assert.equal(await call('GetString', text(name), at), 0);
                return guest.cstr(guest.ptr(at), 32);
            };
            assert.equal(await call('BeginParameterBlock'), 0);
            assert.equal(await call('SetString', text('Label'), text('recorded')), 0);
            const block = await call('EndParameterBlock');
            const other = await clone(device);
            for (const value of ['second', 'third'])
            {
                assert.equal(await call('SetString', text('Label'), text(value)), 0);
                assert.equal(await label('Label'), value);
            }
            for (let i = 0; i < 2; i++)
            {
                assert.equal(await call('ApplyParameterBlock', block), 0);
                assert.equal(await label('Label'), 'recorded', 'its own copy, each time');
            }
            assert.equal(await other('GetString', text('Label'), at), 0);
            assert.equal(guest.cstr(guest.ptr(at), 32), 'recorded', 'the clone\'s');

            // A structure with a string in it, set whole: the text is copied, the program's
            // pointer never kept nor freed.
            const mine = text('program');
            guest.setF32(at, 2);
            guest.setPtr(at + 4, mine);
            for (let i = 0; i < 2; i++)
            {
                assert.equal(await call('SetValue', text('Held'), at, 4 + width), 0);
            }
            assert.equal(guest.cstr(mine, 32), 'program');
            guest.writeAnsi(mine, 'changed');
            assert.equal(await label('Held.Name'), 'program');
            process.end();
        });
}
