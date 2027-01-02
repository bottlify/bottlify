/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshSpace } from '../../cache/testing.fixture.js';
import { createD3dxFunctions } from './functions.js';
import { IID_ID3DXEFFECT, IID_ID3DXEFFECTCOMPILER, IID_ID3DXEFFECTPOOL, IID_ID3DXEFFECT_25,
    IID_ID3DXEFFECT_26, createEffects } from './effect.js';
import { PC, PT, buildEffect, techniqueCompiles } from './effect-model.js';
import { assembleShader } from './shader-asm.js';
import { recordsAt } from './effect.js';
import { FX_2_0 } from './effect-binary.js';
import * as sources from './effect-setters.js';
import { COMPILED as SETTERS_32 } from './effect-setters.x86.js';
import { COMPILED as SETTERS_64 } from './effect-setters.x64.js';
import { COMPILED as COMMIT_32 } from './effect-commit.x86.js';
import { COMPILED as COMMIT_64 } from './effect-commit.x64.js';
import * as commitSource from './effect-commit.js';
import { execute } from './d3d9-machine.fixture.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';
import { IUNKNOWN_METHODS } from '../../bridge/com-seam.js';
import { asDeclared } from '../common/com-declared.fixture.js';

/** A 32-bit process's records. */
const { EFFECT_BLOCK, HANDLE } = recordsAt(4);
/**
 * What the guest code's JavaScript takes to run over a 32-bit process's memory.
 *
 * @param {{ u32: (at: number) => number, view: DataView }} g
 */
const guestWords = ({ u32, view })=>{
    const setU32 = (/** @type {number} */ at, /** @type {number} */ v)=>
        view.setUint32(at, v >>> 0, true);
    return { u32, setU32, ptr: u32, setPtr: setU32, pointerBytes: 4 };
};

const D3D_OK = 0;
const S_FALSE = 1;
const E_FAIL = 0x80004005;
const D3DXERR_INVALIDDATA = 0x88760b59;
const D3DERR_INVALIDCALL = 0x8876086c;

/** The guest's code addresses: a COM object's slot n is ENTRY + n; an include's are its own. */
const ENTRY = 0xe0000;
const INCLUDE_OPEN = 0xf0000;
const INCLUDE_CLOSE = 0xf0001;

/** IDirect3DDevice9's slots the tests read back. */
const SLOT = {
    AddRef: 1, Release: 2, SetTransform: 44, SetMaterial: 49, SetLight: 51, LightEnable: 53,
    SetRenderState: 57, BeginStateBlock: 60, EndStateBlock: 61, SetTexture: 65,
    SetTextureStageState: 67, SetSamplerState: 69, SetFVF: 89, CreateVertexShader: 91,
    SetVertexShader: 92, SetVertexShaderConstantF: 94, SetVertexShaderConstantI: 96,
    SetVertexShaderConstantB: 98, CreatePixelShader: 106, SetPixelShader: 107,
    SetPixelShaderConstantF: 109, SetPixelShaderConstantI: 111, SetPixelShaderConstantB: 113,
};
/** @type {Record<number, string>} */
const SLOT_NAME = Object.fromEntries(Object.entries(SLOT).map(([name, slot])=>[slot, name]));

/**
 * A guest: memory, a heap, COM objects published by the layer and found again by
 * pointer, a device whose methods are reached through its vtable and recorded, a
 * state manager of the same kind, and an ID3DXInclude serving some files. A call
 * into the guest made before the handler has returned fails the test, as the bridge
 * cannot take it.
 *
 * @param {{ files?: Record<string, string>, held?: Record<string, string>, version?: number,
 *     compiles?: import('../../cache/module.js').CacheSpace,
 *     resource?: import('../common/image-work.js').ResourceReader,
 *     shaderCompiled?: (record: any) => void }} [options]
 */
function guest(options = {}){
    const memory = new Uint8Array(1 << 22);
    const view = new DataView(memory.buffer);
    let next = 0x10000;
    /** @type {number[]} */
    const freed = [];
    const heap = {
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += (bytes + 15) & ~15;
            return at;
        },
        free: (/** @type {number} */ at)=>freed.push(at),
    };
    /** @type {Map<number, any>} */
    const objects = new Map();
    /** @param {any} state */
    const object = state=>{
        const at = heap.allocate(4);
        const vtable = heap.allocate(128 * 4);
        view.setUint32(at, vtable, true);
        for (let slot = 0; slot < 128; slot++)
        {
            view.setUint32(vtable + slot * 4, ENTRY + slot, true);
        }
        objects.set(at, { refs: 1, ...state });
        return at;
    };
    const device = object({ kind: 'device' });
    const manager = object({ kind: 'manager' });
    const include = heap.allocate(8);
    const includeTable = heap.allocate(8);
    view.setUint32(include, includeTable, true);
    view.setUint32(includeTable, INCLUDE_OPEN, true);
    view.setUint32(includeTable + 4, INCLUDE_CLOSE, true);

    /** Every call the layer made on a guest object, decoded. @type {any[]} */
    const calls = [];
    /** @type {string[]} */
    const opened = [];
    /** @type {string[]} */
    const diverged = [];
    let inHandler = false;
    /** @param {number} at @param {number} count */
    const floats = (at, count)=>Array.from({ length: count }, (_, i)=>view.getFloat32(at + i * 4,
        true));
    /** @param {number} at @param {number} count */
    const ints = (at, count)=>Array.from({ length: count }, (_, i)=>view.getInt32(at + i * 4,
        true));
    /** @param {number} at */
    const text = at=>{
        let out = '';
        for (let i = at; memory[i] !== 0; i++)
        {
            out += String.fromCharCode(memory[i]);
        }
        return out;
    };

    // As the bridge has it: whose call it is can be asked only until the handler returns.
    const caller = { name: 'caller' };
    let holding = false;
    const callGuest = async(/** @type {{ entry: number, args: number[], thread?: any }} */
        { entry, args, thread })=>{
        if (inHandler)
        {
            throw new Error('a call into the guest before the handler returned');
        }
        assert.equal(thread, caller, 'a call into the guest names the thread it answers');
        if (entry === INCLUDE_OPEN)
        {
            const [, , name, , dataOut, bytesOut] = args;
            const file = text(name);
            opened.push(file);
            const content = options.files?.[file];
            if (content === undefined)
            {
                return E_FAIL;
            }
            const at = heap.allocate(content.length + 1);
            memory.set([...content].map(c=>c.charCodeAt(0)), at);
            view.setUint32(dataOut, at, true);
            view.setUint32(bytesOut, content.length, true);
            return D3D_OK;
        }
        if (entry === INCLUDE_CLOSE)
        {
            return D3D_OK;
        }
        const slot = entry - ENTRY;
        const self = objects.get(args[0]);
        if (!self)
        {
            throw new Error(`a call on ${args[0].toString(16)}, which is no object`);
        }
        if (slot === SLOT.AddRef)
        {
            self.refs++;
            calls.push({ on: self.kind, name: 'AddRef' });
            return self.refs;
        }
        if (slot === SLOT.Release)
        {
            self.refs--;
            calls.push({ on: self.kind, name: 'Release' });
            return self.refs;
        }
        if (self.kind === 'texture')
        {
            if (slot === 17)
            {
                view.setUint32(args[2] + 12, self.pool, true);
            }
            return D3D_OK;
        }
        if (self.kind === 'block')
        {
            calls.push({ on: 'block', name: slot === 4 ? 'Capture' : slot === 5 ? 'Apply'
                : `slot ${slot}`, block: args[0] });
            return D3D_OK;
        }
        // The device and the state manager: the manager's setters are the device's, in
        // the device's order, from slot 3.
        const managerNames = ['SetTransform', 'SetMaterial', 'SetLight', 'LightEnable',
            'SetRenderState', 'SetTexture', 'SetTextureStageState', 'SetSamplerState',
            'SetNPatchMode', 'SetFVF', 'SetVertexShader', 'SetVertexShaderConstantF',
            'SetVertexShaderConstantI', 'SetVertexShaderConstantB', 'SetPixelShader',
            'SetPixelShaderConstantF', 'SetPixelShaderConstantI', 'SetPixelShaderConstantB'];
        const name = self.kind === 'manager' ? managerNames[slot - 3] : SLOT_NAME[slot];
        const rest = args.slice(1);
        /** @type {any} */
        const call = { on: self.kind, name, args: rest };
        switch (name)
        {
            case 'CreateVertexShader':
            case 'CreatePixelShader': {
                const tokens = [];
                for (let at = rest[0]; ; at += 4)
                {
                    tokens.push(view.getUint32(at, true));
                    if (tokens[tokens.length - 1] === 0xffff)
                    {
                        break;
                    }
                }
                const shader = object({ kind: name === 'CreatePixelShader' ? 'ps' : 'vs',
                    tokens: Uint32Array.from(tokens) });
                view.setUint32(rest[1], shader, true);
                call.shader = shader;
                break;
            }
            case 'EndStateBlock': {
                const block = object({ kind: 'block' });
                view.setUint32(rest[0], block, true);
                call.block = block;
                break;
            }
            case 'SetVertexShaderConstantF':
            case 'SetPixelShaderConstantF':
                call.values = floats(rest[1], rest[2] * 4);
                break;
            case 'SetVertexShaderConstantI':
            case 'SetPixelShaderConstantI':
                call.values = ints(rest[1], rest[2] * 4);
                break;
            case 'SetVertexShaderConstantB':
            case 'SetPixelShaderConstantB':
                call.values = ints(rest[1], rest[2]);
                break;
            case 'SetTransform':
                call.values = floats(rest[1], 16);
                break;
            case 'SetLight':
                call.values = [view.getUint32(rest[1], true), ...floats(rest[1] + 4, 25)];
                break;
            case 'SetMaterial':
                call.values = floats(rest[0], 17);
                break;
            default:
                break;
        }
        calls.push(call);
        return D3D_OK;
    };

    /** @type {Map<number, { object: any, iid: string }>} */
    const published = new Map();
    let nextPointer = 0x3000000;
    /** @param {string} path @param {(bytes: Uint8Array) => number | Promise<number>} use */
    const withHeldFile = async(path, use)=>{
        await null;
        const file = options.held?.[path];
        return file === undefined ? null : use(Uint8Array.from(file, c=>c.charCodeAt(0)));
    };
    const host = { compiles: options.compiles ?? freshSpace('d3dx-compiles'),
        images: freshSpace('d3dx-images'),
        guest: guestOver(memory), resource: options.resource,
        heap, callGuest,
        vtables: { publish: (/** @type {any} */ obj, /** @type {string} */ iid)=>{
            nextPointer += 16;
            published.set(nextPointer, { object: obj, iid });
            return nextPointer;
        } },
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            diverged.push(`${api}: ${detail}`),
        currentThread: ()=>(inHandler || holding ? caller : undefined),
        withHeldFile: options.held && withHeldFile,
        shaderCompiled: options.shaderCompiled,
    };
    const fns = /** @type {any} */ (createD3dxFunctions(host, { version: options.version }));

    /** @param {string} value */
    const put = value=>{
        const at = heap.allocate(value.length + 1);
        memory.set([...value].map(c=>c.charCodeAt(0) & 0xff), at);
        memory[at + value.length] = 0;
        return at;
    };
    /** @param {number[]} values */
    const putFloats = values=>{
        const at = heap.allocate(values.length * 4);
        values.forEach((v, i)=>view.setFloat32(at + i * 4, v, true));
        return at;
    };
    /** @param {number[]} values */
    const putInts = values=>{
        const at = heap.allocate(values.length * 4);
        values.forEach((v, i)=>view.setUint32(at + i * 4, v >>> 0, true));
        return at;
    };
    const out = (/** @type {number} */ bytes = 4)=>{
        const at = heap.allocate(bytes);
        memory.fill(0xcd, at, at + bytes);
        return at;
    };
    /** @param {number} at */
    const u32 = at=>view.getUint32(at, true);

    /**
     * A function of the library, the way the bridge calls it.
     *
     * @param {string} name @param {...number} args
     * @returns {Promise<number>}
     */
    const fn = async(name, ...args)=>{
        assert.equal(argBytesOf(fns[name]), args.length * 4,
            `${name} takes ${args.length} arguments`);
        inHandler = true;
        let answer;
        try
        {
            answer = fns[name].handler(args);
        }
        finally
        {
            inHandler = false;
        }
        return (await answer) >>> 0;
    };
    /**
     * The same where the handler may call the guest before it returns, as the bridge lets one
     * that still holds the processor. @param {string} name @param {number[]} args
     */
    const held = (name, args)=>{
        holding = true;
        try
        {
            return fns[name].handler(args);
        }
        finally
        {
            holding = false;
        }
    };
    /**
     * A method of an object the layer published, by name.
     *
     * @param {number} pointer @param {string} name @param {...number} args
     * @returns {Promise<number>}
     */
    const call = async(pointer, name, ...args)=>{
        const entry = published.get(pointer);
        if (!entry)
        {
            throw new Error(`no object at ${pointer}`);
        }
        const methods = entry.object.interfaceFor(entry.iid).methods;
        const method = methods.find((/** @type {any} */ m)=>m.name === name);
        assert.ok(method, `${name} is a method`);
        assert.equal(argBytesOf(method, { method: true }), args.length * 4 + 4,
            `${name} takes ${args.length}`);
        if (method.builtin === 'release')
        {
            inHandler = true;
            let last;
            try
            {
                last = entry.object.lastRelease?.();
            }
            finally
            {
                inHandler = false;
            }
            await last;
            return entry.object.release();
        }
        if (method.builtin === 'addRef')
        {
            return entry.object.addRef();
        }
        inHandler = true;
        let answer;
        try
        {
            answer = method.invoke(entry.object, args);
        }
        finally
        {
            inHandler = false;
        }
        return (await answer) >>> 0;
    };

    /**
     * An effect from source on the device.
     *
     * @param {string} source
     * @param {{ pool?: number, flags?: number, include?: boolean, errors?: boolean }} [how]
     */
    const effect = async(source, how = {})=>{
        const data = put(source);
        const effectOut = out();
        const errorsOut = out();
        const answer = await fn('D3DXCreateEffect', device, data, source.length, 0,
            how.include ? include : 0, how.flags ?? 0, how.pool ?? 0, effectOut, errorsOut);
        const errors = u32(errorsOut) ? bufferText(u32(errorsOut)) : '';
        assert.equal(answer, D3D_OK, `D3DXCreateEffect: ${errors}`);
        return u32(effectOut);
    };
    /** The text of an ID3DXBuffer the layer published. @param {number} pointer */
    const bufferText = pointer=>{
        const { state } = /** @type {any} */ (published.get(pointer)).object;
        return text(state.data);
    };
    /** The bytes of an ID3DXBuffer the layer published. @param {number} pointer */
    const bufferBytes = pointer=>{
        const { state } = /** @type {any} */ (published.get(pointer)).object;
        return memory.slice(state.data, state.data + state.size);
    };
    /** A handle by name. @param {number} fx @param {string} name */
    const handle = (fx, name)=>call(fx, 'GetParameterByName', 0, put(name));
    /** The D3DXPARAMETER_DESC of a handle. @param {number} fx @param {number} h */
    const desc = async(fx, h)=>{
        const at = out(44);
        assert.equal(await call(fx, 'GetParameterDesc', h, at), D3D_OK);
        const [name, semantic, cls, type, rows, columns, elements, annotations, members, flags,
            bytes] = Array.from({ length: 11 }, (_, i)=>u32(at + i * 4));
        return { name: name ? text(name) : null, semantic: semantic ? text(semantic) : null, cls,
            type, rows, columns, elements, annotations, members, flags, bytes };
    };
    return { held, memory, view, heap, freed, objects, object, device, manager, include, calls,
        opened, port: host.guest,
        diverged, fns, fn, call, put, putFloats, putInts, out, u32, floats, ints, text, effect,
        /** A call into the guest made at once, outside any handler. @param {number} entry @param {number[]} args */
        callGuestNow: (entry, args)=>callGuest({ entry, args, thread: caller }),
        bufferText, bufferBytes, handle, desc, published };
}

// ---- the contract: exports, vtables ------------------------------------------------------

test('every effect function is exported with the width of its arguments', ()=>{
    const { fns } = guest();
    /** Arguments of each, as d3dx9effect.h declares them. */
    const widths = {
        D3DXCreateEffect: 9, D3DXCreateEffectEx: 10, D3DXCreateEffectFromFileA: 8,
        D3DXCreateEffectFromFileW: 8, D3DXCreateEffectFromFileExA: 9,
        D3DXCreateEffectFromFileExW: 9, D3DXCreateEffectFromResourceA: 9,
        D3DXCreateEffectFromResourceW: 9, D3DXCreateEffectFromResourceExA: 10,
        D3DXCreateEffectFromResourceExW: 10, D3DXCreateEffectPool: 1,
        D3DXCreateEffectCompiler: 7, D3DXCreateEffectCompilerFromFileA: 6,
        D3DXCreateEffectCompilerFromFileW: 6, D3DXCreateEffectCompilerFromResourceA: 7,
        D3DXCreateEffectCompilerFromResourceW: 7, D3DXDisassembleEffect: 3,
    };
    for (const [name, count] of Object.entries(widths))
    {
        assert.equal(argBytesOf(fns[name]), count * 4, name);
    }
});

/** ID3DXBaseEffect's methods after IUnknown's, in d3dx9effect.h's order, with their arguments. */
const BASE = [['GetDesc', 1], ['GetParameterDesc', 2], ['GetTechniqueDesc', 2],
    ['GetPassDesc', 2], ['GetFunctionDesc', 2], ['GetParameter', 2], ['GetParameterByName', 2],
    ['GetParameterBySemantic', 2], ['GetParameterElement', 2], ['GetTechnique', 1],
    ['GetTechniqueByName', 1], ['GetPass', 2], ['GetPassByName', 2], ['GetFunction', 1],
    ['GetFunctionByName', 1], ['GetAnnotation', 2], ['GetAnnotationByName', 2], ['SetValue', 3],
    ['GetValue', 3], ['SetBool', 2], ['GetBool', 2], ['SetBoolArray', 3], ['GetBoolArray', 3],
    ['SetInt', 2], ['GetInt', 2], ['SetIntArray', 3], ['GetIntArray', 3], ['SetFloat', 2],
    ['GetFloat', 2], ['SetFloatArray', 3], ['GetFloatArray', 3], ['SetVector', 2],
    ['GetVector', 2], ['SetVectorArray', 3], ['GetVectorArray', 3], ['SetMatrix', 2],
    ['GetMatrix', 2], ['SetMatrixArray', 3], ['GetMatrixArray', 3], ['SetMatrixPointerArray', 3],
    ['GetMatrixPointerArray', 3], ['SetMatrixTranspose', 2], ['GetMatrixTranspose', 2],
    ['SetMatrixTransposeArray', 3], ['GetMatrixTransposeArray', 3],
    ['SetMatrixTransposePointerArray', 3], ['GetMatrixTransposePointerArray', 3],
    ['SetString', 2], ['GetString', 2], ['SetTexture', 2], ['GetTexture', 2],
    ['GetPixelShader', 2], ['GetVertexShader', 2], ['SetArrayRange', 3]];

/** ID3DXEffect's own, as d3dx9_27 and later have them; earlier versions lack two. */
const EFFECT = [['GetPool', 1], ['SetTechnique', 1], ['GetCurrentTechnique', 0],
    ['ValidateTechnique', 1], ['FindNextValidTechnique', 2], ['IsParameterUsed', 2],
    ['Begin', 2], ['BeginPass', 1], ['CommitChanges', 0], ['EndPass', 0], ['End', 0],
    ['GetDevice', 1], ['OnLostDevice', 0], ['OnResetDevice', 0], ['SetStateManager', 1],
    ['GetStateManager', 1], ['BeginParameterBlock', 0], ['EndParameterBlock', 0],
    ['ApplyParameterBlock', 1], ['DeleteParameterBlock', 1], ['CloneEffect', 2],
    ['SetRawValue', 4]];

test('the vtables are in the header\'s order, each slot popping its own arguments', ()=>{
    const host = { guest: guestOver(new Uint8Array(4)) };
    const helpers = { giveBuffer: ()=>0, includer: ()=>async()=>null, macrosAt: ()=>[],
        compile: ()=>assert.fail('nothing is compiled here'), publishConstantTable: ()=>0 };
    /** @param {any} descriptor */
    const slots = descriptor=>descriptor.methods.map((/** @type {any} */ m)=>
        [m.name, argBytesOf(m, { method: true }) / 4 - 1]);
    const latest = createEffects(host, helpers);
    assert.equal(latest.effectInterface.id, IID_ID3DXEFFECT);
    for (const { id, methods } of [latest.effectInterface, latest.compilerInterface])
    {
        assert.equal(asDeclared(id, [...IUNKNOWN_METHODS, ...methods]), null);
    }
    assert.deepEqual(slots(latest.effectInterface), [...BASE, ...EFFECT]);
    const v26 = createEffects(host, helpers, { version: 26 });
    assert.equal(v26.effectInterface.id, IID_ID3DXEFFECT_26);
    assert.deepEqual(slots(v26.effectInterface), [...BASE,
        ...EFFECT.filter(([name])=>name !== 'SetRawValue')]);
    const v25 = createEffects(host, helpers, { version: 25 });
    assert.equal(v25.effectInterface.id, IID_ID3DXEFFECT_25);
    assert.deepEqual(slots(v25.effectInterface), [...BASE,
        ...EFFECT.filter(([name])=>name !== 'SetRawValue' && name !== 'DeleteParameterBlock')]);
    assert.equal(latest.compilerInterface.id, IID_ID3DXEFFECTCOMPILER);
    assert.deepEqual(slots(latest.compilerInterface), [...BASE, ['SetLiteral', 2],
        ['GetLiteral', 2], ['CompileEffect', 3], ['CompileShader', 6]]);
    assert.equal(latest.poolInterface.id, IID_ID3DXEFFECTPOOL);
    assert.deepEqual(latest.poolInterface.methods, []);
});

test('each width places its own code of the setters, the passes and the commit', ()=>{
    /** @param {4 | 8} pointerSize */
    const methodsAt = pointerSize=>{
        const memory = new Uint8Array(1 << 16);
        let next = 0x1000;
        const host = { guest: guestOver(memory, pointerSize),
            heap: { allocate: (/** @type {number} */ bytes)=>{
                const at = next;
                next += (bytes + 15) & ~15;
                return at;
            }, free: ()=>{} } };
        const helpers = { giveBuffer: ()=>0, includer: ()=>async()=>null, macrosAt: ()=>[],
            compile: ()=>assert.fail('nothing is compiled here'),
            publishConstantTable: ()=>0 };
        const methods = /** @type {any[]} */ (createEffects(host, helpers).effectInterface.methods);
        return { memory, named: (/** @type {string} */ name)=>methods.find(m=>m.name === name) };
    };
    const SETTERS = ['SetMatrix', 'SetVector', 'SetInt', 'SetBool', 'SetTexture',
        'SetFloatArray', 'SetMatrixPointerArray', 'SetFloat', 'SetValue'];
    for (const [pointerSize, compiled, commits] of /** @type {const} */ ([
        [4, SETTERS_32, COMMIT_32], [8, SETTERS_64, COMMIT_64]]))
    {
        const { memory, named } = methodsAt(pointerSize);
        for (const name of SETTERS)
        {
            const slot = named(name).guest;
            assert.equal(slot?.wide, true, `${name} at ${pointerSize}: a guest slot`);
            const at = slot({ trap: 0x7000 });
            const { code, host } = /** @type {Record<string, any>} */ (compiled)[name];
            assert.deepEqual([...memory.subarray(at, at + host - 1)],
                [...code.subarray(0, host - 1)], `${name} at ${pointerSize}: its code`);
        }
        for (const name of ['CommitChanges', 'BeginPass', 'Begin', 'SetTechnique'])
        {
            const at = named(name).guest({ trap: 0x7000 });
            assert.deepEqual([...memory.subarray(at, at + 8)],
                [.../** @type {any} */ (commits)[name].code.subarray(0, 8)],
                `${name} at ${pointerSize}: its code`);
        }
    }
});

// ---- making one -----------------------------------------------------------------------

const MINIMAL = 'technique t { pass p { } }';

test('D3DXCreateEffect checks its arguments as D3DX does', async()=>{
    const g = guest();
    const data = g.put(MINIMAL);
    const effectOut = g.out();
    assert.equal(await g.fn('D3DXCreateEffect', 0, data, MINIMAL.length, 0, 0, 0, 0, effectOut, 0),
        D3DERR_INVALIDCALL, 'no device');
    assert.equal(g.u32(effectOut), 0, 'the out pointer is cleared first');
    assert.equal(await g.fn('D3DXCreateEffect', g.device, 0, 0, 0, 0, 0, 0, effectOut, 0),
        D3DERR_INVALIDCALL, 'no data');
    assert.equal(await g.fn('D3DXCreateEffect', g.device, data, 0, 0, 0, 0, 0, effectOut, 0),
        E_FAIL, 'no length');
    assert.equal(await g.fn('D3DXCreateEffect', g.device, data, MINIMAL.length, 0, 0, 0, 0, 0, 0),
        D3D_OK, 'nowhere to put it is no error');
    const fx = await g.effect(MINIMAL);
    const at = g.out(16);
    assert.equal(await g.call(fx, 'GetDesc', at), D3D_OK);
    assert.equal(g.text(g.u32(at)), 'D3DX Effect Compiler');
    assert.deepEqual([g.u32(at + 4), g.u32(at + 8), g.u32(at + 12)], [0, 1, 0],
        'parameters, techniques, functions');
    assert.equal(await g.call(fx, 'GetDesc', 0), D3DERR_INVALIDCALL);
});

test('a compiled fx_2_0 effect is read, a broken one refused; source is compiled', async()=>{
    const g = guest();
    // The body: an empty name, the name 'T', an int's type, the value 1; then one
    // technique 'T' of one unnamed pass setting ZEnable to it.
    const body = [0, 2, 0x54, 2, 0, 0, 0, 0, 1, 1, 1, 0, 1, 0, 0, 4, 0, 1, 0, 0, 1, 0, 0, 12, 40,
        0, 0];
    const effectOut = g.out();
    assert.equal(await g.fn('D3DXCreateEffect', g.device, g.putInts([0xfeff0901, 44, ...body]),
        8 + body.length * 4, 0, 0, 0, 0, effectOut, 0), D3D_OK);
    const fx = g.u32(effectOut);
    const desc = g.out(16);
    assert.equal(await g.call(fx, 'GetDesc', desc), D3D_OK);
    assert.deepEqual([g.u32(desc + 4), g.u32(desc + 8)], [0, 1], 'parameters, techniques');
    const technique = await g.call(fx, 'GetTechniqueByName', g.put('T\0'));
    assert.notEqual(technique, 0);

    const broken = g.putInts([0xfeff0901, 0, 0, 0]);
    assert.equal(await g.fn('D3DXCreateEffect', g.device, broken, 16, 0, 0, 0, 0, effectOut, 0),
        D3DXERR_INVALIDDATA);
    assert.equal(g.u32(effectOut), 0);
    assert.match(g.diverged.join('\n'), /refused: error: /);
    const errorsOut = g.out();
    const bad = 'float4 f( : COLOR { return 0; }';
    assert.equal(await g.fn('D3DXCreateEffect', g.device, g.put(bad), bad.length, 0, 0, 0, 0,
        effectOut, errorsOut), E_FAIL, 'a syntax error');
    assert.match(g.bufferText(g.u32(errorsOut)), /^memory\(1,\d+\): error X3000/);
});

// ---- parameters ---------------------------------------------------------------------

const VALUES = `
float f = 0.1;
float1 f1 = {1.1};
float2 f2 = {2.1, 2.2};
float3 f3 = {3.1, 3.2, 3.3};
float4 f4 = {4.1, 4.2, 4.3, 4.4};
float1x1 f11 = {11.1};
float2x1 f21 = {{21.11, 21.21}};
float2x3 f23 = {{23.11, 23.21}, {23.12, 23.22}, {23.13, 23.23}};
float4x4 f44 = {{44.11, 44.21, 44.31, 44.41}, {44.12, 44.22, 44.32, 44.42},
        {44.13, 44.23, 44.33, 44.43}, {44.14, 44.24, 44.34, 44.44}};
float f_2[2] = {0.101, 0.102};
float4 f4_2[2] = {{4.101, 4.201, 4.301, 4.401}, {4.102, 4.202, 4.302, 4.402}};
float2x2 f22_2[2] = {{{22.1101, 22.2101}, {22.1201, 22.2201}},
        {{22.1102, 22.2102}, {22.1202, 22.2202}}};
int i = 1;
int4 i4 = {41, 42, 43, 44};
int2x3 i23 = {{2311, 2321}, {2312, 2322}, {2313, 2323}};
bool b = true;
bool3 b3 = {true, false, true};
string s = "test";
string s_2[2] = {"test1", "test2"};
texture2D tex;
Vertexshader v;
Vertexshader v_2[2];
Pixelshader p;
Pixelshader p_2[2];
technique t { pass p { } }
`;

/**
 * What D3DX describes each parameter of VALUES as, and holds for it.
 *
 * @type {[string, number, number, number, number, number, number, number[] | null][]}
 */
const EXPECTED = [
    ['f', PC.SCALAR, PT.FLOAT, 1, 1, 0, 4, [0.1]],
    ['f1', PC.VECTOR, PT.FLOAT, 1, 1, 0, 4, [1.1]],
    ['f2', PC.VECTOR, PT.FLOAT, 1, 2, 0, 8, [2.1, 2.2]],
    ['f3', PC.VECTOR, PT.FLOAT, 1, 3, 0, 12, [3.1, 3.2, 3.3]],
    ['f4', PC.VECTOR, PT.FLOAT, 1, 4, 0, 16, [4.1, 4.2, 4.3, 4.4]],
    ['f11', PC.MATRIX_ROWS, PT.FLOAT, 1, 1, 0, 4, [11.1]],
    ['f21', PC.MATRIX_ROWS, PT.FLOAT, 2, 1, 0, 8, [21.11, 21.21]],
    ['f23', PC.MATRIX_ROWS, PT.FLOAT, 2, 3, 0, 24, [23.11, 23.21, 23.12, 23.22, 23.13, 23.23]],
    ['f44', PC.MATRIX_ROWS, PT.FLOAT, 4, 4, 0, 64, [44.11, 44.21, 44.31, 44.41, 44.12, 44.22,
        44.32, 44.42, 44.13, 44.23, 44.33, 44.43, 44.14, 44.24, 44.34, 44.44]],
    ['f_2', PC.SCALAR, PT.FLOAT, 1, 1, 2, 8, [0.101, 0.102]],
    ['f4_2', PC.VECTOR, PT.FLOAT, 1, 4, 2, 32, [4.101, 4.201, 4.301, 4.401, 4.102, 4.202, 4.302,
        4.402]],
    ['f22_2', PC.MATRIX_ROWS, PT.FLOAT, 2, 2, 2, 32, [22.1101, 22.2101, 22.1201, 22.2201,
        22.1102, 22.2102, 22.1202, 22.2202]],
    ['i', PC.SCALAR, PT.INT, 1, 1, 0, 4, [1]],
    ['i4', PC.VECTOR, PT.INT, 1, 4, 0, 16, [41, 42, 43, 44]],
    ['i23', PC.MATRIX_ROWS, PT.INT, 2, 3, 0, 24, [2311, 2321, 2312, 2322, 2313, 2323]],
    ['b', PC.SCALAR, PT.BOOL, 1, 1, 0, 4, [1]],
    ['b3', PC.VECTOR, PT.BOOL, 1, 3, 0, 12, [1, 0, 1]],
    ['s', PC.OBJECT, PT.STRING, 0, 0, 0, 4, null],
    ['s_2', PC.OBJECT, PT.STRING, 0, 0, 2, 8, null],
    ['tex', PC.OBJECT, PT.TEXTURE2D, 0, 0, 0, 4, null],
    ['v', PC.OBJECT, PT.VERTEXSHADER, 0, 0, 0, 4, null],
    ['v_2', PC.OBJECT, PT.VERTEXSHADER, 0, 0, 2, 8, null],
    ['p', PC.OBJECT, PT.PIXELSHADER, 0, 0, 0, 4, null],
    ['p_2', PC.OBJECT, PT.PIXELSHADER, 0, 0, 2, 8, null],
];

test('parameters are described and hold their defaults as D3DX lays them out', async()=>{
    const g = guest();
    const fx = await g.effect(VALUES);
    const at = g.out(16);
    await g.call(fx, 'GetDesc', at);
    assert.equal(g.u32(at + 4), EXPECTED.length, 'every parameter, in order');
    for (const [index, [name, cls, type, rows, columns, elements, bytes, values]] of
        EXPECTED.entries())
    {
        const h = await g.call(fx, 'GetParameter', 0, index);
        assert.equal(await g.handle(fx, name), h, `${name} by name`);
        const d = await g.desc(fx, h);
        assert.deepEqual([d.name, d.cls, d.type, d.rows, d.columns, d.elements, d.bytes],
            [name, cls, type, rows, columns, elements, bytes], `${name}'s description`);
        if (!values)
        {
            continue;
        }
        const data = g.out(bytes);
        assert.equal(await g.call(fx, 'GetValue', h, data, bytes), D3D_OK);
        const got = type === PT.FLOAT ? g.floats(data, values.length)
            : g.ints(data, values.length);
        assert.deepEqual(got, values.map(x=>(type === PT.FLOAT ? Math.fround(x) : x)), name);
    }
    const s = await g.handle(fx, 's');
    const sOut = g.out();
    assert.equal(await g.call(fx, 'GetString', s, sOut), D3D_OK);
    assert.equal(g.text(g.u32(sOut)), 'test');
    const s2 = await g.handle(fx, 's_2[1]');
    assert.equal(await g.call(fx, 'GetString', s2, sOut), D3D_OK);
    assert.equal(g.text(g.u32(sOut)), 'test2');
    assert.equal(await g.call(fx, 'SetString', s, g.put('other')), D3D_OK);
    await g.call(fx, 'GetString', s, sOut);
    assert.equal(g.text(g.u32(sOut)), 'other');
});

test('an effect is built once per source, macros and flags; any of them apart builds it again',
    async()=>{
        /** @type {string[]} */
        const shaders = [];
        const g = guest({ shaderCompiled: record=>{
            if (record.profile !== 'fx')
            {
                shaders.push(record.profile);
            }
        } });
        const source = 'float4 ps() : COLOR { return 1; }\n'
            + 'technique t { pass p { PixelShader = compile ps_2_0 ps(); } }\n';
        await g.effect(source);
        assert.deepEqual(shaders, ['ps_2_0']);
        await g.effect(source);
        assert.deepEqual(shaders, ['ps_2_0'], 'the same source is the effect built before');
        await g.effect(source, { flags: 0x1 });
        assert.equal(shaders.length, 2, 'other flags build it again');
        await g.effect(`${source} `);
        assert.equal(shaders.length, 3, 'another source builds it again');
        await g.effect(source);
        assert.equal(shaders.length, 3, 'the first is still kept');
    });

test('an effect of an earlier process has its shaders from the cache, those bound to arguments too',
    async()=>{
        const space = freshSpace('d3dx-compiles');
        let compiled = 0;
        const compiles = { ...space, put: (/** @type {[string, Uint8Array]} */ ...kept)=>{
            compiled++;
            return space.put(...kept);
        } };
        const source = 'float4 ps(uniform float k) : COLOR { return k; }\n'
            + 'technique t { pass a { PixelShader = compile ps_2_0 ps(0.25); }\n'
            + 'pass b { PixelShader = compile ps_2_0 ps(0.5); } }\n';
        const start = async()=>{
            /** @type {number[][]} */
            const shaders = [];
            const g = guest({ compiles, shaderCompiled: record=>{
                if (record.profile !== 'fx')
                {
                    shaders.push([...record.tokens ?? []]);
                }
            } });
            await g.effect(source);
            return shaders;
        };
        const first = await start();
        assert.equal(first.length, 2);
        assert.notDeepEqual(first[0], first[1], 'each argument is a shader of its own');
        assert.equal(compiled, 2);
        assert.deepEqual(await start(), first);
        assert.equal(compiled, 2, 'the second start compiles nothing');
    });

test('a string array sized by its list has that many elements, each its string', async()=>{
    // Battlefield 2's renderer walks `string reqVertexElement[] = {...}` by
    // the description's element count; an open length read as 0xffffffff.
    const g = guest();
    const fx = await g.effect('string names[] = {"Position", "Normal"};\n'
        + 'float4 ps() : COLOR { return 1; }\n'
        + 'technique t { pass p { PixelShader = compile ps_2_0 ps(); } }\n');
    const names = await g.handle(fx, 'names');
    assert.equal((await g.desc(fx, names)).elements, 2);
    const out = g.out();
    for (const [index, text] of /** @type {[number, string][]} */ ([[0, 'Position'],
        [1, 'Normal']]))
    {
        const element = await g.call(fx, 'GetParameterElement', names, index);
        assert.ok(element);
        assert.equal(await g.call(fx, 'GetString', element, out), D3D_OK);
        assert.equal(g.text(g.u32(out)), text);
    }
    assert.equal(await g.call(fx, 'GetParameterElement', names, 2), 0);
});

test('an annotation array sized by its list has that many elements', async()=>{
    // Battlefield 2 sizes an allocation by a technique's `Declaration`
    // annotation; an open length came out as -1 elements, a -4-byte block.
    const g = guest();
    const fx = await g.effect('float4 ps() : COLOR { return 1; }\n'
        + 'technique t < int Declaration[] = { 0, 3, 1, 2 }; string list[] = {"a", "b"}; >\n'
        + '{ pass p { PixelShader = compile ps_2_0 ps(); } }\n');
    const technique = await g.call(fx, 'GetTechnique', 0);
    const declaration = await g.call(fx, 'GetAnnotationByName', technique, g.put('Declaration'));
    assert.ok(declaration);
    assert.equal((await g.desc(fx, declaration)).elements, 4);
    const ints = g.out(16);
    assert.equal(await g.call(fx, 'GetIntArray', declaration, ints, 4), D3D_OK);
    assert.deepEqual(g.ints(ints, 4), [0, 3, 1, 2]);
    const list = await g.call(fx, 'GetAnnotationByName', technique, g.put('list'));
    assert.equal((await g.desc(fx, list)).elements, 2);
});

test('the setters and getters convert as D3DX does, and refuse the wrong shape', async()=>{
    const g = guest();
    const fx = await g.effect(VALUES);
    const pf = g.out();
    const [f, i, b, f4, i4, f44, f_2, f4_2, f23, tex] = await Promise.all(['f', 'i', 'b', 'f4',
        'i4', 'f44', 'f_2', 'f4_2', 'f23', 'tex'].map(name=>g.handle(fx, name)));
    // Scalars: a float read as an int is truncated, anything read as a BOOL is its DWORD
    // not being zero.
    assert.equal(await g.call(fx, 'SetFloat', f, new Uint32Array(Float32Array.of(2.75).buffer)[0]),
        D3D_OK);
    assert.equal(await g.call(fx, 'GetInt', f, pf), D3D_OK);
    assert.equal(g.u32(pf), 2);
    assert.equal(await g.call(fx, 'GetBool', f, pf), D3D_OK);
    assert.equal(g.u32(pf), 1);
    assert.equal(await g.call(fx, 'SetInt', i, -3), D3D_OK);
    assert.equal(await g.call(fx, 'GetFloat', i, pf), D3D_OK);
    assert.equal(g.floats(pf, 1)[0], -3);
    assert.equal(await g.call(fx, 'SetBool', b, 0), D3D_OK);
    assert.equal(await g.call(fx, 'GetBool', b, pf), D3D_OK);
    assert.equal(g.u32(pf), 0);
    assert.equal(await g.call(fx, 'SetFloat', f4, 0), D3DERR_INVALIDCALL, 'not a scalar');
    assert.equal(await g.call(fx, 'GetFloat', f_2, pf), D3DERR_INVALIDCALL, 'an array');
    // An int given to a vector of three or four is a colour, ARGB, and back.
    assert.equal(await g.call(fx, 'SetInt', f4, 0x80ff4000), D3D_OK);
    const v = g.out(16);
    assert.equal(await g.call(fx, 'GetVector', f4, v), D3D_OK);
    assert.deepEqual(g.floats(v, 4), [255, 64, 0, 128].map(x=>Math.fround(x
        * Math.fround(1 / 255))));
    assert.equal(await g.call(fx, 'GetInt', f4, pf), D3D_OK);
    assert.equal(g.u32(pf), 0x80ff4000);
    // A vector given to an int is packed the same way.
    const red = g.putFloats([1, 0, 0, 0.5]);
    const iOnly = await g.handle(fx, 'i');
    assert.equal(await g.call(fx, 'SetVector', iOnly, red), D3D_OK);
    assert.equal(await g.call(fx, 'GetInt', iOnly, pf), D3D_OK);
    assert.equal(g.u32(pf), 0x7fff0000);
    // Vectors convert per component.
    assert.equal(await g.call(fx, 'SetVector', i4, g.putFloats([1.9, -2.9, 3, 4])), D3D_OK);
    const ints = g.out(16);
    assert.equal(await g.call(fx, 'GetIntArray', i4, ints, 4), D3D_OK);
    assert.deepEqual(g.ints(ints, 4), [1, -2, 3, 4]);
    // Matrices: by row; the transposed setter and getter by column.
    const m = g.putFloats(Array.from({ length: 16 }, (_, k)=>k));
    assert.equal(await g.call(fx, 'SetMatrix', f44, m), D3D_OK);
    const back = g.out(64);
    assert.equal(await g.call(fx, 'GetMatrixTranspose', f44, back), D3D_OK);
    assert.deepEqual(g.floats(back, 16), [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15]);
    assert.equal(await g.call(fx, 'SetMatrixTranspose', f23, m), D3D_OK);
    const f23Out = g.out(24);
    assert.equal(await g.call(fx, 'GetFloatArray', f23, f23Out, 6), D3D_OK);
    assert.deepEqual(g.floats(f23Out, 6), [0, 4, 8, 1, 5, 9], 'a 2x3 from the columns');
    assert.equal(await g.call(fx, 'GetMatrix', f23, back), D3D_OK);
    assert.deepEqual(g.floats(back, 16), [0, 4, 8, 0, 1, 5, 9, 0, 0, 0, 0, 0, 0, 0, 0, 0],
        'zero outside the rows and columns');
    assert.equal(await g.call(fx, 'SetMatrix', f4, m), D3DERR_INVALIDCALL, 'a vector');
    // Arrays: as many as given, or the array's length.
    assert.equal(await g.call(fx, 'SetVectorArray', f4_2, g.putFloats([1, 2, 3, 4, 5, 6, 7, 8]),
        2), D3D_OK);
    const arr = g.out(32);
    assert.equal(await g.call(fx, 'GetVectorArray', f4_2, arr, 2), D3D_OK);
    assert.deepEqual(g.floats(arr, 8), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(await g.call(fx, 'SetVectorArray', f4_2, arr, 3), D3DERR_INVALIDCALL);
    assert.equal(await g.call(fx, 'SetFloatArray', f_2, g.putFloats([7, 8, 9]), 3), D3D_OK);
    assert.equal(await g.call(fx, 'GetFloatArray', f_2, arr, 2), D3D_OK);
    assert.deepEqual(g.floats(arr, 2), [7, 8]);
    // SetValue takes at least the parameter's bytes.
    assert.equal(await g.call(fx, 'SetValue', f4, g.putFloats([9, 9, 9]), 12), D3DERR_INVALIDCALL);
    assert.equal(await g.call(fx, 'SetValue', f4, g.putFloats([9, 8, 7, 6]), 16), D3D_OK);
    assert.equal(await g.call(fx, 'GetVector', f4, v), D3D_OK);
    assert.deepEqual(g.floats(v, 4), [9, 8, 7, 6]);
    // Textures: GetTexture hands back a reference the caller releases.
    const texture = g.object({ kind: 'texture', pool: 1 });
    assert.equal(await g.call(fx, 'SetTexture', tex, texture), D3D_OK);
    assert.equal(await g.call(fx, 'GetTexture', tex, pf), D3D_OK);
    assert.equal(g.u32(pf), texture);
    assert.equal(g.objects.get(texture).refs, 2);
    assert.equal(await g.call(fx, 'SetTexture', f, texture), D3DERR_INVALIDCALL, 'not a texture');
    // A handle may be the name.
    assert.equal(await g.call(fx, 'SetFloat', g.put('f'), 0), D3D_OK);
    assert.equal(await g.call(fx, 'SetFloat', g.put('nothing'), 0), D3DERR_INVALIDCALL);
});

/** Wine's test of names: elements, members and annotations, each found its documented way. */
const NAMES = `
float a;
float b[1];
float c <float d = 3;>;
struct {float e;} f;
float g <float h[1] = {3};>;
struct s {float j;};
float i <s k[1] = {4};>;
technique t <s l[1] = {5};> { pass p <s m[1] = {6};> { } }
`;

test('names: elements by [n], members by ., annotations by @, as D3DX looks them up', async()=>{
    const g = guest();
    const fx = await g.effect(NAMES);
    /** @param {number} parent @param {string | null} name */
    const byName = async(parent, name)=>g.call(fx, 'GetParameterByName', parent,
        name === null ? 0 : g.put(name));
    const s = (/** @type {string} */ x)=>g.put(x);
    const a = await byName(0, 'a');
    assert.ok(a);
    assert.equal(await byName(s('a'), null), a, 'a parent and no name is the parent');
    for (const [parent, name] of [[0, 'a.'], [s('a.'), null], [s('a'), '.'], [0, 'a.invalid'],
        [s('a'), 'invalid'], [0, 'a[]'], [0, 'a[0]'], [s('a'), '[0]'], [0, 'a@'], [0, 'a@invalid'],
        [0, 'invalid1'], [0, null], [s('invalid1'), 'invalid2']])
    {
        assert.equal(await byName(/** @type {number} */ (parent), /** @type {any} */ (name)), 0,
            `${parent} ${name}`);
    }
    assert.equal(await g.call(fx, 'GetParameterElement', s('a'), 0), 0);
    const b0 = await byName(0, 'b[0]');
    assert.ok(b0);
    assert.equal(await byName(s('b[0]'), null), b0);
    assert.equal(await g.call(fx, 'GetParameterElement', s('b'), 0), b0);
    assert.equal(await byName(s('b'), '[0]'), 0);
    assert.equal(await byName(0, 'b[1]'), 0);
    assert.equal(await g.call(fx, 'GetParameterElement', s('b'), 1), 0);
    const cd = await byName(0, 'c@d');
    assert.ok(cd);
    assert.equal(await g.call(fx, 'GetAnnotationByName', s('c'), s('d')), cd);
    assert.equal(await g.call(fx, 'GetAnnotation', s('c'), 0), cd);
    assert.equal(await g.call(fx, 'GetAnnotation', s('c'), 1), 0);
    assert.equal(await byName(s('c'), '@d'), 0);
    assert.equal(await byName(s('c@'), 'd'), 0);
    assert.equal((await g.desc(fx, cd)).flags, 4, 'D3DX_PARAMETER_ANNOTATION');
    const pf = g.out();
    assert.equal(await g.call(fx, 'GetFloat', cd, pf), D3D_OK);
    assert.equal(g.floats(pf, 1)[0], 3);
    const fe = await byName(0, 'f.e');
    assert.ok(fe);
    assert.equal(await byName(s('f'), 'e'), fe);
    assert.equal(await byName(s('f'), '.e'), 0);
    assert.equal(await byName(s('f.'), 'e'), 0);
    const fDesc = await g.desc(fx, await byName(0, 'f'));
    assert.deepEqual([fDesc.cls, fDesc.type, fDesc.members, fDesc.bytes],
        [PC.STRUCT, PT.VOID, 1, 4]);
    const gh = await byName(0, 'g@h[0]');
    assert.ok(gh);
    assert.equal(await g.call(fx, 'GetAnnotationByName', s('g'), s('h[0]')), gh);
    assert.equal(await g.call(fx, 'GetParameterElement', s('g@h'), 0), gh);
    assert.equal(await g.call(fx, 'GetParameterElement', await g.call(fx, 'GetAnnotation',
        s('g'), 0), 0), gh);
    const ikj = await byName(0, 'i@k[0].j');
    assert.ok(ikj);
    assert.equal(await g.call(fx, 'GetAnnotationByName', s('i'), s('k[0].j')), ikj);
    assert.equal(await byName(await g.call(fx, 'GetParameterElement', s('i@k'), 0), 'j'), ikj);
    const tl = await g.call(fx, 'GetAnnotationByName', s('t'), s('l[0].j'));
    assert.ok(tl, 'a technique\'s annotation, under its name');
    assert.equal(await g.call(fx, 'GetFloat', tl, pf), D3D_OK);
    assert.equal(g.floats(pf, 1)[0], 5);
    const pass = await g.call(fx, 'GetPassByName', s('t'), s('p'));
    const pm = await g.call(fx, 'GetAnnotationByName', pass, s('m[0].j'));
    assert.ok(pm, 'a pass\'s');
    assert.equal(await g.call(fx, 'GetFloat', pm, pf), D3D_OK);
    assert.equal(g.floats(pf, 1)[0], 6);
});

test('a parameter is found by its semantic without regard to case', async()=>{
    const g = guest();
    const fx = await g.effect('float4x4 wvp : WorldViewProjection; float x; '
        + 'struct S { float a : ALPHA; float b; } st; technique t { pass p { } }');
    const wvp = await g.handle(fx, 'wvp');
    assert.equal(await g.call(fx, 'GetParameterBySemantic', 0, g.put('worldviewprojection')), wvp);
    assert.equal(await g.call(fx, 'GetParameterBySemantic', 0, g.put('none')), 0);
    assert.equal(await g.call(fx, 'GetParameterBySemantic', 0, 0), await g.handle(fx, 'x'),
        'no semantic finds the first without one');
    assert.equal(await g.call(fx, 'GetParameterBySemantic', await g.handle(fx, 'st'),
        g.put('alpha')), await g.handle(fx, 'st.a'));
    assert.equal((await g.desc(fx, wvp)).semantic, 'WorldViewProjection');
});

test('a handle of one effect names its parameter in that effect, given to another', async()=>{
    const g = guest();
    const source = 'int4 v = {1, 2, 3, 4}; technique t { pass p { } }';
    const one = await g.effect(source);
    const two = await g.effect(source);
    const h1 = await g.handle(one, 'v');
    const h2 = await g.handle(two, 'v');
    assert.notEqual(h1, h2);
    assert.equal(await g.call(two, 'SetValue', h1, g.putInts([28, 29, 30, 31]), 16), D3D_OK);
    const got = g.out(16);
    assert.equal(await g.call(one, 'GetValue', h1, got, 16), D3D_OK);
    assert.deepEqual(g.ints(got, 4), [28, 29, 30, 31]);
    assert.equal(await g.call(two, 'GetValue', h2, got, 16), D3D_OK);
    assert.deepEqual(g.ints(got, 4), [1, 2, 3, 4]);
});

// ---- techniques and passes on the device ------------------------------------------------

/**
 * Two post-processing effects of the kind a renderer builds with a pool: a highlight
 * mask (with and without a glow added) and an eight-tap blur, guarded the way such
 * files guard their HLSL from a C compiler, the one including a file of shared
 * declarations through the program's ID3DXInclude.
 */
const COMMON = `
#ifndef COMMON_FX
#define COMMON_FX
shared float4 Tint = {1, 1, 1, 1};
half Brightness(half3 c)
{
    return dot(c, float3(0.3, 0.59, 0.11));
}
#endif
`;

const MASK = `
#include "common.fx"
#ifndef WIN32
float2 SrcTexelSize;
float HighlightThreshold = 0.5;
float3 OverGlow;
sampler2D SrcMap : register(ps, s0);
sampler2D GlowMap : register(ps, s1);
struct VS_IN { float4 Pos : POSITION; float2 UV : TEXCOORD0; };
struct VS_OUT { float4 Position : POSITION; float2 UV[4] : TEXCOORD0; };
VS_OUT VS_Pass(VS_IN input)
{
    VS_OUT o = (VS_OUT)0;
    o.Position = input.Pos;
    o.UV[0] = + input.UV;
    return o;
}
half Highlights(half3 c)
{
    return smoothstep(HighlightThreshold, 1.0, Brightness(c.rgb));
}
half4 PS_Mask(VS_OUT input) : COLOR
{
    half4 c = tex2D(SrcMap, input.UV[0]);
    c.rgb *= Highlights(c.rgb);
    c.rgb += OverGlow;
    return c;
}
half4 PS_MaskGlow(VS_OUT input) : COLOR
{
    half4 c = tex2D(SrcMap, input.UV[0]);
    c.rgb *= Highlights(c.rgb);
    c.rgb += OverGlow;
    c.rgb += tex2D(GlowMap, input.UV[0]);
    return c * Tint;
}
technique Mask
{
    pass p0
    {
        VertexShader = compile vs_2_0 VS_Pass();
        PixelShader = compile ps_2_0 PS_Mask();
        MinFilter[0] = Linear;
        MagFilter[0] = Linear;
        MipFilter[0] = Point;
        AddressU[0] = Clamp;
        AddressV[0] = Clamp;
    }
}
technique MaskGlow
{
    pass p0
    {
        VertexShader = compile vs_2_0 VS_Pass();
        PixelShader = compile ps_2_0 PS_MaskGlow();
        MinFilter[0] = Linear;
        MagFilter[0] = Linear;
        MipFilter[0] = Point;
        AddressU[0] = Clamp;
        AddressV[0] = Clamp;
    }
}
#endif
`;

const BLUR = `
#ifndef WIN32
float2 TexCoordOffsets[8];
float ConvolutionKernel[8];
sampler2D ColorMap : register(ps, s0);
struct VS_IN { float4 vPos : POSITION; float2 vTex0 : TEXCOORD0; };
struct VS_OUT { float4 vPos : POSITION; float2 vTexCoord[8] : TEXCOORD0; };
VS_OUT VS_Blur8(VS_IN input)
{
    VS_OUT o = (VS_OUT)0;
    o.vPos = input.vPos;
    for (int i = 0; i < 8; i++)
    {
        o.vTexCoord[i] = input.vTex0 + TexCoordOffsets[i];
    }
    return o;
}
half4 PS_Blur8(VS_OUT input) : COLOR
{
    half4 c = 0;
    for (int i = 0; i < 8; i++)
    {
        c += tex2D(ColorMap, input.vTexCoord[i]) * ConvolutionKernel[i];
    }
    return c;
}
technique Blur8
{
    pass p0
    {
        VertexShader = compile vs_2_0 VS_Blur8();
        PixelShader = compile ps_2_0 PS_Blur8();
        MinFilter[0] = Linear;
        MagFilter[0] = Linear;
        MipFilter[0] = Point;
        AddressU[0] = Clamp;
        AddressV[0] = Clamp;
    }
}
#endif
`;

/** D3DSAMP_* and the D3DTEXF_/D3DTADDRESS_ values the passes above set. */
const SAMPLER_STATES = [[0, 6, 2], [0, 5, 2], [0, 7, 1], [0, 1, 3], [0, 2, 3]];

/** The constants of a shader's table, by name: register set, index, count. @param {Uint32Array} tokens */
function tableOf(tokens){
    const block = new Uint8Array(tokens.buffer, tokens.byteOffset + 12, (((tokens[1] >>> 16)
        & 0x7fff) - 1) * 4);
    const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
    /** @type {Record<string, { set: number, index: number, count: number }>} */
    const out = {};
    for (let c = 0; c < view.getUint32(12, true); c++)
    {
        const record = view.getUint32(16, true) + c * 20;
        let name = '';
        for (let at = view.getUint32(record, true); view.getUint8(at) !== 0; at++)
        {
            name += String.fromCharCode(view.getUint8(at));
        }
        out[name] = { set: view.getUint16(record + 4, true),
            index: view.getUint16(record + 6, true), count: view.getUint16(record + 8, true) };
    }
    return out;
}

test('a pool of post-processing effects: made, valid, and each pass set on the device', async()=>{
    const g = guest({ files: { 'common.fx': COMMON } });
    const poolOut = g.out();
    assert.equal(await g.fn('D3DXCreateEffectPool', poolOut), D3D_OK);
    const pool = g.u32(poolOut);
    const mask = await g.effect(MASK, { pool, include: true });
    const blur = await g.effect(BLUR, { pool, include: true });
    const blurAgain = await g.effect(BLUR, { pool, include: true });
    assert.deepEqual(g.opened, ['common.fx']);
    assert.deepEqual(g.diverged, []);
    for (const [fx, names] of /** @type {[number, string[]][]} */ ([[mask, ['Mask', 'MaskGlow']],
        [blur, ['Blur8']], [blurAgain, ['Blur8']]]))
    {
        const at = g.out(16);
        await g.call(fx, 'GetDesc', at);
        assert.equal(g.u32(at + 8), names.length);
        for (const name of names)
        {
            const t = await g.call(fx, 'GetTechniqueByName', g.put(name));
            assert.ok(t, name);
            assert.equal(await g.call(fx, 'ValidateTechnique', t), D3D_OK, name);
        }
        const next = g.out();
        assert.equal(await g.call(fx, 'FindNextValidTechnique', 0, next), D3D_OK);
        assert.equal(g.u32(next), await g.call(fx, 'GetTechnique', 0));
    }
    const shaders = g.calls.filter(c=>c.name === 'CreateVertexShader'
        || c.name === 'CreatePixelShader');
    assert.equal(shaders.length, 3 + 2 + 2, 'one vertex shader for both mask techniques');

    // The glow technique: Begin records the technique's states, BeginPass sets them.
    g.calls.length = 0;
    assert.equal(await g.call(mask, 'SetTechnique', g.put('MaskGlow')), D3D_OK);
    assert.equal(await g.call(mask, 'SetFloat', await g.handle(mask, 'HighlightThreshold'),
        new Uint32Array(Float32Array.of(0.25).buffer)[0]), D3D_OK);
    const passes = g.out();
    assert.equal(await g.call(mask, 'Begin', passes, 0), D3D_OK);
    assert.equal(g.u32(passes), 1);
    const recorded = g.calls.splice(0);
    assert.equal(recorded[0].name, 'BeginStateBlock');
    assert.equal(recorded.at(-2).name, 'EndStateBlock');
    assert.deepEqual([recorded.at(-1).on, recorded.at(-1).name], ['block', 'Capture']);
    assert.equal(await g.call(mask, 'BeginPass', 0), D3D_OK);
    const set = g.calls.splice(0);
    const glowPass = /** @type {any} */ (shaders.find(c=>c.name === 'CreatePixelShader'
        && tableOf(g.objects.get(c.shader).tokens).GlowMap));
    const vs = /** @type {any} */ (shaders.find(c=>c.name === 'CreateVertexShader'));
    assert.deepEqual(set.filter(c=>c.name === 'SetVertexShader' || c.name === 'SetPixelShader')
        .map(c=>c.args[0]), [vs.shader, glowPass.shader]);
    assert.deepEqual(set.filter(c=>c.name === 'SetSamplerState').map(c=>c.args), SAMPLER_STATES);
    const table = tableOf(g.objects.get(glowPass.shader).tokens);
    const threshold = set.find(c=>c.name === 'SetPixelShaderConstantF'
        && c.args[0] === table.HighlightThreshold.index);
    assert.equal(threshold?.values[0], 0.25, 'the threshold as the program set it');
    const tint = set.find(c=>c.name === 'SetPixelShaderConstantF'
        && c.args[0] === table.Tint.index);
    assert.deepEqual(tint?.values, [1, 1, 1, 1], 'the shared tint, from its default');
    assert.equal(await g.call(mask, 'BeginPass', 0), D3DERR_INVALIDCALL, 'a pass is begun');
    assert.equal(await g.call(mask, 'EndPass'), D3D_OK);
    assert.equal(await g.call(mask, 'EndPass'), D3DERR_INVALIDCALL);
    assert.equal(await g.call(mask, 'End'), D3D_OK);
    assert.deepEqual(g.calls.splice(0).map(c=>[c.on, c.name, c.block]), [['block', 'Apply',
        recorded.at(-2).block]], 'End puts back what Begin kept');

    // The blur: its kernel and offsets set, then CommitChanges sets only what changed.
    const kernel = [0.05, 0.1, 0.15, 0.2, 0.2, 0.15, 0.1, 0.05];
    const offsets = [-4, -3, -2, -1, 1, 2, 3, 4].flatMap(x=>[x / 256, 0]);
    assert.equal(await g.call(blur, 'SetFloatArray', await g.handle(blur, 'ConvolutionKernel'),
        g.putFloats(kernel), 8), D3D_OK);
    assert.equal(await g.call(blur, 'SetValue', await g.handle(blur, 'TexCoordOffsets'),
        g.putFloats(offsets), 64), D3D_OK);
    assert.equal(await g.call(blur, 'Begin', passes, 1), D3D_OK, 'without saving the state');
    assert.equal(g.calls.length, 0, 'nothing recorded');
    assert.equal(await g.call(blur, 'BeginPass', 0), D3D_OK);
    const blurSet = g.calls.splice(0);
    const blurVs = g.objects.get(blurSet.find(c=>c.name === 'SetVertexShader')?.args[0]);
    const blurPs = g.objects.get(blurSet.find(c=>c.name === 'SetPixelShader')?.args[0]);
    const vsTable = tableOf(blurVs.tokens);
    const offsetsSet = blurSet.find(c=>c.name === 'SetVertexShaderConstantF'
        && c.args[0] === vsTable.TexCoordOffsets.index);
    assert.deepEqual(offsetsSet?.values, offsets.flatMap((x, k)=>(k % 2 ? [x, 0, 0] : [x]))
        .map(Math.fround), 'an element a register');

    // The pixel shader, run on the reference machine with the registers the effect set
    // and a texture whose texel is its coordinate: the weighted sum of eight reads.
    const f = new Array(32 * 4).fill(0);
    for (const c of blurSet.filter(one=>one.name === 'SetPixelShaderConstantF'))
    {
        c.values.forEach((/** @type {number} */ x, /** @type {number} */ k)=>{
            f[c.args[0] * 4 + k] = x;
        });
    }
    const coords = Array.from({ length: 8 }, (_, k)=>[0.5 + offsets[k * 2], 0.25, 0, 0]);
    const result = execute(blurPs.tokens, { constants: { f }, inputs: { t: coords },
        sample: (_, __, coord)=>[coord[0], coord[1], 1, 1] });
    const expected = [0, 1, 2, 3].map(lane=>kernel.reduce((sum, w, k)=>sum + w
        * [coords[k][0], coords[k][1], 1, 1][lane], 0));
    result.outputs.oC0.forEach((x, lane)=>assert.ok(Math.abs(x - expected[lane]) < 1e-5,
        `lane ${lane}: ${x} against ${expected[lane]}`));

    assert.equal(await g.call(blur, 'CommitChanges'), D3D_OK);
    assert.deepEqual(g.calls.splice(0).filter(c=>c.name !== 'SetVertexShader'
        && c.name !== 'SetPixelShader'), [], 'nothing changed, nothing set');
    kernel[0] = 0.5;
    await g.call(blur, 'SetFloatArray', await g.handle(blur, 'ConvolutionKernel'),
        g.putFloats(kernel), 8);
    assert.equal(await g.call(blur, 'CommitChanges'), D3D_OK);
    const committed = g.calls.splice(0).filter(c=>c.name.includes('Constant'));
    assert.deepEqual(committed.map(c=>c.name), ['SetPixelShaderConstantF'],
        'only the kernel, which only the pixel shader reads');
    assert.equal(committed[0].values[0], 0.5);
    await g.call(blur, 'EndPass');
    assert.equal(await g.call(blur, 'End'), D3D_OK);
    assert.deepEqual(g.calls, [], 'nothing to put back');
});

test('shared parameters are one value across a pool; the first effect gives it', async()=>{
    const g = guest();
    const poolOut = g.out();
    await g.fn('D3DXCreateEffectPool', poolOut);
    const pool = g.u32(poolOut);
    const one = await g.effect('shared float4 x = {1, 2, 3, 4}; float4 y = {1, 1, 1, 1}; '
        + 'technique t { pass p { } }', { pool });
    const two = await g.effect('shared float4 x = {9, 9, 9, 9}; float4 y = {2, 2, 2, 2}; '
        + 'shared float z; technique t { pass p { } }', { pool });
    const alone = await g.effect('shared float4 x = {5, 5, 5, 5}; technique t { pass p { } }');
    const v = g.out(16);
    await g.call(two, 'GetVector', await g.handle(two, 'x'), v);
    assert.deepEqual(g.floats(v, 4), [1, 2, 3, 4], 'the first effect\'s default');
    await g.call(two, 'SetVector', await g.handle(two, 'x'), g.putFloats([7, 6, 5, 4]));
    await g.call(one, 'GetVector', await g.handle(one, 'x'), v);
    assert.deepEqual(g.floats(v, 4), [7, 6, 5, 4], 'written through one, read through the other');
    await g.call(alone, 'GetVector', await g.handle(alone, 'x'), v);
    assert.deepEqual(g.floats(v, 4), [5, 5, 5, 5], 'an effect without the pool has its own');
    await g.call(one, 'GetVector', await g.handle(one, 'y'), v);
    assert.deepEqual(g.floats(v, 4), [1, 1, 1, 1], 'what is not shared is not');
    assert.equal((await g.desc(two, await g.handle(two, 'x'))).flags, 1, 'D3DX_PARAMETER_SHARED');
    const got = g.out();
    assert.equal(await g.call(one, 'GetPool', got), D3D_OK);
    assert.equal(g.u32(got), pool);
    assert.equal(await g.call(alone, 'GetPool', got), D3D_OK);
    assert.equal(g.u32(got), 0);
    assert.equal(await g.call(alone, 'GetPool', 0), D3DERR_INVALIDCALL);
    // The pool lives while an effect holds it.
    const { object: poolObject } = /** @type {any} */ (g.published.get(pool));
    assert.equal(poolObject.refCount, 4, 'the program\'s, two effects\' and GetPool\'s');
    assert.equal(await g.call(one, 'Release'), 0);
    assert.equal(poolObject.refCount, 3);
    await g.call(two, 'GetVector', await g.handle(two, 'x'), v);
    assert.deepEqual(g.floats(v, 4), [7, 6, 5, 4], 'the value outlives the effect that gave it');
    assert.equal(await g.fn('D3DXCreateEffectPool', 0), D3DERR_INVALIDCALL);
});

/** States of every kind a pass may assign, with values of every kind. */
const STATES = `
bool blend = true;
float4 fogColor = {1, 0.5, 0, 1};
float4x4 world = {1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 4, 5, 6, 1};
float4 constants[2] = {{1, 2, 3, 4}, {5, 6, 7, 8}};
texture tex;
sampler2D smp = sampler_state { Texture = <tex>; MinFilter = Anisotropic; AddressW = Mirror; };
technique t
{
    pass p
    {
        ZEnable = true;
        CullMode = None;
        AlphaBlendEnable = <blend>;
        SrcBlend = SrcAlpha;
        DestBlend = InvSrcAlpha;
        ZFunc = LessEqual;
        FogColor = <fogColor>;
        FogDensity = 0.5;
        ColorWriteEnable = Red | Green | Blue;
        ColorOp[1] = Modulate2x;
        ColorArg1[1] = Texture | Complement;
        Texture[2] = <tex>;
        Sampler[3] = (smp);
        WorldTransform[1] = <world>;
        LightEnable[0] = false;
        LightDiffuse[0] = {1, 0, 0, 1};
        LightRange[0] = 10;
        MaterialPower = 4;
        FVF = 0x142;
        VertexShaderConstantF[4] = <constants>;
        PixelShaderConstantB[1] = true;
        VertexShader = NULL;
    }
}
`;

test('each kind of state goes to its setter, with its value as the device takes it', async()=>{
    const g = guest();
    const fx = await g.effect(STATES);
    assert.deepEqual(g.diverged, []);
    const texture = g.object({ kind: 'texture', pool: 1 });
    await g.call(fx, 'SetTexture', g.put('tex'), texture);
    // The reference SetTexture takes is not a state the pass sets.
    g.calls.length = 0;
    assert.equal(await g.call(fx, 'Begin', 0, 1), D3D_OK);
    assert.equal(await g.call(fx, 'BeginPass', 0), D3D_OK);
    const f = (/** @type {number} */ x)=>new Uint32Array(Float32Array.of(x).buffer)[0];
    assert.deepEqual(g.calls.map(c=>[c.name, ...(c.values ? [c.args[0], c.values] : c.args)]), [
        ['SetRenderState', 7, 1],
        ['SetRenderState', 22, 1],
        ['SetRenderState', 27, 1],
        ['SetRenderState', 19, 5],
        ['SetRenderState', 20, 6],
        ['SetRenderState', 23, 4],
        ['SetRenderState', 34, 0xffff8000],
        ['SetRenderState', 38, f(0.5)],
        ['SetRenderState', 168, 7],
        ['SetTextureStageState', 1, 1, 5],
        ['SetTextureStageState', 1, 2, 0x12],
        ['SetTexture', 2, texture],
        ['SetTexture', 3, texture],
        ['SetSamplerState', 3, 6, 3],
        ['SetSamplerState', 3, 3, 2],
        ['SetTransform', 257, [1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 3, 0, 4, 5, 6, 1]],
        ['LightEnable', 0, 0],
        ['SetFVF', 0x142],
        ['SetVertexShaderConstantF', 4, [1, 2, 3, 4, 5, 6, 7, 8]],
        ['SetPixelShaderConstantB', 1, [1]],
        ['SetVertexShader', 0],
        // D3DLIGHT9: the type, then diffuse, specular, ambient, position, direction, range...
        ['SetLight', 0, [0, 1, 0, 0, 1, ...new Array(14).fill(0), 10, 0, 0, 0, 0, 0, 0]],
        // D3DMATERIAL9: four colours, then the power.
        ['SetMaterial', g.calls.find(c=>c.name === 'SetMaterial')?.args[0],
            [...new Array(16).fill(0), 4]],
    ]);
});

test('Begin and the passes refuse what D3DX refuses', async()=>{
    const g = guest();
    const fx = await g.effect('technique a { pass p0 { } pass p1 { } } technique b { pass q { } }');
    assert.equal(await g.call(fx, 'BeginPass', 0), D3DERR_INVALIDCALL, 'not begun');
    assert.equal(await g.call(fx, 'End'), D3D_OK, 'an End without Begin is no error');
    assert.equal(await g.call(fx, 'EndPass'), D3DERR_INVALIDCALL);
    assert.equal(await g.call(fx, 'CommitChanges'), D3D_OK, 'nothing to commit');
    const passes = g.out();
    assert.equal(await g.call(fx, 'Begin', passes, 1), D3D_OK);
    assert.equal(g.u32(passes), 2);
    assert.equal(await g.call(fx, 'BeginPass', 2), D3DERR_INVALIDCALL);
    assert.equal(await g.call(fx, 'BeginPass', 1), D3D_OK);
    await g.call(fx, 'EndPass');
    await g.call(fx, 'End');
    assert.equal(await g.call(fx, 'SetTechnique', g.put('none')), D3DERR_INVALIDCALL);
    const b = await g.call(fx, 'GetTechniqueByName', g.put('b'));
    assert.equal(await g.call(fx, 'SetTechnique', b), D3D_OK);
    assert.equal(await g.call(fx, 'GetCurrentTechnique'), b);
    assert.equal(await g.call(fx, 'GetTechniqueByName', 0), 0);
    const td = g.out(12);
    assert.equal(await g.call(fx, 'GetTechniqueDesc', 0, td), D3D_OK, 'NULL is the first');
    assert.deepEqual([g.text(g.u32(td)), g.u32(td + 4), g.u32(td + 8)], ['a', 2, 0]);
    const pass = await g.call(fx, 'GetPass', g.put('a'), 1);
    const pd = g.out(16);
    assert.equal(await g.call(fx, 'GetPassDesc', pass, pd), D3D_OK);
    assert.equal(g.text(g.u32(pd)), 'p1');
    assert.equal(await g.call(fx, 'GetPassByName', b, g.put('q')), await g.call(fx, 'GetPass',
        b, 0));
    assert.equal(await g.call(fx, 'GetPassDesc', 0, pd), D3DERR_INVALIDCALL);
});

test('a technique whose shader does not compile is not valid, and is passed over', async()=>{
    const g = guest();
    const errorsOut = g.out();
    const source = `
        float4 Bad(float2 uv : TEXCOORD0) : COLOR { return noise(uv); }
        float4 Good() : COLOR { return 1; }
        technique first { pass p { PixelShader = compile ps_2_0 Bad(); } }
        technique second { pass p { PixelShader = compile ps_2_0 Good(); } }
        technique third { pass p { PixelShader = NULL; } }`;
    const effectOut = g.out();
    assert.equal(await g.fn('D3DXCreateEffect', g.device, g.put(source), source.length, 0, 0, 0, 0,
        effectOut, errorsOut), D3D_OK, 'made, with the technique marked');
    const fx = g.u32(effectOut);
    assert.match(g.bufferText(g.u32(errorsOut)), /warning/);
    assert.match(g.diverged.join('\n'), /technique 'first' is not valid/);
    const [first, second, third] = await Promise.all([0, 1, 2].map(i=>g.call(fx, 'GetTechnique',
        i)));
    assert.equal(await g.call(fx, 'ValidateTechnique', first), E_FAIL);
    assert.equal(await g.call(fx, 'ValidateTechnique', second), D3D_OK);
    assert.equal(await g.call(fx, 'ValidateTechnique', 0), D3DERR_INVALIDCALL);
    const next = g.out();
    assert.equal(await g.call(fx, 'FindNextValidTechnique', 0, next), D3D_OK);
    assert.equal(g.u32(next), second);
    assert.equal(await g.call(fx, 'FindNextValidTechnique', second, next), D3D_OK);
    assert.equal(g.u32(next), third);
    assert.equal(await g.call(fx, 'FindNextValidTechnique', third, next), S_FALSE);
    assert.equal(g.u32(next), 0);
});

test('a compile with arguments binds them to the uniform parameters of the entry', async()=>{
    const g = guest();
    const fx = await g.effect(`
        float4 tint = {1, 1, 1, 1};
        float4 PS(uniform float scale, uniform bool flip) : COLOR
        {
            return (flip ? -tint : tint) * scale;
        }
        technique t { pass p { PixelShader = compile ps_2_0 PS(0.25, true); } }`);
    await g.call(fx, 'Begin', 0, 1);
    await g.call(fx, 'BeginPass', 0);
    const ps = g.objects.get(/** @type {any} */ (g.calls.find(c=>c.name === 'SetPixelShader'))
        .args[0]);
    assert.deepEqual(Object.keys(tableOf(ps.tokens)), ['tint'], 'the arguments are no constants');
    const f = new Array(32 * 4).fill(0);
    for (const c of g.calls.filter(one=>one.name === 'SetPixelShaderConstantF'))
    {
        c.values.forEach((/** @type {number} */ x, /** @type {number} */ k)=>{
            f[c.args[0] * 4 + k] = x;
        });
    }
    assert.deepEqual(execute(ps.tokens, { constants: { f } }).outputs.oC0, [-0.25, -0.25, -0.25,
        -0.25]);
});

test('a state manager takes the states instead of the device, and is counted', async()=>{
    const g = guest();
    const fx = await g.effect('float4 c = {1, 2, 3, 4}; float4 PS() : COLOR { return c; } '
        + 'technique t { pass p { CullMode = CW; PixelShader = compile ps_2_0 PS(); } }');
    const got = g.out();
    assert.equal(await g.call(fx, 'GetStateManager', got), D3D_OK);
    assert.equal(g.u32(got), 0);
    assert.equal(await g.call(fx, 'GetStateManager', 0), D3DERR_INVALIDCALL);
    assert.equal(await g.call(fx, 'SetStateManager', g.manager), D3D_OK);
    assert.equal(g.objects.get(g.manager).refs, 2);
    g.calls.length = 0;
    await g.call(fx, 'Begin', 0, 0);
    assert.ok(g.calls.every(c=>c.on !== 'manager'), 'a recording is the device\'s');
    g.calls.length = 0;
    await g.call(fx, 'BeginPass', 0);
    assert.deepEqual(g.calls.map(c=>[c.on, c.name]), [['manager', 'SetRenderState'],
        ['manager', 'SetPixelShader'], ['manager', 'SetPixelShaderConstantF']]);
    await g.call(fx, 'EndPass');
    await g.call(fx, 'End');
    assert.equal(await g.call(fx, 'GetStateManager', got), D3D_OK);
    assert.equal(g.u32(got), g.manager);
    assert.equal(g.objects.get(g.manager).refs, 3, 'the getter adds the caller\'s reference');
    assert.equal(await g.call(fx, 'SetStateManager', 0), D3D_OK);
    assert.equal(g.objects.get(g.manager).refs, 2, 'and letting it go releases the effect\'s');
});

test('a parameter block records values and applies them again', async()=>{
    const g = guest();
    const fx = await g.effect('float a = 1; float4 b; technique t { pass p { } }');
    const a = await g.handle(fx, 'a');
    const b = await g.handle(fx, 'b');
    assert.equal(await g.call(fx, 'EndParameterBlock'), 0, 'none begun');
    assert.equal(await g.call(fx, 'BeginParameterBlock'), D3D_OK);
    assert.equal(await g.call(fx, 'BeginParameterBlock'), D3DERR_INVALIDCALL);
    let made = 0;
    const allocate = g.heap.allocate;
    // Each value recorded in a block of the heap of its size, where D3DX keeps it.
    g.heap.allocate = (/** @type {number} */ bytes)=>{
        const at = allocate(bytes);
        made = bytes === 16 ? at : made;
        return at;
    };
    await g.call(fx, 'SetFloat', a, new Uint32Array(Float32Array.of(5).buffer)[0]);
    await g.call(fx, 'SetVector', b, g.putFloats([1, 2, 3, 4]));
    g.heap.allocate = allocate;
    assert.notEqual(made, 0, 'the vector recorded in the heap');
    assert.deepEqual(g.floats(made, 4), [1, 2, 3, 4]);
    const block = await g.call(fx, 'EndParameterBlock');
    assert.ok(block);
    await g.call(fx, 'SetFloat', a, 0);
    await g.call(fx, 'SetVector', b, g.putFloats([0, 0, 0, 0]));
    assert.equal(await g.call(fx, 'ApplyParameterBlock', block), D3D_OK);
    const v = g.out(16);
    await g.call(fx, 'GetFloat', a, v);
    assert.equal(g.floats(v, 1)[0], 5);
    await g.call(fx, 'GetVector', b, v);
    assert.deepEqual(g.floats(v, 4), [1, 2, 3, 4]);
    assert.equal(await g.call(fx, 'DeleteParameterBlock', block), D3D_OK);
    assert.ok(g.freed.includes(made), 'the recorded values go with their block');
    assert.equal(await g.call(fx, 'DeleteParameterBlock', block), D3DERR_INVALIDCALL);
    assert.equal(await g.call(fx, 'ApplyParameterBlock', block), D3DERR_INVALIDCALL);
    await g.call(fx, 'BeginParameterBlock');
    assert.equal(await g.call(fx, 'ApplyParameterBlock', await g.call(fx, 'EndParameterBlock')),
        D3DERR_INVALIDCALL, 'an empty block');
});

test('a string set again leaves the one a parameter block recorded', async()=>{
    // The block kept the address alone: SetString let that memory go, and applying it gave
    // the parameter whatever the heap had put there since.
    const g = guest();
    const free = g.heap.free;
    g.heap.free = (/** @type {number} */ at)=>{
        assert.ok(at !== 0 && !g.freed.includes(at), `${at} freed once`);
        g.memory.fill(0xdd, at, at + 4);
        return free(at);
    };
    const fx = await g.effect('string s = "first"; struct N { float w; string t; }; N n; '
        + 'technique t0 { pass p { } }');
    const out = g.out(8);
    const text = async(/** @type {string} */ name)=>{
        assert.equal(await g.call(fx, 'GetString', await g.handle(fx, name), out), D3D_OK);
        return g.text(g.u32(out));
    };
    const s = await g.handle(fx, 's');
    const n = await g.handle(fx, 'n');
    await g.call(fx, 'SetString', await g.handle(fx, 'n.t'), g.put('within'));
    await g.call(fx, 'BeginParameterBlock');
    await g.call(fx, 'SetString', s, g.put('recorded'));
    await g.call(fx, 'GetValue', n, out, 8);
    await g.call(fx, 'SetValue', n, out, 8);
    const block = await g.call(fx, 'EndParameterBlock');
    for (let i = 0; i < 2; i++)
    {
        await g.call(fx, 'SetString', s, g.put(`second ${i}`));
        await g.call(fx, 'SetString', await g.handle(fx, 'n.t'), g.put(`other ${i}`));
        assert.deepEqual([await text('s'), await text('n.t')], [`second ${i}`, `other ${i}`]);
        assert.equal(await g.call(fx, 'ApplyParameterBlock', block), D3D_OK);
        assert.deepEqual([await text('s'), await text('n.t')], ['recorded', 'within']);
    }
    assert.equal(await g.call(fx, 'DeleteParameterBlock', block), D3D_OK);
    assert.deepEqual([await text('s'), await text('n.t')], ['recorded', 'within'],
        'the parameter\'s own, whatever becomes of the block');
});

test('SetRawValue writes bytes into a numeric parameter at an offset', async()=>{
    const g = guest();
    const fx = await g.effect('float4 v = {1, 2, 3, 4}; texture t; technique t0 { pass p { } }');
    const v = await g.handle(fx, 'v');
    assert.equal(await g.call(fx, 'SetRawValue', v, g.putFloats([8, 9]), 8, 8), D3D_OK);
    const got = g.out(16);
    await g.call(fx, 'GetVector', v, got);
    assert.deepEqual(g.floats(got, 4), [1, 2, 8, 9]);
    assert.equal(await g.call(fx, 'SetRawValue', v, g.putFloats([8, 9]), 12, 8),
        D3DERR_INVALIDCALL, 'past its end');
    assert.equal(await g.call(fx, 'SetRawValue', await g.handle(fx, 't'), g.putFloats([1]), 0, 4),
        D3DERR_INVALIDCALL, 'an object');
});

test('CloneEffect makes the effect again on a device, with the values it holds', async()=>{
    const g = guest();
    const fx = await g.effect('float4 c = {1, 2, 3, 4}; string s = "a"; '
        + 'float4 PS() : COLOR { return c; } '
        + 'technique t0 { pass p { } } '
        + 'technique t1 { pass p { PixelShader = compile ps_2_0 PS(); } }');
    await g.call(fx, 'SetVector', await g.handle(fx, 'c'), g.putFloats([5, 6, 7, 8]));
    await g.call(fx, 'SetString', await g.handle(fx, 's'), g.put('b'));
    await g.call(fx, 'SetTechnique', g.put('t1'));
    const out = g.out();
    const other = g.object({ kind: 'device' });
    assert.equal(await g.call(fx, 'CloneEffect', other, out), D3D_OK);
    const copy = g.u32(out);
    assert.notEqual(copy, fx);
    const v = g.out(16);
    await g.call(copy, 'GetVector', await g.handle(copy, 'c'), v);
    assert.deepEqual(g.floats(v, 4), [5, 6, 7, 8]);
    await g.call(copy, 'GetString', await g.handle(copy, 's'), v);
    assert.equal(g.text(g.u32(v)), 'b');
    assert.equal(await g.call(copy, 'GetCurrentTechnique'), await g.call(copy, 'GetTechnique', 1));
    const made = g.calls.filter(c=>c.name === 'CreatePixelShader');
    assert.deepEqual(made.map(c=>c.on), ['device', 'device']);
    await g.call(copy, 'GetDevice', v);
    assert.equal(g.u32(v), other, 'on the other device');
    assert.equal(g.objects.get(other).refs, 3, 'the clone\'s own and the caller\'s');
    assert.equal(await g.call(fx, 'CloneEffect', 0, out), D3DERR_INVALIDCALL);
    const fixed = await g.effect('technique t { pass p { } }', { flags: 1 << 11 });
    assert.equal(await g.call(fixed, 'CloneEffect', other, out), D3DERR_INVALIDCALL,
        'D3DXFX_NOT_CLONEABLE');
});

test('OnLostDevice lets go of default-pool textures and the state blocks it made', async()=>{
    const g = guest();
    const fx = await g.effect('texture a; texture b; technique t { pass p { CullMode = CW; } }');
    const rt = g.object({ kind: 'texture', pool: 0 });
    const managed = g.object({ kind: 'texture', pool: 1 });
    await g.call(fx, 'SetTexture', g.put('a'), rt);
    await g.call(fx, 'SetTexture', g.put('b'), managed);
    await g.call(fx, 'Begin', 0, 0);
    await g.call(fx, 'End');
    const block = g.calls.find(c=>c.name === 'EndStateBlock')?.block;
    g.calls.length = 0;
    assert.equal(await g.call(fx, 'OnLostDevice'), D3D_OK);
    const got = g.out();
    await g.call(fx, 'GetTexture', g.put('a'), got);
    assert.equal(g.u32(got), 0, 'the render target is gone');
    await g.call(fx, 'GetTexture', g.put('b'), got);
    assert.equal(g.u32(got), managed, 'the managed texture stays');
    assert.equal(g.objects.get(block).refs, 0, 'the state block is released');
    assert.equal(await g.call(fx, 'OnResetDevice'), D3D_OK);
    g.calls.length = 0;
    await g.call(fx, 'Begin', 0, 0);
    assert.equal(g.calls[0].name, 'BeginStateBlock', 'and recorded again');
});

test('IsParameterUsed: named by a state, read by a shader, or under a sampler one reads', async()=>{
    const g = guest();
    const fx = await g.effect(`
        float unused; bool blend; float4 c; texture tex;
        sampler2D s = sampler_state { Texture = <tex>; };
        float4 PS(float2 uv : TEXCOORD0) : COLOR { return tex2D(s, uv) * c; }
        technique t0 { pass p { AlphaBlendEnable = <blend>; } }
        technique t1 { pass p { PixelShader = compile ps_2_0 PS(); } }`);
    const used = async(/** @type {string} */ p, /** @type {string} */ t)=>g.call(fx,
        'IsParameterUsed', g.put(p), g.put(t));
    assert.deepEqual(await Promise.all([['blend', 't0'], ['blend', 't1'], ['c', 't1'],
        ['tex', 't1'], ['s', 't1'], ['unused', 't0'], ['c', 't0']].map(([p, t])=>used(p, t))),
    [1, 0, 1, 1, 1, 0, 0]);
});

test('GetPassDesc hands back the bytecode of the pass\'s shaders', async()=>{
    const g = guest();
    const fx = await g.effect('float4 VS(float4 p : POSITION) : POSITION { return p; } '
        + 'technique t { pass p { VertexShader = compile vs_2_0 VS(); } }');
    const pd = g.out(16);
    assert.equal(await g.call(fx, 'GetPassDesc', await g.call(fx, 'GetPass', g.put('t'), 0), pd),
        D3D_OK);
    const vs = g.objects.get(/** @type {any} */ (g.calls.find(c=>c.name === 'CreateVertexShader'))
        .shader);
    assert.deepEqual(g.ints(g.u32(pd + 8), vs.tokens.length).map(x=>x >>> 0), [...vs.tokens]);
    assert.equal(g.u32(pd + 12), 0, 'no pixel shader');
});

// ---- the effect compiler --------------------------------------------------------------

test('the effect compiler lists functions, techniques and annotations', async()=>{
    const g = guest();
    const source = 'float4 main() : COLOR { return 0; }\n'
        + 'float4 func2() : COLOR { return 0; }\n'
        + 'float4 func() : COLOR { return 0; }\n'
        + 'technique t0 < int a = 1; > { pass p0 < float b = 2; float c = 3; > {} }';
    const out = g.out();
    assert.equal(await g.fn('D3DXCreateEffectCompiler', 0, 0, 0, 0, 0, out, 0), D3DERR_INVALIDCALL);
    assert.equal(await g.fn('D3DXCreateEffectCompiler', g.put(source), source.length, 0, 0, 0, 0,
        0), D3DERR_INVALIDCALL, 'nowhere to put it');
    assert.equal(await g.fn('D3DXCreateEffectCompiler', g.put(source), 0, 0, 0, 0, out, 0), D3D_OK,
        'an empty source is an empty effect');
    assert.equal(await g.fn('D3DXCreateEffectCompiler', g.put(source), source.length, 0, 0, 0, out,
        0), D3D_OK);
    const compiler = g.u32(out);
    const d = g.out(16);
    assert.equal(await g.call(compiler, 'GetDesc', d), D3D_OK);
    assert.deepEqual([g.u32(d), g.u32(d + 4), g.u32(d + 8), g.u32(d + 12)], [0, 0, 1, 3],
        'no creator, no parameters, a technique, three functions');
    const fd = g.out(8);
    for (const [index, name] of ['main', 'func2', 'func'].entries())
    {
        const h = await g.call(compiler, 'GetFunction', index);
        assert.equal(await g.call(compiler, 'GetFunctionDesc', h, fd), D3D_OK);
        assert.deepEqual([g.text(g.u32(fd)), g.u32(fd + 4)], [name, 0]);
    }
    assert.equal(await g.call(compiler, 'GetFunction', 3), 0);
    const t = await g.call(compiler, 'GetTechnique', 0);
    const td = g.out(12);
    await g.call(compiler, 'GetTechniqueDesc', t, td);
    assert.deepEqual([g.text(g.u32(td)), g.u32(td + 4), g.u32(td + 8)], ['t0', 1, 1]);
    const a = await g.call(compiler, 'GetAnnotation', t, 0);
    const ad = await g.desc(compiler, a);
    assert.deepEqual([ad.name, ad.type, ad.flags], ['a', PT.INT, 4]);
    assert.equal(await g.call(compiler, 'SetLiteral', a, 1), D3DERR_INVALIDCALL);
    const pass = await g.call(compiler, 'GetPass', t, 0);
    const pd = g.out(16);
    await g.call(compiler, 'GetPassDesc', pass, pd);
    assert.deepEqual([g.text(g.u32(pd)), g.u32(pd + 4)], ['p0', 2]);
});

test('CompileEffect hands back what D3DXCreateEffect reads again, includes and all', async()=>{
    const g = guest({ files: { 'common.fx': COMMON } });
    const out = g.out();
    const errors = g.out();
    assert.equal(await g.fn('D3DXCreateEffectCompiler', g.put(MASK), MASK.length, 0, g.include, 0,
        out, errors), D3D_OK);
    const compiler = g.u32(out);
    const literal = await g.call(compiler, 'GetParameterByName', 0, g.put('OverGlow'));
    assert.equal(await g.call(compiler, 'SetLiteral', literal, 1), D3D_OK);
    const flag = g.out();
    assert.equal(await g.call(compiler, 'GetLiteral', literal, flag), D3D_OK);
    assert.equal(g.u32(flag), 1);
    const compiled = g.out();
    assert.equal(await g.call(compiler, 'CompileEffect', 0, compiled, errors), D3D_OK);
    const bytes = g.bufferBytes(g.u32(compiled));
    assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), 'BTFX');
    assert.match(g.diverged.join('\n'), /CompileEffect: the compiled effect is this layer's own/);
    // Made again without the include: the container has the file.
    const data = g.heap.allocate(bytes.length);
    g.memory.set(bytes, data);
    const effectOut = g.out();
    assert.equal(await g.fn('D3DXCreateEffect', g.device, data, bytes.length, 0, 0, 6, 0,
        effectOut, 0), D3D_OK);
    const fx = g.u32(effectOut);
    assert.equal(await g.call(fx, 'ValidateTechnique', g.put('MaskGlow')), D3D_OK);
    assert.deepEqual(g.opened, ['common.fx'], 'the include was asked once, by the compiler');
    // A function compiled on its own, with its constant table.
    const shader = g.out();
    const table = g.out();
    assert.equal(await g.call(compiler, 'CompileShader', g.put('PS_Mask'), g.put('ps_2_0'), 0,
        shader, errors, table), D3D_OK);
    assert.equal(g.bufferBytes(g.u32(shader))[3], 0xff, 'a pixel shader\'s version token');
    assert.ok(g.u32(table));
    assert.equal(await g.call(compiler, 'CompileShader', g.put('nothing'), g.put('ps_2_0'), 0,
        shader, errors, table), D3DERR_INVALIDCALL);
});

test('the FromFile functions read through the host, and say so when there is none', async()=>{
    const g = guest();
    const effectOut = g.out();
    assert.equal(await g.fn('D3DXCreateEffectFromFileA', g.device, g.put('a.fx'), 0, 0, 0, 0,
        effectOut, 0), 0x88760b59, 'D3DXERR_INVALIDDATA');
    assert.match(g.diverged.join('\n'), /no file reader/);
});

test('an effect from a file or a resource read late calls the program on its caller\'s thread',
    async()=>{
        const source = '#include "common.fx"\n' + MINIMAL;
        const bytes = Uint8Array.from(source, c=>c.charCodeAt(0));
        const g = guest({ files: { 'common.fx': '' }, held: { 'a.fx': source },
            resource: async()=>bytes });
        const made = g.out();
        const file = g.put('a.fx');
        for (const [name, args] of /** @type {[string, number[]][]} */ ([
            ['D3DXCreateEffectFromFileA', [g.device, file, 0, g.include, 0, 0, made, 0]],
            ['D3DXCreateEffectFromFileExA', [g.device, file, 0, g.include, 0, 0, 0, made, 0]],
            ['D3DXCreateEffectFromResourceA', [g.device, 0, 5, 0, g.include, 0, 0, made, 0]],
            ['D3DXCreateEffectFromResourceExA',
                [g.device, 0, 5, 0, g.include, 0, 0, 0, made, 0]],
            ['D3DXCreateEffectCompilerFromFileA', [file, 0, g.include, 0, made, 0]],
            ['D3DXCreateEffectCompilerFromResourceA', [0, 5, 0, g.include, 0, made, 0]]]))
        {
            g.opened.length = 0;
            assert.equal(await g.fn(name, ...args), D3D_OK, name);
            assert.ok(g.u32(made), name);
            assert.deepEqual(g.opened, ['common.fx'], name);
        }
    });

// ---- the model on its own -------------------------------------------------------------

test('the model of an effect: its states resolved, its shaders compiled once each', async()=>{
    const { model, messages } = await buildEffect(MASK, { include: name=>(name === 'common.fx'
        ? COMMON : null) });
    assert.ok(model, messages);
    assert.equal(messages.includes('error'), false);
    assert.deepEqual(model.parameters.map(p=>p.name), ['Tint', 'SrcTexelSize', 'HighlightThreshold',
        'OverGlow', 'SrcMap', 'GlowMap']);
    assert.deepEqual(model.techniques.map(t=>t.passes[0].states.map(s=>[s.kind, s.op, s.index])),
        [0, 1].map(()=>[['vs', 0, -1], ['ps', 0, -1], ['sampler', 6, 0], ['sampler', 5, 0],
            ['sampler', 7, 0], ['sampler', 1, 0], ['sampler', 2, 0]]));
    assert.equal(model.shaders.length, 3);
    assert.ok(model.shaders.every(s=>s.tokens), 'every shader compiled');
    const unknown = await buildEffect('technique t { pass p { NoSuchState = 1; ZFunc = foo(); } }');
    assert.match(unknown.messages, /'NoSuchState': this state is not applied/);
    assert.match(unknown.messages, /'ZFunc': the value is not a literal/);
    assert.deepEqual(unknown.model?.techniques[0].passes[0].states, []);
    const assembly = await buildEffect('technique t { pass p { VertexShader = asm { vs_1_1\n'
        + 'dcl_position v0\nmov oPos, v0 }; } } technique u { pass p { } }');
    assert.equal(assembly.messages, '');
    assert.deepEqual(assembly.model?.techniques.map(t=>techniqueCompiles(
        /** @type {any} */ (assembly.model), t)), [true, true]);
    assert.deepEqual(assembly.model?.shaders.map(s=>[s.profile, s.pixel]), [['vs_1_1', false]]);
    assert.deepEqual(assembly.model?.shaders[0].tokens,
        assembleShader('vs_1_1\ndcl_position v0\nmov oPos, v0').tokens);
});

test('an asm block is assembled where it stands, in a pass or in a parameter', async()=>{
    // Written as the period's effects write it: the version with dots, numbers run
    // together with commas, a trailing space.
    const text = 'ps.1.1\ndef c0,1,1,1,0.8 \ntex t0 \nmul r0, t0, c0\n';
    const inPass = await buildEffect(`technique t { pass p { PixelShader = asm {\n${text}}; } }`);
    assert.equal(inPass.messages, '');
    assert.deepEqual(inPass.model?.shaders[0].tokens, assembleShader(text).tokens);
    assert.equal(inPass.model?.shaders[0].profile, 'ps_1_1');
    const named = await buildEffect('PixelShader p = asm { ps_1_1\ndef c0, 1, 0, 0, 0.5\n'
        + 'mov r0, c0 };\ntechnique t { pass q { PixelShader = (p); } }');
    assert.equal(named.messages, '');
    assert.deepEqual(named.model?.techniques.map(t=>techniqueCompiles(
        /** @type {any} */ (named.model), t)), [true]);
    // Two blocks of different text are two shaders, the same text one.
    const two = await buildEffect('technique t { pass a { PixelShader = asm { ps_1_1\n'
        + 'mov r0, v0 }; } pass b { PixelShader = asm { ps_1_1\nmov r0, v1 }; }'
        + ' pass c { PixelShader = asm { ps_1_1\nmov r0, v0 }; } }');
    assert.equal(two.model?.shaders.length, 2);
    // One that does not assemble leaves its technique invalid and says why.
    const wrong = await buildEffect('technique t { pass p { PixelShader = asm { ps_2_0\n'
        + 'nosuch r0 }; } } technique u { pass p { } }');
    assert.match(wrong.messages, /asm line 2: warning X5000: unknown instruction "nosuch"/);
    assert.deepEqual(wrong.model?.techniques.map(t=>techniqueCompiles(
        /** @type {any} */ (wrong.model), t)), [false, true]);
});

test('a Direct3D 8 vertex shader declares its streams in a decl block, which is read past',
    async()=>{
        const vs = 'vs.1.1\ndcl_position v0\ndcl_color v2\nm4x4 oPos, v0, c0\nmov oD0, v2\n';
        const ps = 'ps.1.1\ntex t0\nmul_x2_sat r0.rgb, t0, v0\n+mul r0.a, t0, v0\n';
        const decl = 'decl\n{\nstream 0;\nfloat v0[3]; // Position\nD3DCOLOR v2;\n}\n';
        const named = await buildEffect(`Texture Tex0;\nvertexshader vSdr =\n${decl}asm\n{\n`
            + `${vs}};\npixelshader pSdr =\nasm\n{\n${ps}};\nTechnique T0 { Pass P0 {\n`
            + 'Texture[0] = <Tex0>; VertexShader = <vSdr>; PixelShader = <pSdr>; } }');
        assert.equal(named.messages, '');
        assert.deepEqual(named.model?.techniques.map(t=>techniqueCompiles(
            /** @type {any} */ (named.model), t)), [true]);
        assert.deepEqual(named.model?.shaders.map(s=>s.tokens),
            [assembleShader(vs).tokens, assembleShader(ps).tokens]);
        const inPass = await buildEffect(
            `technique t { pass p { VertexShader = ${decl}asm {\n${vs}}; } }`);
        assert.equal(inPass.messages, '');
        assert.deepEqual(inPass.model?.shaders[0].tokens, assembleShader(vs).tokens);
        // A declaration with no shader after it is not one.
        const bare = await buildEffect(`vertexshader v = ${decl};`);
        assert.match(bare.messages, /X3000/);
    });

test('an asm block is assembly, not HLSL: its comments are the assembler\'s', async()=>{
    // `; 1st` is no malformed number and a brace in a comment closes nothing.
    const text = 'vs.1.1 ; Constants: 0..3 {\ndcl_position v0\n// it\'s a } here\n'
        + 'm4x4 oPos, v0, c0 ; 1st bone\n/* a { */ mov oD0, v0\n';
    const effect = await buildEffect(`technique t { pass p { VertexShader = asm {\n${text}}; } }`);
    assert.equal(effect.messages, '');
    assert.deepEqual(effect.model?.shaders[0].tokens, assembleShader(text).tokens);
    const open = await buildEffect('technique t { pass p { VertexShader = asm { vs.1.1 ; } }');
    assert.match(open.messages, /X3000: syntax error: unterminated asm block/);
});

// ---- the setters in the guest ----------------------------------------------------------

test('the setters in the guest answer, write and date what the host\'s do: random calls on'
    + ' every shape, names for handles, a parameter block recording', async()=>{
    // Two effects alike: every call goes to one through the host's setter, and
    // to the other through the setter's JavaScript -- the reference its x86 is
    // held to (`effect-setters.test.js`) -- which hands what it does not take
    // to the same host's setter.
    const g = guest();
    const SOURCE = `float f; int i; bool b; float4 v; float3 v3; int ic; float2x3 m23; float4x4 m;
        column_major float3x4 cm; float4 va[5]; float2 va2[3]; float fa[3]; int4 iv; bool4 bv;
        texture t; texture2D t2; textureCUBE tc; sampler s = sampler_state { Texture = <t>; };
        struct S { float a; float2 b; } st; string str = "x"; float4x4 ma[2];
        technique T { pass P { } }`;
    const fxA = await g.effect(SOURCE);
    const fxB = await g.effect(SOURCE);
    const effectB = /** @type {any} */ (g.published.get(fxB)).object;
    // The interface pointer the guest's code is handed: its state word the effect's block.
    const self = g.heap.allocate(8);
    g.view.setUint32(self + 4, effectB.guestState(), true);
    const names = ['f', 'i', 'b', 'v', 'v3', 'ic', 'm23', 'm', 'cm', 'va', 'va2', 'fa', 'iv', 'bv',
        't', 't2', 'tc', 's', 'st', 'str', 'ma', 'st.b', 'va[2]', 'ma[1]'];
    /** @param {number} fx @param {string} name */
    const handleIn = async(fx, name)=>{
        const element = /^(\w+)\[(\d+)\]$/.exec(name);
        if (element)
        {
            return g.call(fx, 'GetParameterElement', await g.handle(fx, element[1]),
                Number(element[2]));
        }
        const member = /^(\w+)\.(\w+)$/.exec(name);
        return member ? g.call(fx, 'GetParameterByName', await g.handle(fx, member[1]),
            g.put(member[2])) : g.handle(fx, name);
    };
    const handlesA = await Promise.all(names.map(name=>handleIn(fxA, name)));
    const handlesB = await Promise.all(names.map(name=>handleIn(fxB, name)));
    /** The data and version of every parameter, through its record. @param {number[]} hs */
    const state = hs=>hs.map(h=>{
        const data = g.u32(h + HANDLE.DATA);
        // A string's word points at a copy of its own: its text is what is the same.
        const held = g.u32(h + HANDLE.TYPE) === PT.STRING ? [g.text(g.u32(data))]
            : [...g.memory.slice(data, data + g.u32(h + HANDLE.BYTES))];
        return { data: held, version: g.u32(g.u32(h + HANDLE.VERSION)) };
    });
    const HOST = Symbol('host');
    // A name given for a handle goes to Resolve, where the block's RESOLVE says: its JavaScript.
    const resolveAt = g.u32(effectB.guestState() + EFFECT_BLOCK.RESOLVE);
    assert.notEqual(resolveAt, 0, 'the effect\'s block names Resolve');
    const helpers = { ...guestWords(g), host: ()=>HOST,
        callStd: (/** @type {number} */ fn, /** @type {number[]} */ ...args)=>{
            assert.equal(fn, resolveAt, 'a setter calls Resolve alone');
            return /** @type {any} */ (sources).Resolve({ u8: (/** @type {number} */ at)=>
                g.memory[at], ...guestWords(g) }, ...args);
        } };
    const SETTERS = ['SetMatrix', 'SetMatrixTranspose', 'SetVector', 'SetVectorArray', 'SetFloat',
        'SetInt', 'SetBool', 'SetTexture', 'SetValue', 'SetIntArray', 'SetFloatArray',
        'SetBoolArray', 'SetMatrixArray', 'SetMatrixTransposeArray', 'SetMatrixPointerArray',
        'SetMatrixTransposePointerArray'];
    let next = 0x2545f491;
    const rand = ()=>(next = (Math.imul(next, 1103515245) + 12345) >>> 0);
    const input = g.heap.allocate(256);
    // Matrices where the pointer-array setters' pointers say, a null among them now and then.
    const pointers = g.heap.allocate(16);
    let recording = false;
    let handedOver = 0;
    let namedInGuest = 0;
    for (let round = 0; round < 3000; round++)
    {
        for (let at = input; at < input + 256; at += 4)
        {
            g.view.setUint32(at, rand() % 4 === 0 ? 0 : rand(), true);
        }
        if (rand() % 60 === 0)
        {
            // A parameter block begun on both, or ended on both.
            const name = recording ? 'EndParameterBlock' : 'BeginParameterBlock';
            await g.call(fxA, name);
            await g.call(fxB, name);
            recording = !recording;
        }
        const which = rand() % names.length;
        // The high bits: the generator's low ones repeat with a short period,
        // and from them a name was never drawn.
        const byName = (rand() >>> 16) % 10 === 0;
        const hA = byName ? g.put(names[which]) : handlesA[which];
        const hB = byName ? g.put(names[which]) : handlesB[which];
        const setter = SETTERS[rand() % SETTERS.length];
        const pointer = rand() % 10 === 0 ? 0 : input;
        for (let k = 0; k < 4; k++)
        {
            g.view.setUint32(pointers + 4 * k, rand() % 8 === 0 ? 0 : input + 64 * (rand() % 3),
                true);
        }
        const args = setter === 'SetVectorArray' ? [pointer, rand() % 7]
            : setter === 'SetValue' ? [pointer, 4 * (rand() % 40)]
                : /^Set(Int|Float|Bool)Array$/.test(setter) ? [pointer, rand() % 20]
                    : /PointerArray$/.test(setter) ? [rand() % 10 === 0 ? 0 : pointers,
                        rand() % 4]
                        : /^SetMatrix\w*Array$/.test(setter) ? [pointer, rand() % 3]
                            : /^Set(Matrix|Vector)/.test(setter) ? [pointer] : [rand()];
        const before = state(handlesB);
        const beforeA = state(handlesA);
        const answerA = await g.call(fxA, setter, hA, ...args);
        let answerB = /** @type {any} */ (sources)[setter](helpers, self, hB, ...args);
        if (answerB === HOST)
        {
            handedOver++;
            answerB = await g.call(fxB, setter, hB, ...args);
        }
        else if (byName)
        {
            namedInGuest++;
        }
        /** @type {string} */
        const label = `round ${round}: ${setter}(${names[which]}${byName ? ' by name' : ''},`
            + ` ${args.join(', ')})${recording ? ' recording' : ''}`;
        assert.equal(answerB >>> 0, answerA, `${label}: the answer`);
        const afterA = state(handlesA);
        const afterB = state(handlesB);
        afterA.forEach((a, k)=>{
            assert.deepEqual(afterB[k].data, a.data, `${label}: ${names[k]}'s data`);
            assert.equal(afterB[k].version !== before[k].version, a.version
                !== beforeA[k].version, `${label}: whether ${names[k]} was dated`);
        });
    }
    assert.ok(handedOver > 300 && handedOver < 2700, `${handedOver} calls handed to the host`);
    assert.ok(namedInGuest > 40, `${namedInGuest} calls by name answered in the guest`);
});

test('a parameter made after nine thousand others still has a record the guest\'s setters read',
    async()=>{
        // The Battlefield 2 demo made 1 394 effects and ran past the 8 192
        // records the arena held: every parameter after them was set on the host.
        const g = guest();
        const fx = await g.effect('float big[9000]; float last; technique T { pass P { } }');
        const effect = /** @type {any} */ (g.published.get(fx)).object;
        const self = g.heap.allocate(8);
        g.view.setUint32(self + 4, effect.guestState(), true);
        const HOST = Symbol('host');
        const helpers = { ...guestWords(g), host: ()=>HOST, callStd: ()=>0 };
        const last = await g.handle(fx, 'last');
        const value = g.heap.allocate(4);
        g.view.setFloat32(value, 2.5, true);
        assert.equal(/** @type {any} */ (sources).SetFloat(helpers, self, last,
            g.u32(value)), 0, 'set in the guest');
        assert.equal(g.view.getFloat32(g.u32(last + HANDLE.DATA), true), 2.5);
    });

test('effects past what one arena of records holds each have a record the guest reads, in an'
    + ' arena their block names', async()=>{
    const g = guest();
    const source = 'float big[3000]; float last; technique T { pass P { } }';
    const effects = [await g.effect(source), await g.effect(source), await g.effect(source)];
    /** @param {number} fx */
    const blockOf = fx=>/** @type {any} */ (g.published.get(fx)).object.guestState();
    const arenas = effects.map(fx=>g.u32(blockOf(fx) + EFFECT_BLOCK.ARENA));
    assert.notEqual(arenas[2], arenas[0], 'the third in an arena of its own');
    for (const fx of effects)
    {
        const block = blockOf(fx);
        const last = await g.handle(fx, 'last');
        const offset = (last - g.u32(block + EFFECT_BLOCK.ARENA)) >>> 0;
        assert.ok(offset < g.u32(block + EFFECT_BLOCK.ARENA_BYTES) && offset % 32 === 0,
            'its last parameter\'s record within the bounds its block names');
    }
});

test('an arena of records goes back to the heap with the last effect that names it, not before',
    async()=>{
        const g = guest();
        const source = 'float x; technique T { pass P { } }';
        const one = await g.effect(source);
        const two = await g.effect(source);
        /** @param {number} fx */
        const blockOf = fx=>/** @type {any} */ (g.published.get(fx)).object.guestState();
        const arena = g.u32(blockOf(one) + EFFECT_BLOCK.ARENA);
        assert.notEqual(arena, 0);
        assert.equal(g.u32(blockOf(two) + EFFECT_BLOCK.ARENA), arena, 'two small ones share it');
        /** Sets x in the guest's code, as the setter in the effect's slot. @param {number} fx */
        const setInGuest = async fx=>{
            const self = g.heap.allocate(8);
            g.view.setUint32(self + 4, blockOf(fx), true);
            const helpers = { ...guestWords(g), host: ()=>-1, callStd: ()=>0 };
            return /** @type {any} */ (sources).SetFloat(helpers, self, await g.handle(fx, 'x'),
                0x40200000);
        };
        assert.equal(await g.call(one, 'Release'), 0);
        assert.ok(!g.freed.includes(arena), 'kept while the other names it');
        assert.equal(await setInGuest(two), 0, 'and the other sets in the guest still');
        assert.equal(await g.call(two, 'Release'), 0);
        assert.ok(g.freed.includes(arena), 'given back with the last');
        const three = await g.effect(source);
        assert.notEqual(g.u32(blockOf(three) + EFFECT_BLOCK.ARENA), 0, 'a later effect has one');
        assert.equal(await setInGuest(three), 0);
    });

test('SetTechnique and GetTechnique in the guest answer as the host\'s, and Begin and BeginPass'
    + ' follow the technique they set', async()=>{
    const g = guest();
    const fx = await g.effect(`int cull = 1; int ref = 3;
        technique A { pass P { CullMode = <cull>; } }
        technique B { pass P { AlphaRef = <ref>; } pass Q { CullMode = <cull>; } }`);
    const effect = /** @type {any} */ (g.published.get(fx)).object;
    const self = g.heap.allocate(8);
    g.view.setUint32(self + 4, effect.guestState(), true);
    const HOST = Symbol('host');
    const helpers = { ...guestWords(g), host: ()=>HOST };
    const guestCode = /** @type {any} */ (commitSource);
    for (const index of [0, 1, 2, 0xffffffff])
    {
        assert.equal(guestCode.GetTechnique(helpers, self, index),
            await g.call(fx, 'GetTechnique', index), `GetTechnique(${index})`);
    }
    const [a, b] = [await g.call(fx, 'GetTechnique', 0), await g.call(fx, 'GetTechnique', 1)];
    assert.equal(guestCode.SetTechnique(helpers, self, b), 0);
    assert.equal(await g.call(fx, 'GetCurrentTechnique'), b, 'the host sees the guest\'s choice');
    const passes = g.out();
    assert.equal(await g.call(fx, 'Begin', passes, 1), D3D_OK);
    assert.equal(g.u32(passes), 2, 'Begin counts B\'s passes');
    assert.equal(await g.call(fx, 'BeginPass', 1), D3D_OK, 'B has a second pass');
    assert.equal(await g.call(fx, 'EndPass'), D3D_OK);
    // Begun, a technique set in the guest is the one BeginPass walks.
    assert.equal(guestCode.SetTechnique(helpers, self, a), 0);
    assert.equal(await g.call(fx, 'BeginPass', 1), D3DERR_INVALIDCALL, 'A has one pass');
    assert.equal(await g.call(fx, 'End'), D3D_OK);
    for (const wrong of [0, a + 1, 0x1234])
    {
        assert.equal(guestCode.SetTechnique(helpers, self, wrong), HOST, 'the host refuses it');
    }
});

for (const managed of [false, true])
{
    test(`CommitChanges in the guest makes the ${managed ? 'state manager' : 'device'} calls the`
        + ' host\'s does: random sets of matrices, vectors, ints, bools and textures between'
        + ' commits', ()=>commitGate(managed, COMMIT_SOURCE, COMMIT_NAMES, commitSet));
}

for (const managed of [false, true])
{
    test(`CommitChanges in the guest makes the ${managed ? 'state manager' : 'device'} calls the`
        + ' host\'s does for a structure array\'s constants and constant states set from'
        + ' parameters', ()=>commitGate(managed, `struct Light { float4 pos; float4 color; };
            Light Lights[2]; float4 boost; float2 half; int count; bool on;
            float4 VS(float4 p : POSITION) : POSITION { return p + Lights[0].pos
                + Lights[1].color + Lights[1].pos; }
            float4 PS() : COLOR { return float4(1, 1, 1, 1); }
            technique T { pass P { VertexShader = compile vs_2_0 VS();
                PixelShader = compile ps_2_0 PS(); PixelShaderConstantF[3] = <boost>;
                VertexShaderConstantF[40] = <half>; VertexShaderConstantI[1] = <count>;
                PixelShaderConstantB[2] = <on>; } }`, ['Lights', 'boost', 'half', 'count', 'on'],
    (rand, values)=>{
        const pick = rand() % 5;
        return pick === 0 ? ['SetValue', 'Lights', [values, 64]]
            : pick === 1 ? ['SetVector', 'boost', [values + 16]]
                : pick === 2 ? ['SetFloatArray', 'half', [values + 32, 2]]
                    : pick === 3 ? ['SetInt', 'count', [rand() % 9 - 4]]
                        : ['SetBool', 'on', [rand() % 3]];
    }));
}

test('CommitChanges and BeginPass in the guest make the device calls the host\'s do for states'
    + ' expressions work out from a parameter (neg, frc): the host works them out again once an'
    + ' input is written', ()=>commitGate(false,
    String.fromCharCode(...copyingEffect([0x10100001, 0x10400001])), ['f', 'i', 'b'], rand=>{
        // Half the sets are none, so cells stay worked out and commits stay in the guest.
        const pick = rand() % 6;
        return pick === 0 ? ['SetFloat', 'f', [new Uint32Array(Float32Array.of([0, 0.75, -2.5, 3.99,
            1e6, -7][rand() % 6]).buffer)[0]]]
            : pick === 1 ? ['SetInt', 'i', [rand() % 9 - 4]]
                : pick === 2 ? ['SetBool', 'b', [rand() % 3]] : null;
    }, { commits: 60, begins: 5 }));

/**
 * Programs of the operations the guest works out (`EVALUATED` in effect.js),
 * over one input in the float register `r` -- c[r].x -- with temporaries, the
 * literals 2.5, -1 and 0.25 (l0, l1, l2) and the output o0.x.
 *
 * @type {((r: number) => { code: number[], literals?: number[] })[]}
 */
const EVALUATED_PROGRAMS = (()=>{
    const reg = (/** @type {number} */ table, /** @type {number} */ offset)=>[0, table, offset];
    const c = (/** @type {number} */ r)=>reg(2, r * 4);
    const L = (/** @type {number} */ k)=>reg(1, k);
    const t = (/** @type {number} */ k)=>reg(7, k);
    const o = reg(4, 0);
    /** @param {number} op @param {number[][]} ins @param {number[]} out @param {number} [n] */
    const i = (op, ins, out, n = 1)=>[(op << 20 | n) >>> 0, ins.length, ...ins.flat(), ...out];
    const literals = [2.5, -1, 0.25];
    return [
        // (f * 2.5 + f) < 3 ? ... as fxc writes a comparison: lt, then cmp with -1.
        r=>({ code: [3, ...i(517, [c(r), L(0)], t(0)), ...i(516, [t(0), c(r)], t(1)),
            ...i(514, [t(1), L(0)], o)], literals }),
        r=>({ code: [3, ...i(260, [c(r)], t(0)), ...i(515, [t(0), L(2)], t(1)),
            ...i(768, [t(1), c(r), L(1)], o)], literals }),
        r=>({ code: [3, ...i(512, [c(r), L(0)], t(0)), ...i(513, [t(0), L(1)], t(1)),
            ...i(257, [t(1)], o)], literals }),
        r=>({ code: [2, ...i(259, [c(r)], t(0)), ...i(517, [t(0), L(2)], o)], literals }),
        r=>({ code: [3, ...i(263, [c(r)], t(0)), ...i(262, [c(r)], t(1)),
            ...i(518, [t(0), t(1)], o)], literals }),
        // A dot product of two components, and an arc tangent.
        r=>({ code: [3, ...i(516, [c(r), L(2)], t(0)), ...i(268, [t(0)], t(1)),
            ...i(1280, [[0, 7, 0], [0, 7, 0]].map(x=>x), o, 2)], literals }),
        // An int array read as two scalar registers, as the Most Wanted demo's
        // AlphaRef reads BlendState: the first two elements summed and compared.
        r=>({ code: [2, ...i(516, [c(r), c(r + 1)], t(0)), ...i(514, [t(0), L(0)], o)],
            literals, scalars: 2 }),
    ];
})();

test('CommitChanges and BeginPass in the guest work out states\' expressions as the host'
    + ' does -- comparisons, cmp, min, max, rcp, rsq, log, atan, a dot product, literals and'
    + ' temporaries -- with their inputs written between commits', ()=>commitGate(false,
    String.fromCharCode(...copyingEffect([], EVALUATED_PROGRAMS)), ['f', 'i', 'b', 'a'],
    (rand, values)=>{
        const pick = rand() % 5;
        return pick === 0 ? ['SetFloat', 'f', [new Uint32Array(Float32Array.of([0, 0.75, -2.5,
            3.99, 1e6, -7, -0, 0.1][rand() % 8]).buffer)[0]]]
            : pick === 1 ? ['SetInt', 'i', [rand() % 9 - 4]]
                : pick === 2 ? ['SetBool', 'b', [rand() % 3]]
                    : pick === 3 ? ['SetIntArray', 'a', [values, 1 + rand() % 5]] : null;
    }, { commits: 300, begins: 30 }));

test('CommitChanges in the guest makes the device calls the host\'s does for states compiled'
    + ' expressions copy from a float, an int or a bool', ()=>commitGate(false,
    String.fromCharCode(...copyingEffect()), ['f', 'i', 'b'], rand=>{
        const pick = rand() % 3;
        return pick === 0 ? ['SetFloat', 'f', [new Uint32Array(Float32Array.of([0, 0.75, -2.5, 3.99,
            1e6, -7][rand() % 6]).buffer)[0]]]
            : pick === 1 ? ['SetInt', 'i', [rand() % 9 - 4]] : ['SetBool', 'b', [rand() % 3]];
    }));

/**
 * A compiled effect of three scalars, float f, int i and bool b, whose one
 * pass sets six states, each an expression (FXLC) that moves one of them --
 * as fxc compiles a state given a parameter in parentheses -- typed as fxc
 * types the expression: a float into a dword, an int, a bool, a float through
 * an int, an int through a float and an int into a colour. `ops` gives each
 * state's instruction in turn instead of a move: an expression that is no copy.
 *
 * @param {number[]} [ops]
 * @param {((register: number) => { code: number[], literals?: number[],
 *     scalars?: number })[]} [programs]
 *     each state's program instead, in turn: its instructions as FXLC words
 *     (after their count) over the register its parameter is in, literals, and
 *     `scalars` for a parameter read as that many scalar registers
 * @returns {Uint8Array}
 */
function copyingEffect(ops = [0x10000001], programs = []){
    /** @type {number[]} */
    // Offsets count from the body's own first word, before the one the header gives.
    const words = [0];
    const put = (/** @type {number[]} */ ...values)=>{
        const at = words.length * 4;
        words.push(...values.map(v=>v >>> 0));
        return at;
    };
    /** @param {string} text */
    const name = text=>{
        const bytes = [...text, '\0'].map(c=>c.charCodeAt(0));
        while (bytes.length % 4)
        {
            bytes.push(0);
        }
        return put(text.length + 1, ...new Uint32Array(Uint8Array.from(bytes).buffer));
    };
    const none = name('');
    const scalar = (/** @type {number} */ type, /** @type {number} */ named)=>put(type,
        PC.SCALAR, named, none, 0, 1, 1);
    const params = [[PT.FLOAT, 'f'], [PT.INT, 'i'], [PT.BOOL, 'b']].map(([type, n])=>
        [scalar(Number(type), name(String(n))), put(0)]);
    // With programs, an int array too, as the Most Wanted demo's BlendState[5].
    if (programs.length > 0)
    {
        params.push([put(PT.INT, PC.SCALAR, name('a'), none, 5, 1, 1), put(0, 0, 0, 0, 0)]);
    }
    const fType = scalar(PT.FLOAT, none);
    const iType = scalar(PT.INT, none);
    const bType = scalar(PT.BOOL, none);
    // State, its type, the parameter it moves, the register the parameter is in.
    const states = [[14, fType, 'f', 0], [8, iType, 'i', 1], [13, bType, 'b', 2],
        [10, iType, 'f', 3], [27, fType, 'i', 0], [16, iType, 'i', 5],
        // AlphaTestEnable from the array.
        ...programs.length > 0 ? [[4, iType, 'a', 4]] : []];
    const zero = put(0);
    const technique = name('T');
    const pass = name('P');
    const start = words.length * 4;
    put(params.length, 1, 0, 1);
    for (const [type, value] of params)
    {
        put(type, value, 0, 0);
    }
    put(technique, 0, 1, pass, 0, states.length);
    for (const [op, type] of states)
    {
        put(Number(op), 0, Number(type), zero);
    }
    put(0, states.length);
    states.forEach(([, , param, register], s)=>{
        // The constant table: its header, the one constant (named at 64, in the
        // float registers from its own, its type at 48), a float4's type, the name.
        // mov oc0.x, c[register].x -- or the state's own instruction of one input,
        // or its own program.
        const own = programs.length > 0 ? programs[s % programs.length](Number(register)) : null;
        const scalars = own?.scalars ?? 0;
        const table = [28, 0, 0, 1, 28, 0, 0,
            64, 2 | Number(register) << 16, scalars || 1, 48, 0,
            ...scalars ? [PC.SCALAR | PT.FLOAT << 16, 1 | 1 << 16, scalars, 0]
                : [PC.VECTOR | PT.FLOAT << 16, 1 | 4 << 16, 1, 0],
            String(param).charCodeAt(0)];
        const fxlc = own ? own.code
            : [1, ops[s % ops.length], 1, 0, 2, Number(register) * 4, 0, 4, 0];
        const literals = own?.literals ?? [];
        const clit = literals.length === 0 ? [] : [(2 + literals.length * 2) << 16 | 0xfffe,
            0x54494c43, literals.length, ...new Uint32Array(Float64Array.from(literals).buffer)];
        const body = [0x46580201, (table.length + 1) << 16 | 0xfffe, 0x42415443, ...table,
            ...clit, (fxlc.length + 1) << 16 | 0xfffe, 0x434c5846, ...fxlc];
        put(0, 0, 0xffffffff, s, 0, body.length * 4, ...body);
    });
    return new Uint8Array(new Uint32Array([FX_2_0, start, ...words]).buffer);
}

/**
 * A compiled effect of one float `s` (1.5) whose pass sets a ps_2_0 shader
 * carrying a preshader: c3.x = s * 2, which fxc leaves for D3DX to compute.
 *
 * @returns {Uint8Array}
 */
function preshaderEffect(){
    /** @type {number[]} */
    const words = [0];
    const put = (/** @type {number[]} */ ...values)=>{
        const at = words.length * 4;
        words.push(...values.map(v=>v >>> 0));
        return at;
    };
    /** @param {string} text */
    const name = text=>{
        const bytes = [...text, '\0'].map(c=>c.charCodeAt(0));
        while (bytes.length % 4)
        {
            bytes.push(0);
        }
        return put(text.length + 1, ...new Uint32Array(Uint8Array.from(bytes).buffer));
    };
    const bits = (/** @type {number} */ x)=>new Uint32Array(Float32Array.of(x).buffer)[0];
    /** @param {number} tag @param {number[]} body  a comment token, its tag and its body */
    const comment = (tag, body)=>[(body.length + 1) << 16 | 0xfffe, tag, ...body];
    // The preshader's constant table: `s` in its float register 0, a float scalar.
    const inputs = [28, 0, 0, 1, 28, 0, 0, 64, 2, 1, 48, 0,
        PC.SCALAR | PT.FLOAT << 16, 1 | 1 << 16, 1, 0, 's'.charCodeAt(0)];
    // mul OCONST[12].x (c3.x), CONST[0].x, IMMED[0].x: opcode 517, one component.
    const code = [1, 0x20500001, 2, 0, 2, 0, 0, 1, 0, 0, 4, 12];
    const pres = [0x46580201, ...comment(0x54494c43, [1, ...new Uint32Array(
        Float64Array.of(2).buffer)]), ...comment(0x42415443, inputs),
    ...comment(0x434c5846, code)];
    const tokens = [0xffff0200, ...comment(0x42415443, [28, 0, 0, 0, 28, 0, 0]),
        ...comment(0x53455250, pres), 0x0000ffff];

    const none = name('');
    const sName = name('s');
    const technique = name('T');
    const pass = name('P');
    const floatType = put(PT.FLOAT, PC.SCALAR, sName, none, 0, 1, 1);
    const shaderType = put(PT.PIXELSHADER, PC.OBJECT, none, none, 0);
    const sValue = put(bits(1.5));
    const shaderValue = put(1);
    const start = words.length * 4;
    put(1, 1, 0, 2); // parameters, techniques, shaders, objects
    put(floatType, sValue, 0, 0);
    put(technique, 0, 1);
    put(pass, 0, 1);
    put(0x93, 0, shaderType, shaderValue); // PixelShader
    put(0, 1); // strings, resources
    put(0, 0, 0xffffffff, 0, 0, tokens.length * 4, ...tokens);
    return new Uint8Array(new Uint32Array([FX_2_0, start, ...words]).buffer);
}

test('a shader\'s preshader sets the constants it computes, again when a parameter it reads'
    + ' changes', async()=>{
    const g = guest();
    const bytes = preshaderEffect();
    const effectOut = g.out();
    // A compiled effect makes its shaders before it awaits anything.
    assert.equal(await g.held('D3DXCreateEffect', [g.device, g.putInts([...new Uint32Array(
        bytes.buffer)]), bytes.length, 0, 0, 0, 0, effectOut, 0]), D3D_OK);
    const fx = g.u32(effectOut);
    assert.doesNotMatch(g.diverged.join('\n'), /preshader/);
    /** @returns {number[][]} what c3 was set to */
    const c3 = ()=>g.calls.splice(0).filter(c=>c.name === 'SetPixelShaderConstantF'
        && c.args[0] === 3).map(c=>c.values);
    assert.equal(await g.call(fx, 'Begin', g.out(), 0), D3D_OK);
    g.calls.length = 0;
    assert.equal(await g.call(fx, 'BeginPass', 0), D3D_OK);
    assert.deepEqual(c3(), [[3, 0, 0, 0]], 's * 2, the register\'s other components zero');
    assert.equal(await g.call(fx, 'CommitChanges'), D3D_OK);
    assert.deepEqual(c3(), [], 'nothing it reads changed');
    const s = await g.handle(fx, 's');
    assert.equal(await g.call(fx, 'SetFloat', s, new Uint32Array(Float32Array.of(-4).buffer)[0]),
        D3D_OK);
    assert.equal(await g.call(fx, 'CommitChanges'), D3D_OK);
    assert.deepEqual(c3(), [[-8, 0, 0, 0]]);
    assert.equal(await g.call(fx, 'EndPass'), D3D_OK);
    assert.equal(await g.call(fx, 'End'), D3D_OK);
});

/**
 * A compiled effect whose pass sets `VertexShader = vs[i]`: an array of three vertex
 * shaders, and an int that picks one through an expression that moves it.
 *
 * @returns {Uint8Array}
 */
function pickingEffect(){
    /** @type {number[]} */
    const words = [0];
    const put = (/** @type {number[]} */ ...values)=>{
        const at = words.length * 4;
        words.push(...values.map(v=>v >>> 0));
        return at;
    };
    const named = (/** @type {string} */ text)=>[...new Uint32Array(Uint8Array.from(
        text.padEnd((text.length + 4) & ~3, '\0'), c=>c.charCodeAt(0)).buffer)];
    const name = (/** @type {string} */ text)=>put(text.length + 1, ...named(text));
    const none = name('');
    const arrayType = put(PT.VERTEXSHADER, PC.OBJECT, name('vs'), none, 3);
    const arrayValue = put(1, 2, 3);
    const intType = put(PT.INT, PC.SCALAR, name('i'), none, 0, 1, 1);
    const intValue = put(0);
    const technique = name('T');
    const pass = name('P');
    const shaderType = put(PT.VERTEXSHADER, PC.OBJECT, none, none, 0);
    const shaderValue = put(4);
    const start = words.length * 4;
    put(2, 1, 0, 5); // parameters, techniques, shaders, objects
    put(arrayType, arrayValue, 0, 0, intType, intValue, 0, 0);
    put(technique, 0, 1, pass, 0, 1);
    put(0x92, 0, shaderType, shaderValue); // VertexShader
    put(3, 1); // strings, resources
    for (const id of [1, 2, 3])
    {
        // A table of no constants, and a comment of its own to tell each by.
        const tokens = [0xfffe0200, 8 << 16 | 0xfffe, 0x42415443, 28, 0, 0, 0, 28, 0, 0,
            2 << 16 | 0xfffe, 0x54455354, id, 0x0000ffff];
        put(id, tokens.length * 4, ...tokens);
    }
    const table = [28, 0, 0, 1, 28, 0, 0, 64, 2, 1, 48, 0,
        PC.SCALAR | PT.FLOAT << 16, 1 | 1 << 16, 1, 0, 'i'.charCodeAt(0)];
    const code = [1, 0x10000001, 1, 0, 2, 0, 0, 4, 0];
    const body = [4, ...named('vs'), 0x46580201, (table.length + 1) << 16 | 0xfffe, 0x42415443,
        ...table, (code.length + 1) << 16 | 0xfffe, 0x434c5846, ...code];
    put(0, 0, 0xffffffff, 0, 2, body.length * 4, ...body);
    return new Uint8Array(new Uint32Array([FX_2_0, start, ...words]).buffer);
}

test('a shader an expression picks out of an array is set when another is picked, and one out of'
    + ' the array fails once', async()=>{
    const g = guest();
    const bytes = pickingEffect();
    const effectOut = g.out();
    assert.equal(await g.held('D3DXCreateEffect', [g.device, g.putInts([...new Uint32Array(
        bytes.buffer)]), bytes.length, 0, 0, 0, 0, effectOut, 0]), D3D_OK);
    const fx = g.u32(effectOut);
    const made = g.calls.filter(c=>c.name === 'CreateVertexShader').length;
    assert.equal(made, 3);
    const i = await g.handle(fx, 'i');
    /** What SetVertexShader was given since the last look. */
    const given = ()=>g.calls.splice(0).filter(c=>c.name === 'SetVertexShader')
        .map(c=>c.args[0]);
    /** @param {number} value @param {string} method @param {...number} args */
    const pick = async(value, method, ...args)=>{
        assert.equal(await g.call(fx, 'SetInt', i, value), D3D_OK);
        g.calls.length = 0;
        const answer = await g.call(fx, method, ...args);
        return [answer >>> 0, given()];
    };
    assert.equal(await g.call(fx, 'Begin', g.out(), 0), D3D_OK);
    const [, [first]] = /** @type {[number, number[]]} */ (await pick(0, 'BeginPass', 0));
    const [, [second]] = /** @type {[number, number[]]} */ (await pick(1, 'CommitChanges'));
    const [, [third]] = /** @type {[number, number[]]} */ (await pick(2, 'CommitChanges'));
    assert.equal(new Set([first, second, third, 0, undefined]).size, 5, 'each its own shader');
    await g.call(fx, 'SetInt', i, 0);
    assert.deepEqual(await pick(2, 'CommitChanges'), [D3D_OK, []], 'the one set already');
    assert.equal(await g.call(fx, 'EndPass'), D3D_OK);
    // Past the end: refused, then the element picked before it.
    assert.deepEqual(await pick(3, 'BeginPass', 0), [0x80004005, []]);
    assert.equal(await g.call(fx, 'BeginPass', 0), D3D_OK);
    assert.deepEqual(given(), [third]);
    assert.deepEqual(await pick(1, 'CommitChanges'), [D3D_OK, [second]]);
    assert.equal(await g.call(fx, 'EndPass'), D3D_OK);
    assert.deepEqual(await pick(-1, 'BeginPass', 0), [D3D_OK, [first]], '-1 is the first');
    assert.equal(await g.call(fx, 'EndPass'), D3D_OK);
    assert.deepEqual(await pick(-2, 'BeginPass', 0), [0x80004005, []]);
    const technique = await g.call(fx, 'GetCurrentTechnique');
    for (const named of ['i', 'vs'])
    {
        assert.equal(await g.call(fx, 'IsParameterUsed', await g.handle(fx, named), technique), 1,
            named);
    }
    // An element of a parameter used is not said to be, as Windows answers it.
    assert.equal(await g.call(fx, 'IsParameterUsed', await g.call(fx, 'GetParameterElement',
        await g.handle(fx, 'vs'), 0), technique), 0);
    // Released, the effect gives back its device and the shaders it made.
    const held = g.objects.get(g.device).refs;
    const shaders = [first, second, third];
    assert.equal(await g.call(fx, 'Release'), 0);
    assert.equal(g.objects.get(g.device).refs, held - 1);
    assert.deepEqual(shaders.map(at=>g.objects.get(at).refs), [0, 0, 0]);
});

/** The commit gate's effect: shaders' constants of every shape, samplers and states. */
const COMMIT_SOURCE = `float4x4 wvp; float4 tint; float3 dir; float4 colors[3]; bool flag;
        texture tex0; texture tex1; int filt = 2; int cull = 1; int ref = 7; bool blend;
        sampler s0 = sampler_state { Texture = <tex0>; MinFilter = <filt>; AddressU = Clamp; };
        sampler s1 = sampler_state { Texture = <tex1>; };
        float4 VS(float4 p : POSITION) : POSITION { return mul(p, wvp) + tint + float4(dir, 0)
            + colors[1]; }
        float4 PS(float2 uv : TEXCOORD0) : COLOR { float4 c = tex2D(s0, uv) * tex2D(s1, uv);
            if (flag) { c = c * 2; } return c * tint; }
        technique T { pass P { VertexShader = compile vs_2_0 VS();
            PixelShader = compile ps_2_0 PS(); CullMode = <cull>; AlphaRef = <ref>;
            AlphaBlendEnable = <blend>; } }`;
const COMMIT_NAMES = ['wvp', 'tint', 'dir', 'colors', 'flag', 'tex0', 'tex1', 'filt', 'cull',
    'ref', 'blend'];

/**
 * One set between the gate's commits on COMMIT_SOURCE.
 *
 * @param {() => number} rand @param {number} values  64 floats at random
 * @returns {[string, string, number[]]}
 */
const commitSet = (rand, values)=>{
    const pick = rand() % 9;
    return pick === 0 ? ['SetMatrix', 'wvp', [values]]
        : pick === 1 ? ['SetVector', 'tint', [values + 16]]
            : pick === 2 ? ['SetVectorArray', 'colors', [values + 32, 1 + rand() % 3]]
                : pick === 3 ? ['SetInt', ['filt', 'cull', 'ref'][rand() % 3], [rand() % 9]]
                    : pick === 4 ? ['SetBool', ['flag', 'blend'][rand() % 2], [rand() % 2]]
                        : pick === 5 ? ['SetTexture', ['tex0', 'tex1'][rand() % 2],
                            [0x4000 + 16 * (rand() % 5)]]
                            : pick === 6 ? ['SetVector', 'dir', [values + 48]]
                                : pick === 7 ? ['SetFloat', 'tint', [0]]
                                    : ['SetMatrixTranspose', 'wvp', [values + 64]];
};

/**
 * Two effects alike on one device: each commit goes to one through the host's
 * CommitChanges, and to the other through the guest's JavaScript -- the
 * reference its x86 is held to -- whose device calls are made at once; the
 * calls each makes, and their values, must be the same. Managed, the program's
 * state manager is set after the pass is begun, so the table the commits walk
 * is the one for it.
 *
 * @param {boolean} managed @param {string} source @param {string[]} names  its parameters
 * @param {(rand: () => number, values: number) => [string, string, number[]] | null} setOf
 *     a set, or null for none
 * @param {{ commits: number, begins: number }} [least]  how many must have stayed in the guest
 */
async function commitGate(managed, source, names, setOf, least = { commits: 400, begins: 40 }){
    const g = guest();
    const fxA = await g.effect(source);
    const fxB = await g.effect(source);
    const effectB = /** @type {any} */ (g.published.get(fxB)).object;
    const self = g.heap.allocate(8);
    g.view.setUint32(self + 4, effectB.guestState(), true);
    const passes = g.out();
    for (const fx of [fxA, fxB])
    {
        assert.equal(await g.call(fx, 'Begin', passes, 0), D3D_OK);
        assert.equal(await g.call(fx, 'BeginPass', 0), D3D_OK);
        if (managed)
        {
            assert.equal(await g.call(fx, 'SetStateManager', g.manager), D3D_OK);
        }
    }
    assert.notEqual(g.u32(effectB.guestState() + EFFECT_BLOCK.COMMIT), 0,
        'the pass has a table: its commits are the guest\'s');
    const HOST = Symbol('host');
    let control = 0x7f;
    /** The guest's device calls, made at once as the device's routines would take them. */
    const helpers = {
        ...guestWords(g),
        f32: (/** @type {number} */ at)=>g.view.getFloat32(at, true),
        setF32: (/** @type {number} */ at, /** @type {number} */ v)=>g.view.setFloat32(at, v,
            true),
        i32: (/** @type {number} */ at)=>g.view.getInt32(at, true),
        f64: (/** @type {number} */ at)=>g.view.getFloat64(at, true),
        setF64: (/** @type {number} */ at, /** @type {number} */ v)=>g.view.setFloat64(at, v,
            true),
        // The program's x87 control word, which an expression worked out puts back.
        controlWord: ()=>control,
        setControlWord: (/** @type {number} */ word)=>{
            control = word;
        },
        // Walk, where the block names it, as its JavaScript; any other a device's routine.
        callStd: (/** @type {number} */ fn, /** @type {number[]} */ ...args)=>(fn
            === g.u32(effectB.guestState() + EFFECT_BLOCK.WALK)
            ? /** @type {any} */ (commitSource).Walk(helpers, ...args) : callNow(fn, args)),
        host: ()=>HOST,
    };
    /**
     * A method on both effects -- on B through its guest code where it has
     * some, the host's where that hands over -- and what each answered and called.
     *
     * @param {string} name @param {number[]} args
     */
    const both = async(name, ...args)=>{
        const before = g.calls.length;
        const answerA = await g.call(fxA, name, ...args);
        const callsA = g.calls.slice(before).map(shapeOfA);
        const middle = g.calls.length;
        const inGuest = /** @type {any} */ (commitSource)[name];
        let answerB = inGuest ? inGuest(helpers, self, ...args) : HOST;
        const guestAnswered = answerB !== HOST;
        if (!guestAnswered)
        {
            answerB = await g.call(fxB, name, ...args);
        }
        const callsB = g.calls.slice(middle).map(shapeOfB);
        assert.equal(answerB >>> 0, answerA, `${name}: the answer`);
        assert.deepEqual(callsB, callsA, `${name}: the device calls`);
        assert.ok(!managed || callsA.every(c=>!/\.Set/.test(c) || c.startsWith('manager.')),
            'the manager\'s calls');
        return guestAnswered;
    };
    /** @param {number} fn @param {number[]} args */
    const callNow = (fn, args)=>{
        // The harness's device answers in its body, before any await. What the
        // guest pushes is a word, whatever sign the JavaScript gave it.
        void g.callGuestNow(fn, args.map(a=>a >>> 0));
        return 0;
    };
    const handles = async(/** @type {number} */ fx)=>Object.fromEntries(await Promise.all(
        names.map(async name=>[name, await g.handle(fx, name)])));
    const hA = await handles(fxA);
    const hB = await handles(fxB);
    let seed = 0x9e3779b9;
    const rand = ()=>(seed = (Math.imul(seed, 1103515245) + 12345) >>> 0);
    const values = g.heap.allocate(64 * 3);
    /**
     * What a device call was, its pointers aside: the values it carried; a
     * shader, each effect's own, as the how-manieth that effect's calls set.
     *
     * @param {Map<number, number>} shaders @returns {(c: any) => string}
     */
    const shapeIn = shaders=>c=>(/^Set(Vertex|Pixel)Shader$/.test(c.name)
        ? `${c.on}.${c.name}(#${shaders.get(c.args[0])
            ?? shaders.set(c.args[0], shaders.size).size - 1})`
        : `${c.on}.${c.name}(${JSON.stringify(c.values ?? c.args)})`);
    const shapeOfA = shapeIn(new Map([[0, -1]]));
    const shapeOfB = shapeIn(new Map([[0, -1]]));
    let guestCommits = 0;
    let guestBegins = 0;
    let guestTechniques = 0;
    for (let round = 0; round < 600; round++)
    {
        for (let at = values; at < values + 64 * 3; at += 4)
        {
            g.view.setFloat32(at, (rand() % 2000 - 1000) / 37, true);
        }
        const sets = 1 + rand() % 4;
        for (let k = 0; k < sets; k++)
        {
            const set = setOf(rand, values);
            if (!set)
            {
                continue;
            }
            const [method, name, args] = set;
            const a = await g.call(fxA, method, hA[name], ...args);
            const b = await g.call(fxB, method, hB[name], ...args);
            assert.equal(b, a);
        }
        // The high bits: the generator's low ones repeat with a short period.
        const pick = (rand() >>> 16) % 8;
        if (pick === 0)
        {
            // The pass ended and begun again: every state set.
            await both('EndPass');
            guestBegins += await both('BeginPass', 0) ? 1 : 0;
        }
        else if (pick === 1)
        {
            // The technique ended and begun again, or a pass begun twice.
            await both('EndPass');
            guestTechniques += await both('End') ? 1 : 0;
            guestTechniques += await both('Begin', passes, 0) ? 1 : 0;
            await both('BeginPass', 0);
            await both('BeginPass', (rand() >>> 16) % 3);
        }
        else
        {
            guestCommits += await both('CommitChanges') ? 1 : 0;
        }
    }
    // Outside a pass, a commit is nothing to do, answered in the guest as the host answers it.
    await both('EndPass');
    assert.equal(await both('CommitChanges'), true, 'a commit with no pass begun is the guest\'s');
    assert.ok(guestCommits > least.commits, `${guestCommits} commits in the guest`);
    assert.ok(guestBegins > least.begins, `${guestBegins} passes begun in the guest`);
    assert.ok(guestTechniques > 80, `${guestTechniques} Begins and Ends in the guest`);
}

test('effect text uses guest pieces before a compiler or device call', async()=>{
    const address = 0x1fffe;
    const g = guest({ resource: ()=>({ address, size: MINIMAL.length }) });
    g.port.snapshot = ()=>assert.fail('staged an effect');
    g.port.contiguous = ()=>null;
    const out = g.out();
    g.memory.set([...MINIMAL].map(c=>c.charCodeAt(0)), address);
    assert.equal(await g.fn('D3DXCreateEffectCompilerFromResourceA', 0, 5, 0, 0, 0, out, 0), 0);
    assert.ok(g.u32(out));
    assert.equal(await g.fn('D3DXCreateEffectFromResourceW', g.device, 0, 5, 0, 0, 0, 0,
        out, 0), 0);
    assert.ok(g.u32(out));
    assert.equal(await g.fn('D3DXCreateEffect', g.device, address, MINIMAL.length,
        0, 0, 0, 0, out, 0), 0);
    assert.ok(g.u32(out));
});

test('effect and compiler outputs can replace their source after reading it', async()=>{
    const address = 0x1fffe;
    const g = guest({ resource: ()=>({ address, size: MINIMAL.length }) });
    g.port.snapshot = ()=>assert.fail('staged an aliased source');
    for (const name of ['D3DXCreateEffect', 'D3DXCreateEffectFromResourceA',
        'D3DXCreateEffectCompilerFromResourceW'])
    {
        g.memory.set([...MINIMAL].map(c=>c.charCodeAt(0)), address);
        const data = name === 'D3DXCreateEffect' ? [address, MINIMAL.length] : [0, 5];
        const args = name.includes('Compiler') ? [...data, 0, 0, 0, address, 0]
            : [g.device, ...data, 0, 0, 0, 0, address, 0];
        assert.equal(await g.fn(name, ...args), 0);
        assert.ok(g.u32(address));
    }
});
