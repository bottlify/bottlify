/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The effect's setters' x86-64 against the host's, in a 64-bit process whose names, matrices and
 * textures lie past 4 GiB: each is run on cork's long-mode machine over the memory the effect
 * itself was made in, and leaves in the parameter what the host's method leaves.
 */

import '../../../../scripts/guest-code/loaded.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { random } from '../../../../scripts/guest-code/equivalence.mjs';
import {
    CODE_64, HIGH_64, callLong, longMachine,
} from '../../../../scripts/guest-code/long.mjs';
import { freshSpace } from '../../cache/testing.fixture.js';
import { processAt } from '../../graphics/seam/wide.fixture.js';
import { guestOf, oleEnv } from '../ole32/wide-ole.fixture.js';
import { COMPILED as COMMIT } from './effect-commit.x86.js';
import { COMPILED as SETTERS } from './effect-setters.x86.js';
import { IID_ID3DXEFFECT, recordsAt } from './effect.js';
import { createD3dxFunctions } from './functions.js';

/** The program's memory, and as far from it the bytes its addresses' low halves name. */
const FAR = HIGH_64 + 0x300000;
const TWIN = 0x300000;
/** Where a call returns to, and where a setter hands it to the host: a `hlt` each. */
const [RETURNED, HANDED] = [0x0f00, 0x0f10];
const { HANDLE, EFFECT_BLOCK } = recordsAt(8);
const REGISTERS = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11',
    'r12', 'r13', 'r14', 'r15'];

const SOURCE = `
    float4x4 World;
    row_major float4x4 Rows;
    float4x4 Bones[3];
    float4 Tint;
    float4 Colors[2];
    float Weight;
    float Weights[4];
    int Count;
    int Counts[3];
    bool Lit;
    bool Flags[2];
    texture Skin;
    float4 Other;
    technique Plain { pass Only { ZEnable = 0; } }`;

/** What a pass calls: the slot on the device and on a state manager, and how many arguments. */
const [RENDER_STATE, STAGE_STATE, SAMPLER_STATE, TEXTURE, FVF, VERTEX_SHADER, PIXEL_SHADER] =
    [[57, 7, 2], [67, 9, 3], [69, 10, 3], [65, 8, 2], [89, 12, 1], [92, 13, 1], [107, 17, 1]];
const [VERTEX_CONSTANTS, PIXEL_CONSTANTS] = [[94, 14, 3], [109, 18, 3]];
const PASS_CALLS = [RENDER_STATE, STAGE_STATE, SAMPLER_STATE, TEXTURE, FVF, VERTEX_SHADER,
    PIXEL_SHADER, VERTEX_CONSTANTS, PIXEL_CONSTANTS];
const [CREATE_VERTEX_SHADER, END_STATE_BLOCK, CREATE_PIXEL_SHADER] = [91, 61, 106];

/**
 * An effect of the machine's own process, its heap below 4 GiB, its program's data past it: the
 * device and a state manager, each a table of routines that halt, among it. `calls` has what
 * either path called, a constant setter's registers in place of their address.
 *
 * @param {string} [source]
 */
async function machineEffect(source = SOURCE){
    const m = longMachine({ space: 2 ** 33 });
    m.write(RETURNED, [0xf4]);
    m.write(HANDED, [0xf4]);
    const made = processAt(8, FAR);
    const process = { ...made, memory: { ...made.memory,
        readMemory: (/** @type {number} */ at, /** @type {number} */ length)=>m.read(at, length),
        writeMemory: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
            m.write(at, bytes) } };
    const guest = guestOf(/** @type {any} */ (process));
    let next = CODE_64 + 0x1000;
    const allocate = (/** @type {number} */ bytes)=>{
        const at = next;
        next += (bytes + 15) & ~15;
        return at;
    };
    // Each routine: hlt; xor eax, eax; ret.
    const stubs = allocate(128 * 8);
    for (let slot = 0; slot < 128; slot++)
    {
        m.write(stubs + slot * 8, [0xf4, 0x31, 0xc0, 0xc3]);
    }
    const object = ()=>{
        const [at, table] = [made.allocateFar(8), made.allocateFar(128 * 8)];
        guest.setPtr(at, table);
        for (let slot = 0; slot < 128; slot++)
        {
            guest.setPtr(table + slot * 8, stubs + slot * 8);
        }
        return at;
    };
    const [device, manager, stateBlock] = [object(), object(), object()];
    /** @type {(number | string)[][]} */
    const calls = [];
    /** @param {number} on @param {number} slot @param {number[]} args */
    const called = (on, slot, args)=>{
        const known = on === stateBlock ? undefined
            : PASS_CALLS.find(one=>one[on === manager ? 1 : 0] === slot);
        /** @type {(number | string)[]} */
        const given = args.slice(0, known?.[2] ?? 0);
        if (known === VERTEX_CONSTANTS || known === PIXEL_CONSTANTS)
        {
            given[1] = Buffer.from(m.read(args[1], args[2] * 16)).toString('hex');
        }
        calls.push([on, slot, ...given]);
        if (on === device && slot === END_STATE_BLOCK)
        {
            guest.setPtr(args[0], stateBlock);
        }
        if (on === device && (slot === CREATE_VERTEX_SHADER || slot === CREATE_PIXEL_SHADER))
        {
            guest.setPtr(args[1], object());
        }
        return 0;
    };
    const functions = /** @type {any} */ (createD3dxFunctions(/** @type {any} */ ({ guest,
        heap: { allocate, free: ()=>true },
        vtables: oleEnv(/** @type {any} */ (process)).ole.vtables, currentThread: ()=>undefined,
        compiles: freshSpace('d3dx-compiles'), images: freshSpace('d3dx-images'),
        divergence: ()=>{}, callGuest: async(/** @type {any} */ { entry, args: [on, ...args] })=>
            called(on, (entry - stubs) / 8, args) }), {}));
    const text = (/** @type {string} */ value)=>{
        const at = made.allocateFar(value.length + 1);
        guest.writeAnsi(at, value);
        return at;
    };
    const out = made.allocateFar(8);
    assert.equal(await functions.D3DXCreateEffect.handler([device, text(source),
        source.length, 0, 0, 0, 0, out, 0]) >>> 0, 0);
    const target = made.vtables.objectAt(guest.ptr(out));
    const methods = target.interfaceFor(IID_ID3DXEFFECT).methods;
    const block = target.guestState();
    const self = allocate(16);
    guest.setPtr(self + 8, block);
    /** @param {string} name */
    const method = name=>methods.find((/** @type {any} */ one)=>one.name === name);
    return { m, guest, text, block, method, allocateFar: made.allocateFar, calls,
        manager, object,
        handle: (/** @type {string} */ name)=>method('GetParameterByName').invoke(target,
            [0, text(name)]),
        /** @param {string} name @param {number[]} args */
        host: (name, args)=>method(name).invoke(target, args),
        /**
         * The method's own code called as the program calls it, or null where it handed the call
         * to the host.
         *
         * @param {string} name @param {number[]} args @param {boolean[]} [floats]
         */
        code: (name, args, floats = [])=>{
            const at = method(name).guest({ trap: HANDED });
            let { halted } = callLong(m, at, { args: [BigInt(self), ...args.map(BigInt)],
                floats: [false, ...floats], returnTo: RETURNED });
            while (halted && m.rip() > stubs && m.rip() < stubs + 128 * 8)
            {
                // The device's or the manager's method: noted, and gone on with.
                const [on, ...rest] = ['rcx', 'rdx', 'r8', 'r9'].map(reg=>Number(m.reg(reg)));
                called(on, (m.rip() - 1 - stubs) / 8, rest);
                ({ halted } = m.call(m.rip(), Object.fromEntries(REGISTERS.map(reg=>
                    [reg, m.reg(reg)]))));
            }
            assert.ok(halted, `${name} returns`);
            return m.rip() === HANDED + 1 ? null : Number(m.reg('rax') & 0xffffffffn);
        } };
}

test('the setters\' x86-64 leaves what the host\'s does, everything the program\'s past 4 GiB',
    async()=>{
        const { m, guest, text, handle, host, code, allocateFar, block } = await machineEffect();
        const floats = (/** @type {number} */ count)=>{
            const at = allocateFar(count * 4);
            for (let i = 0; i < count; i++)
            {
                guest.setF32(at + i * 4, i + 0.5);
            }
            return at;
        };
        const matrices = floats(48);
        const pointers = allocateFar(24);
        [2, 0, 1].forEach((from, i)=>guest.setPtr(pointers + i * 8, matrices + from * 64));
        const ints = allocateFar(16);
        [3, 0, 7, 1].forEach((value, i)=>guest.set32(ints + i * 4, value));
        const texture = allocateFar(8);
        const holder = allocateFar(8);
        guest.setPtr(holder, texture);
        const bits = new DataView(new ArrayBuffer(4));
        bits.setFloat32(0, 2.25, true);
        const half = bits.getInt32(0, true);
        /** @type {[method: string, parameter: string, args: number[], floats?: boolean[]][]} */
        const CASES = [
            ['SetMatrix', 'World', [matrices]], ['SetMatrixTranspose', 'Rows', [matrices]],
            ['SetMatrixArray', 'Bones', [matrices, 3]],
            ['SetMatrixTransposeArray', 'Bones', [matrices, 2]],
            ['SetMatrixPointerArray', 'Bones', [pointers, 3]],
            ['SetMatrixTransposePointerArray', 'Bones', [pointers, 3]],
            ['SetVector', 'Tint', [matrices]], ['SetVectorArray', 'Colors', [matrices, 2]],
            ['SetFloat', 'Weight', [half], [false, true]],
            ['SetFloatArray', 'Weights', [matrices, 4]],
            ['SetInt', 'Count', [9]], ['SetIntArray', 'Counts', [ints, 3]],
            ['SetBool', 'Lit', [1]], ['SetBoolArray', 'Flags', [ints, 2]],
            ['SetTexture', 'Skin', [texture]], ['SetValue', 'Skin', [holder, 8]],
            ['SetValue', 'Tint', [matrices, 16]],
        ];
        for (const [name, parameter, args, floating] of CASES)
        {
            const record = handle(parameter);
            const data = guest.ptr(record + HANDLE.DATA);
            const size = guest.u32(record + HANDLE.BYTES);
            const version = guest.ptr(record + HANDLE.VERSION);
            /** What a call of either left: the data, and that the write was dated. */
            const left = (/** @type {() => number | null} */ made)=>{
                guest.fill(data, 0, size);
                const clock = guest.u32(guest.ptr(block + EFFECT_BLOCK.CLOCK));
                const answer = made();
                return { answer, dated: guest.u32(version) - clock,
                    data: Buffer.from(m.read(data, size)).toString('hex') };
            };
            const expected = left(()=>host(name, [record, ...args]) >>> 0);
            assert.match(expected.data, /[1-9a-f]/, `${name} sets something`);
            assert.deepEqual(left(()=>code(name, [record, ...args], floating)), expected,
                `${name} by the handle`);
            assert.deepEqual(left(()=>code(name, [text(parameter), ...args], floating)), expected,
                `${name} by the name`);
        }
    });

test('a name past 4 GiB is read where it lies, never at its low half', async()=>{
    // Read there, it named whatever parameter's name lay 4 GiB below, and that one was set.
    const { m, guest, handle, code, allocateFar } = await machineEffect();
    const value = allocateFar(16);
    [1, 2, 3, 4].forEach((one, i)=>guest.setF32(value + i * 4, one));
    const name = FAR + 0x80000;
    const ascii = (/** @type {string} */ given)=>[...given, '\0'].map(c=>c.charCodeAt(0));
    const at = (/** @type {string} */ parameter)=>
        guest.f32(guest.ptr(handle(parameter) + HANDLE.DATA));
    m.write(name, ascii('Tint'));
    m.write(TWIN + 0x80000, ascii('Other'));
    assert.equal(code('SetVector', [name, value]), 0, 'taken in the guest');
    assert.deepEqual([at('Tint'), at('Other')], [1, 0]);
    m.write(name, ascii('None'));
    assert.equal(code('SetVector', [name, value]), null, 'no parameter\'s: the host\'s');
    // A record's address 4 GiB up is no handle.
    assert.equal(code('SetVector', [handle('Other') + HIGH_64, value]), null);
    assert.equal(at('Other'), 0);
});

const PASSES = `
    float4x4 World;
    float4 Tint = { 1, 2, 3, 4 };
    float Fog = 1;
    int Reference = 3;
    bool Blend = true;
    float Bias = 2;
    texture Skin;
    texture Other;
    float4 vertex(float4 at : POSITION) : POSITION { return mul(at, World) * Fog; }
    float4 pixel() : COLOR { return Tint; }
    technique First {
        pass Shaders { VertexShader = compile vs_2_0 vertex(); PixelShader = compile ps_2_0 pixel();
            Texture[0] = <Skin>; AlphaRef = <Reference>; }
        pass States { AlphaBlendEnable = <Blend>; ZEnable = 0; AlphaRef = (Reference * 2 + Bias);
            Texture[1] = <Other>; MinFilter[1] = 2; ColorOp[1] = 4; VertexShader = 0; FVF = 0x142; }
    }
    technique Second { pass Only { Texture[2] = <Skin>; AlphaRef = (Reference); } }
    technique Patches { pass Only { NPatchMode = <Fog>; ZEnable = 1; } }`;

test('a pass set and committed by its x86-64 calls the device, or a state manager, as the host\'s',
    async()=>{
        for (const managed of [false, true])
        {
            // The same program over two processes: one the host's alone, one its x86-64, the host
            // taking what it hands over. Their addresses are the same.
            const [hosted, guided] = [await machineEffect(PASSES), await machineEffect(PASSES)];
            const next = random(managed ? 9 : 8);
            /** How many calls of each method the x86-64 took. @type {Record<string, number>} */
            const taken = {};
            /** @param {string} name @param {number[]} args @param {boolean[]} [floats] */
            const both = async(name, args, floats)=>{
                hosted.calls.length = 0;
                guided.calls.length = 0;
                const expected = Number(await hosted.host(name, args)) >>> 0;
                let answer = guided.code(name, args, floats);
                taken[name] = (taken[name] ?? 0) + (answer === null ? 0 : 1);
                answer ??= Number(await guided.host(name, args)) >>> 0;
                assert.equal(answer, expected, `${name} answers`);
                assert.deepEqual(guided.calls, hosted.calls, `${name} calls`);
            };
            const at = [hosted, guided].map(one=>one.allocateFar(64))[0];
            const textures = [0, 1].map(()=>[hosted, guided].map(one=>one.object())[0]);
            const handles = new Map(['World', 'Tint', 'Fog', 'Reference', 'Blend', 'Bias', 'Skin',
                'Other'].map(name=>[name, [hosted, guided].map(one=>one.handle(name))[0]]));
            const of = (/** @type {string} */ name)=>/** @type {number} */ (handles.get(name));
            const techniques = [0, 1, 2].map(i=>[hosted, guided].map(one=>
                one.host('GetTechnique', [i]))[0]);
            if (managed)
            {
                for (const one of [hosted, guided])
                {
                    assert.equal(await one.host('SetStateManager', [one.manager]), 0);
                }
            }
            const change = async()=>{
                const bits = new Float32Array([next() % 9]);
                for (const one of [hosted, guided])
                {
                    one.guest.setF32(at, bits[0]);
                }
                const word = new Int32Array(bits.buffer)[0];
                await [()=>both('SetMatrix', [of('World'), at]),
                    ()=>both('SetVector', [of('Tint'), at]),
                    ()=>both('SetFloat', [of('Fog'), word], [false, true]),
                    ()=>both('SetFloat', [of('Bias'), word], [false, true]),
                    ()=>both('SetInt', [of('Reference'), next() % 9]),
                    ()=>both('SetBool', [of('Blend'), next() % 2]),
                    ()=>both('SetTexture', [of('Skin'), [0, ...textures][next() % 3]]),
                    ()=>both('SetTexture', [of('Other'), [0, ...textures][next() % 3]]),
                ][next() % 8]();
            };
            for (let round = 0; round < 40; round++)
            {
                const which = next() % 5 === 0 ? 2 : next() % 2;
                await both('SetTechnique', [techniques[which]]);
                await both('Begin', [at, next() % 2]);
                for (let pass = 0; pass < (which === 0 ? 2 : 1); pass++)
                {
                    await both('BeginPass', [pass]);
                    for (let i = next() % 4; i > 0; i--)
                    {
                        await change();
                        await both('CommitChanges', []);
                    }
                    await both('EndPass', []);
                    await change();
                }
                await both('End', []);
            }
            for (const name of ['Begin', 'BeginPass', 'CommitChanges', 'EndPass', 'End'])
            {
                assert.ok(taken[name] > 20, `${name} in the guest: ${taken[name]}`);
            }
        }
    });

test('the i386 of the effect\'s methods is what every 32-bit program has run', ()=>{
    // Written for both widths from one source: a change for the 64-bit code that moves a byte
    // here is a change for every title. One that is meant to writes the new digest.
    /** @param {Record<string, { code: Uint8Array }>} compiled */
    const digest = compiled=>{
        const hash = createHash('sha256');
        for (const [name, { code }] of Object.entries(compiled))
        {
            hash.update(name).update(code);
        }
        return hash.digest('hex').slice(0, 16);
    };
    assert.equal(digest(SETTERS), '4815568f82e7054d');
    assert.equal(digest(COMMIT), '9ea09f81a424976b');
});
