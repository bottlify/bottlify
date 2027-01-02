/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run of Direct3D 9's command ring played by the crate at once (`play`) beside the device in
 * JavaScript, which makes each of its calls: after every run the two answer every getter alike,
 * and hold the same objects as often.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random as sequence } from '../../../../../cork/src/testing/sequences.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { D3DFMT_INDEX } from '../d3d8/constants.js';
import { D3D9_COMMANDS } from '../d3d9/commands.js';
import { D3DFMT, D3DPOOL, D3DRTYPE, D3DSWAPEFFECT } from '../d3d9/constants.js';
import { D3DDECLTYPE, D3DDECLUSAGE, declarationEnd } from '../d3d9/declaration.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { IDIRECT3DDEVICE9_SLOTS } from '../d3d9/interfaces.js';
import { world } from './memory.fixture.js';

const D = Object.fromEntries(IDIRECT3DDEVICE9_SLOTS.map(([name], k)=>[name, k + 3]));
const SLOT = D3D9_COMMANDS.commandSlot;
const POINTER_BITS = 13;
const TABLE = 2 << POINTER_BITS;
const RUN = 1 << 14;
const STAGE_TYPES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 22, 23, 24, 26, 27, 28, 32];
/** Places in the frame, in bytes. */
const OUT = 8;
const TOLD = 512;
const TEXT = 1024;
const TABLE_AT = 4096;
const RUN_AT = TABLE_AT + 4 * TABLE;
const FRAME = RUN_AT + 4 * RUN;

/** @param {number} seed */
const random = seed=>{
    const next = sequence(seed);
    return { int: (/** @type {number} */ most)=>Math.floor(next() * most),
        chance: (/** @type {number} */ part)=>next() < part,
        u32: ()=>Math.floor(next() * 2 ** 32) >>> 0,
        /** @template T @param {readonly T[]} list @returns {T} */
        pick: list=>list[Math.floor(next() * list.length)] };
};
/** @typedef {ReturnType<typeof random>} Rng */
const AS_FLOAT = new Float32Array(1);
const AS_WORD = new Uint32Array(AS_FLOAT.buffer);
/** @param {number} value */
const bitsOf = value=>{
    AS_FLOAT[0] = value;
    return AS_WORD[0];
};
/** Every number of a structure, in its fields' order, as a float's bits. @param {any} value
 * @returns {number[]} */
const floatsOf = value=>(typeof value === 'number' ? [bitsOf(value)]
    : Object.values(value).flatMap(floatsOf));

/** @param {boolean} wide @param {number} seed */
async function stand(wide, seed){
    const env = await world(wide, { devices: 2, blocks: 24 }, FRAME);
    const { engine, frame } = env;
    const at = frame.byteOffset;
    const view = new DataView(frame.buffer, at, FRAME);
    const words = new Uint32Array(frame.buffer, at, FRAME / 4);
    const [lo, hi] = [(at + OUT) >>> 0, Math.floor((at + OUT) / 2 ** 32)];
    const root = createDirect3D9({ ...deviceRooms() });
    /** @type {{ device?: any }} */
    const made = {};
    assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 32,
        backBufferHeight: 24, backBufferFormat: D3DFMT.X8R8G8B8 }, made, 0), 0);
    const device = made.device;
    assert.equal(engine.create(9, 0, 64, lo, hi, 32, 24), 0);
    const out = (/** @type {number} */ k = 0)=>view.getUint32(OUT + 4 * k, true);
    const id = out();
    /** The objects by the pointer the records name them by. @type {Map<number, { ref: any,
     *  number: number, kind: string }>} */
    const byPointer = new Map();
    let pointer = 0x10000;
    /** @param {any} ref @param {string} kind */
    const named = (ref, kind)=>{
        const number = out();
        pointer += 176;
        byPointer.set(pointer, { ref, number, kind });
        const from = Math.imul(pointer, 0x9e3779b1) >>> 32 - POINTER_BITS;
        for (let probe = 0; ; probe++)
        {
            assert.ok(probe < 8, 'a place for it');
            const place = TABLE_AT / 4 + (from + probe & (1 << POINTER_BITS) - 1);
            if (words[place] === 0)
            {
                words[place] = pointer;
                words[place + (1 << POINTER_BITS)] = number;
                return pointer;
            }
        }
    };
    const rng = random(seed);
    return { ...env, device, id, view, words, lo, hi, out, byPointer, named, rng, root };
}
/** @typedef {Awaited<ReturnType<typeof stand>>} Stand */

/** Some objects of each kind a record binds. @param {Stand} on */
function furnish(on){
    const { device, engine, id, lo, hi, view, frame } = on;
    const text = (frame.byteOffset + TEXT);
    /** @param {number} kind @param {() => any} make @param {string} name */
    const resource = (kind, make, name)=>{
        const ref = make();
        assert.equal(engine.resource(id, kind, D3DPOOL.MANAGED, lo, hi), 0);
        on.named(ref, name);
    };
    /** @type {any} */
    const held = {};
    const made = (/** @type {number} */ hr)=>{
        assert.equal(hr, 0);
        const ref = held.texture ?? held.buffer ?? held.declaration ?? held.shader;
        Object.keys(held).forEach(key=>delete held[key]);
        return ref;
    };
    for (let k = 0; k < 6; k++)
    {
        resource(D3DRTYPE.TEXTURE, ()=>made(device.CreateTexture(4, 4, 1, 0, D3DFMT.A8R8G8B8,
            D3DPOOL.MANAGED, held)), 'texture');
        resource(D3DRTYPE.VERTEXBUFFER, ()=>made(device.CreateVertexBuffer(256, 0, 0,
            D3DPOOL.MANAGED, held)), 'vertices');
    }
    resource(D3DRTYPE.INDEXBUFFER, ()=>made(device.CreateIndexBuffer(64, 0,
        D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, held)), 'indices');
    resource(D3DRTYPE.INDEXBUFFER, ()=>made(device.CreateIndexBuffer(64, 0,
        D3DFMT_INDEX.INDEX32, D3DPOOL.MANAGED, held)), 'indices');
    /** @param {string} method @param {number[]} tokens @param {any} ref @param {string} name */
    const program = (method, tokens, ref, name)=>{
        tokens.forEach((token, k)=>view.setUint32(TEXT + 4 * k, token, true));
        assert.equal(engine.device(id, D[method], tokens.length, lo, hi, text >>> 0,
            Math.floor(text / 2 ** 32), tokens.length * 4), 0, method);
        on.named(ref, name);
    };
    for (const offset of [12, 16])
    {
        const elements = [{ Stream: 0, Offset: 0, Type: D3DDECLTYPE.FLOAT3, Method: 0,
            Usage: D3DDECLUSAGE.POSITION, UsageIndex: 0 },
        { Stream: 1, Offset: offset, Type: D3DDECLTYPE.D3DCOLOR, Method: 0,
            Usage: D3DDECLUSAGE.COLOR, UsageIndex: 0 }];
        program('CreateVertexDeclaration', [...elements, declarationEnd()].flatMap(one=>[
            one.Stream | one.Offset << 16,
            one.Type | one.Method << 8 | one.Usage << 16 | one.UsageIndex << 24]),
        made(device.CreateVertexDeclaration(elements, held)), 'layout');
    }
    for (const [method, head, name] of /** @type {const} */ ([
        ['CreateVertexShader', 0xfffe0200, 'vertex'], ['CreatePixelShader', 0xffff0200, 'pixel']]))
    {
        const tokens = [head, 0x0000ffff];
        program(method, tokens, made(device[method](Uint32Array.from(tokens), held)), name);
    }
}

/** @param {Stand} on @param {1 | 2 | 3 | null} kind  or what was recorded since it began */
function block(on, kind){
    /** @type {any} */
    const held = {};
    const name = kind === null ? 'EndStateBlock' : 'CreateStateBlock';
    const hr = kind === null ? on.device.EndStateBlock(held)
        : on.device.CreateStateBlock(kind, held);
    assert.equal(on.engine.device(on.id, D[name], kind ?? 0, 0, 0, on.lo, on.hi), hr, name);
    hr === 0 && on.named(held.block, 'block');
}

/** What a routine sees to before a draw is the ring's: it has a layout, and it is taken.
 * @returns {{ name: string, words: number[] }[]} */
const drawable = ()=>[{ name: 'SetVertexShader', words: [SLOT('SetVertexShader'), 12, 0] },
    { name: 'SetFVF', words: [SLOT('SetFVF'), 12, 0x42] }];

/** A record of some method of the ring's, as the routines write it. @param {Stand} on */
function recordOf({ rng, byPointer }){
    /** @param {string} kind */
    const one = kind=>(rng.chance(0.15) ? 0
        : rng.pick([...byPointer].filter(([, { kind: of }])=>of === kind).map(([at])=>at)) ?? 0);
    const float = ()=>bitsOf(rng.pick([0, 1, -1, 0.5, 32, -2.25, 1e9, rng.int(1000) / 8]));
    const floats = (/** @type {number} */ count)=>Array.from({ length: count }, float);
    const states = [7, 8, 9, 14, 15, 19, 20, 22, 23, 24, 27, 28, 60, 137, 139, 152, 161, 168, 174];
    /** @param {number} most @param {() => number} value @param {number} width */
    const constants = (most, value, width)=>{
        const count = 1 + rng.int(4);
        return [rng.int(most - count + 1), 0x7000, count,
            ...Array.from({ length: count * width }, value)];
    };
    const index = ()=>(rng.chance(0.7) ? rng.int(4) : rng.int(16));
    /** @type {[string, () => number[]][]} */
    const kinds = [
        ['SetRenderState', ()=>[rng.pick(states), rng.chance(0.5) ? rng.int(4) : rng.u32()]],
        ['SetTransform', ()=>[rng.pick([2, 3, 16, 17, 23, 256, 257, 300]), 0x7000, ...floats(16)]],
        ['SetTextureStageState', ()=>[rng.int(9), rng.pick([1, 2, 3, 4, 5, 6, 7, 11, 24, 26, 28]),
            rng.int(8)]],
        ['SetSamplerState', ()=>[rng.pick([0, 1, 7, 15, 256, 257, 260, 30]), 1 + rng.int(13),
            rng.int(6)]],
        ['SetMaterial', ()=>[0x7000, ...floats(17)]],
        ['SetViewport', ()=>[0x7000, rng.int(8), rng.int(8), 1 + rng.int(16), 1 + rng.int(16),
            bitsOf(0), bitsOf(1)]],
        ['SetLight', ()=>[rng.int(3), 0x7000, 1 + rng.int(3), ...floats(25)]],
        ['LightEnable', ()=>[rng.int(4), rng.int(2)]],
        ['SetClipPlane', ()=>[rng.int(6), 0x7000, ...floats(4)]],
        ['SetScissorRect', ()=>[0x7000, rng.int(8), rng.int(8), 8 + rng.int(8), 8 + rng.int(8)]],
        ['SetTexture', ()=>[rng.pick([0, 1, 2, 7, 15, 256, 257, 260]), one('texture')]],
        ['SetStreamSource', ()=>[index(), one('vertices'), 4 * rng.int(4), 4 * (1 + rng.int(8))]],
        ['SetStreamSourceFreq', ()=>[1 + rng.int(15), rng.pick([1, 2, 0x40000002, 0x80000001])]],
        ['SetIndices', ()=>[one('indices')]],
        ['SetVertexDeclaration', ()=>[one('layout')]],
        ['SetFVF', ()=>[rng.pick([0x42, 0x142, 0x112, 2, 0])]],
        ['SetVertexShader', ()=>[one('vertex')]],
        ['SetPixelShader', ()=>[one('pixel')]],
        ['SetVertexShaderConstantF', ()=>constants(256, float, 4)],
        ['SetVertexShaderConstantI', ()=>constants(16, ()=>rng.int(100), 4)],
        ['SetVertexShaderConstantB', ()=>constants(16, ()=>rng.int(2), 1)],
        ['SetPixelShaderConstantF', ()=>constants(224, float, 4)],
        ['SetPixelShaderConstantI', ()=>constants(16, ()=>rng.int(100), 4)],
        ['SetPixelShaderConstantB', ()=>constants(16, ()=>rng.int(2), 1)],
        ['BeginScene', ()=>[]], ['EndScene', ()=>[]],
        ['DrawPrimitive', ()=>[4, 0, 1]],
        ['DrawIndexedPrimitive', ()=>[4, 0, 0, 3, 0, 1]],
        ['DrawPrimitiveUP', ()=>[4, 1, 0x7000, 16, ...floats(12)]],
        ['StateBlock.Capture', ()=>[one('block')]],
        ['StateBlock.Apply', ()=>[one('block')]],
    ];
    const [name, make] = rng.pick(kinds);
    const args = make();
    return name.startsWith('StateBlock') && args[0] === 0
        ? { name: 'EndScene', words: [SLOT('EndScene'), 8] }
        : { name, words: [SLOT(name), 8 + 4 * args.length, ...args] };
}

/** Everything a getter answers, one line each. @param {Stand} on @param {string[]} log */
function compared(on, log){
    const { device, engine, id, lo, hi, out, view } = on;
    /** @param {string} name @param {number[]} args @param {(held: any) => number[]} answered */
    const both = (name, args, answered)=>{
        /** @type {any} */
        const held = {};
        const hr = device[name](...args, held) >>> 0;
        const said = hr === 0 ? answered(held) : [];
        for (let k = 0; k < said.length + 1; k++)
        {
            view.setUint32(OUT + 4 * k, 0xa5a5a5a5, true);
        }
        assert.equal(engine.device(id, D[name], args[0] ?? 0, args[1] ?? 0, 0, lo, hi), hr,
            `${name}(${args}) after\n${log.join('\n')}`);
        assert.deepEqual(said.map((_, k)=>out(k)), said.map(value=>value >>> 0),
            `${name}(${args}) after\n${log.join('\n')}`);
    };
    const number = (/** @type {any} */ ref)=>{
        const known = [...on.byPointer.values()].find(one=>one.ref === ref);
        return known ? known.number : ref ? out() : 0;
    };
    /** A getter of an object, whose reference is given back. @param {string} name
     * @param {number[]} args @param {string} field */
    const object = (name, args, field)=>{
        both(name, args, held=>{
            const ref = held[field] ?? null;
            const answer = [number(ref), ...field === 'buffer' && name === 'GetStreamSource'
                ? [held.offset ?? 0, held.stride ?? 0] : []];
            ref?.release();
            return ref && answer[0] === out() ? answer.slice(1).length ? [out(), ...answer.slice(1)]
                : [] : answer;
        });
        const given = out();
        given !== 0 && engine.object(id, given, 2);
    };
    for (let state = 7; state < 210; state++)
    {
        both('GetRenderState', [state], held=>[held.value]);
    }
    for (let stage = 0; stage < 8; stage++)
    {
        // The types there are: one of no kind leaves the answer as it was.
        for (const type of STAGE_TYPES)
        {
            both('GetTextureStageState', [stage, type], held=>[held.value]);
        }
    }
    for (const sampler of [0, 1, 7, 15, 256, 257, 260])
    {
        for (let type = 1; type < 14; type++)
        {
            both('GetSamplerState', [sampler, type], held=>[held.value]);
        }
        object('GetTexture', [sampler], 'texture');
    }
    for (const type of [2, 3, 16, 17, 23, 256, 257, 300])
    {
        both('GetTransform', [type], held=>[...held.matrix].map(bitsOf));
    }
    both('GetMaterial', [], held=>floatsOf(held.material));
    both('GetScissorRect', [], held=>Object.values(held.rect));
    for (let light = 0; light < 4; light++)
    {
        both('GetLight', [light], held=>{
            const { Type, ...rest } = held.light;
            return [Type, ...floatsOf(rest)];
        });
        both('GetLightEnable', [light], held=>[held.enabled]);
    }
    for (let plane = 0; plane < 6; plane++)
    {
        both('GetClipPlane', [plane], held=>[...held.plane].map(bitsOf));
    }
    for (let stream = 0; stream < 16; stream++)
    {
        object('GetStreamSource', [stream], 'buffer');
        both('GetStreamSourceFreq', [stream], held=>[held.frequency]);
    }
    object('GetIndices', [], 'buffer');
    object('GetVertexDeclaration', [], 'declaration');
    object('GetVertexShader', [], 'shader');
    object('GetPixelShader', [], 'shader');
    both('GetFVF', [], held=>[held.fvf]);
    for (const [stage, most] of /** @type {const} */ ([['Vertex', 256], ['Pixel', 224]]))
    {
        both(`Get${stage}ShaderConstantF`, [0, most], held=>[...held.values].map(bitsOf));
        both(`Get${stage}ShaderConstantI`, [0, 16], held=>[...held.values]);
        both(`Get${stage}ShaderConstantB`, [0, 16], held=>[...held.values]);
    }
    for (const { ref, number: named, kind } of on.byPointer.values())
    {
        if (kind !== 'block')
        {
            assert.equal(engine.counts(id, named, lo, hi), 0);
            assert.deepEqual([out(), out(1)], [ref.refCount, ref.counter.held],
                `${kind} held after\n${log.join('\n')}`);
        }
    }
    assert.equal(engine.device(id, 1), device.addRef());
    assert.equal(engine.device(id, 2), device.release());
}

/** Plays records on both, answering where the crate stopped. @param {Stand} on
 * @param {{ name: string, words: number[] }[]} records @param {string[]} log */
function played(on, records, log){
    const { engine, id, words, device, byPointer, frame } = on;
    const run = records.flatMap(one=>one.words);
    words.set(run, RUN_AT / 4);
    const first = (frame.byteOffset + RUN_AT) / 4;
    const at = engine.play(id, (frame.byteOffset + TABLE_AT) / 4, first,
        run.length, (frame.byteOffset + TOLD) / 4);
    const bytes = new Uint8Array(Uint32Array.from(run).buffer);
    /** @type {string[]} */
    const refused = [];
    D3D9_COMMANDS.runCommands(device, bytes, D3D9_COMMANDS.commandObjects(bytes,
        pointer=>byPointer.get(pointer >>> 0)?.ref ?? null), (name, hr)=>{
        // A draw is the graphics thread's to make.
        name.startsWith('Draw') || refused.push(`${name} 0x${hr.toString(16)}`);
    });
    records.forEach(one=>log.push(`${one.name} ${one.words.slice(2).map(word=>
        `0x${(word >>> 0).toString(16)}`).join(' ')}`));
    const [draws, misses, slot, by] = words.subarray(TOLD / 4, TOLD / 4 + 4);
    return { stopped: at - first, length: run.length, draws, misses, slot, by, refused };
}

for (const wide of [false, true])
{
    test(`${wide ? 64 : 32} bits: a run played at once leaves what its calls do`, async t=>{
        let records = 0;
        let refusals = 0;
        for (let seed = 1; seed <= 6; seed++)
        {
            const on = await stand(wide, seed);
            furnish(on);
            /** @type {string[]} */
            const log = [`seed ${seed}`];
            compared(on, log);
            for (let turn = 0; turn < 40; turn++)
            {
                if (turn % 5 === 2)
                {
                    block(on, on.rng.pick(/** @type {const} */ ([1, 2, 3])));
                    log.push('a block made');
                }
                const list = Array.from({ length: 1 + on.rng.int(60) }, ()=>recordOf(on))
                    .flatMap(one=>(one.name === 'DrawPrimitiveUP' ? [...drawable(), one] : [one]));
                const answer = played(on, list, log);
                assert.equal(answer.stopped, answer.length, `all of it\n${log.join('\n')}`);
                assert.equal(answer.misses, answer.refused.length,
                    `${answer.refused} against ${answer.misses}\n${log.join('\n')}`);
                assert.equal(answer.draws, list.filter(one=>one.name.startsWith('Draw')).length);
                records += list.length;
                refusals += answer.misses;
                compared(on, log);
                log.splice(1, Math.max(0, log.length - 80));
            }
            on.close();
        }
        assert.ok(records > 5000 && refusals > 50, `${records} records, ${refusals} refused`);
        t.diagnostic(`${records} records, ${refusals} refused`);
    });
}

test('a run is left at the first record that is the host\'s, with what came before it done',
    async t=>{
        const on = await stand(false, 1);
        t.after(on.close);
        furnish(on);
        const { engine, id, words, frame, out } = on;
        const first = (frame.byteOffset + RUN_AT) / 4;
        const state = (/** @type {number} */ value)=>[SLOT('SetRenderState'), 16, 7, value];
        const read = ()=>{
            assert.equal(engine.device(id, D.GetRenderState, 7, 0, 0, on.lo, on.hi), 0);
            return out();
        };
        /** @param {number[]} middle @param {number} [length]  of the run, where it is cut */
        const left = (middle, length)=>{
            const run = [...state(1), ...middle, ...state(2)];
            words.set(run, RUN_AT / 4);
            assert.equal(engine.device(id, D.SetRenderState, 7, 0), 0);
            const at = engine.play(id, (frame.byteOffset + TABLE_AT) / 4,
                first, length ?? run.length, (frame.byteOffset + TOLD) / 4);
            return [at - first, read()];
        };
        assert.deepEqual(left([]), [8, 2], 'all of it');
        for (const [what, middle] of /** @type {[string, number[]][]} */ ([
            ['a pointer not known', [SLOT('SetTexture'), 16, 0, 0x5000]],
            ['a method not taken', [SLOT('StretchRect'), 28, 0, 0, 0, 0, 0]],
            ['no length', [SLOT('SetRenderState'), 0, 7, 3]],
            ['shorter than its arguments', [SLOT('SetTransform'), 16, 2, 0x7000]],
            ['more constants than it has', [SLOT('SetVertexShaderConstantF'), 20, 0, 0x7000, 9]],
        ]))
        {
            assert.deepEqual(left(middle), [4, 1], what);
        }
        assert.deepEqual(left([], 6), [4, 1], 'a record past the end');
        // And it goes on from there once the host has dealt with it.
        assert.equal(engine.play(id, (frame.byteOffset + TABLE_AT) / 4,
            first + 4, 4, (frame.byteOffset + TOLD) / 4), first + 8);
        assert.equal(read(), 2);
    });
