/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run of Direct3D 7's or 8's command ring played by the crate at once (`play`) beside the device
 * in JavaScript, which makes each of its calls: after every run the two answer every getter alike.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { guidBytes } from '../../../system/guid.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { D3D7_COMMANDS } from '../d3d7/commands.js';
import { DEVICE_IDS } from '../d3d7/constants.js';
import { createDirect3D7 } from '../d3d7/device.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { D3DFMT_INDEX } from '../d3d8/constants.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { D3DFMT, D3DPOOL } from '../d3d9/constants.js';
import { DDPF_RGB, DDSCAPS_3DDEVICE, DDSCAPS_OFFSCREENPLAIN, DDSCAPS_TEXTURE, DDSCL_NORMAL,
    DDSD_CAPS, DDSD_HEIGHT, DDSD_PIXELFORMAT, DDSD_WIDTH } from '../ddraw/constants.js';
import { createDirectDraw } from '../ddraw/objects.reference.fixture.js';
import { world } from './memory.fixture.js';
import { TABLE_WORDS, bitsOf, floatsOf, namesIn, picksOf, shortRefused } from './play.fixture.js';

const HIGH = 2 ** 32;
const ALL = 0xffffffff;
const RUN = 1 << 14;
/** Places in the frame, in bytes. */
const ARG = 64;
const OUT = 8;
const TOLD = 512;
const MADE = 1024;
const STORED = 8192;
const TABLE_AT = 3 * 8192;
const RUN_AT = TABLE_AT + 4 * TABLE_WORDS;
const FRAME = RUN_AT + 4 * RUN;
const WIDTH = 32, HEIGHT = 24;
const DECLARATION = [0x20000000, 0x40020000, ALL];
const VERTEX = [0xfffe0101, 1, 0xc00f0000, 0x90e40000, 0xffff];
const PIXEL = [0xffff0101, 1, 0x800f0000, 0xa0e40000, 0xffff];

/** @typedef {[string, number[]]} Made */
/** A layout, and a scene begun: a second one is refused on both sides. @type {Made[]} */
const DRAWABLE = [['SetVertexShader', [0x42]], ['BeginScene', []]];

/** @param {boolean} wide @param {number} seed */
async function stand(wide, seed){
    const env = await world(wide, { devices: 2, blocks: 24 }, FRAME);
    const at = env.frame.byteOffset;
    const view = new DataView(env.frame.buffer, at, FRAME);
    const words = new Uint32Array(env.frame.buffer, at, FRAME / 4);
    /** @param {number} offset @returns {[number, number]} */
    const place = offset=>[(at + offset) >>> 0, Math.floor((at + offset) / HIGH)];
    return { ...env, view, words, place, out: (/** @type {number} */ k = 0)=>
        view.getUint32(OUT + 4 * k, true), rng: picksOf(random(seed)),
    ...namesIn(words, TABLE_AT / 4),
    /** @param {readonly number[]} values @param {number} offset */
    put: (values, offset)=>values.forEach((value, k)=>
        view.setUint32(offset + 4 * k, value, true)) };
}
/** @typedef {Awaited<ReturnType<typeof stand>>} Stand */

/**
 * A device on both sides: what makes its records, and its getters, each the arguments and what
 * the one in JavaScript answers as the words the crate writes.
 *
 * @typedef {{ device: any, id: number, commands: any, state: (slot: number, ...args: number[]) =>
 *     number, records: [string, () => number[]][], kinds: string[],
 *     getters: [number, string, number[], (held: any) => number[]][],
 *     objects: [number, string, number[], string, (held: any) => number[]][],
 *     drop: (number: number) => void }} Sides
 */

/** @param {Stand} on @returns {Sides} */
function eight(on){
    const { engine, place, out, put, rng, one, named } = on;
    const native = engine.native;
    const root = createDirect3D8(deviceRooms());
    /** @type {any} */
    const given = {};
    assert.equal(root.CreateDevice({ swapEffect: 1, backBufferCount: 1, backBufferWidth: WIDTH,
        backBufferHeight: HEIGHT, backBufferFormat: D3DFMT.X8R8G8B8, windowed: true }, given, 64),
    0);
    const device = given.device;
    put([0, 0, 22, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0], ARG);
    assert.equal(native.create8(engine.head, 0, 1, 0, 64, WIDTH, HEIGHT, ...place(ARG), 52,
        ...place(OUT), 4) >>> 0, 0);
    const id = out();
    /** @param {number} slot @param {number[]} args */
    const state = (slot, ...args)=>{
        const [a = 0, b = 0, c = 0] = args;
        return native.state8(engine.head, id, slot, a, b, c, 0, 0, 0, ...place(OUT), ALL,
            ...place(ARG), ALL) >>> 0;
    };
    let stored = STORED;
    /** @param {number} slot @param {number[]} size @param {any} ref @param {string} kind */
    const resource = (slot, [width, height, usage, format], ref, kind)=>{
        assert.equal(engine.makeResource(id, slot, width, height, 1, 1, usage, format,
            D3DPOOL.MANAGED, 0, ...place(stored), 1024, ...place(OUT)), 0, kind);
        stored += 1024;
        named(ref, kind, out());
    };
    const made = (/** @type {number} */ hr, /** @type {string} */ field)=>{
        assert.equal(hr, 0);
        return given[field];
    };
    for (let k = 0; k < 4; k++)
    {
        resource(20, [4, 4, 0, D3DFMT.A8R8G8B8], made(device.CreateTexture(4, 4, 1, 0,
            D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, given), 'texture'), 'texture');
        resource(23, [256, 1, 0, 0], made(device.CreateVertexBuffer(256, 0, 0, D3DPOOL.MANAGED,
            given), 'buffer'), 'vertices');
    }
    resource(24, [64, 1, 0, D3DFMT_INDEX.INDEX16], made(device.CreateIndexBuffer(64, 0,
        D3DFMT_INDEX.INDEX16, D3DPOOL.MANAGED, given), 'buffer'), 'indices');
    /** @param {number} slot @param {number[]} declared @param {number[]} code */
    const program = (slot, declared, code)=>{
        put(declared, MADE);
        put(code, MADE + 256);
        const [low, high] = place(MADE);
        const [codeLow, codeHigh] = place(MADE + 256);
        const declares = declared.length > 0;
        const codes = code.length > 0;
        assert.equal(native.program8(engine.head, id, slot, declared.length,
            declares ? low : 0, declares ? high : 0, declares ? ALL : 0, code.length,
            codes ? codeLow : 0, codes ? codeHigh : 0, codes ? ALL : 0, ...place(OUT), 4) >>> 0,
        0);
        const tokens = code.length ? Uint32Array.from(code) : null;
        const handle = made(slot === 75
            ? device.CreateVertexShader(Uint32Array.from(declared), tokens, given)
            : device.CreatePixelShader(tokens, given), 'handle');
        assert.equal(out(), handle);
        return handle;
    };
    const vertex = [program(75, DECLARATION, VERTEX), program(75, DECLARATION, []), 0x42, 0x142];
    const pixel = [program(87, [], PIXEL), 0];
    const float = ()=>bitsOf(rng.pick([0, 1, -1, 0.5, 32, -2.25, 1e9, rng.int(1000) / 8]));
    const floats = (/** @type {number} */ count)=>Array.from({ length: count }, float);
    const constants = (/** @type {number} */ most)=>{
        const count = 1 + rng.int(4);
        return [rng.int(most - count + 1), 0x7000, count, ...floats(4 * count)];
    };
    const index = ()=>(rng.chance(0.7) ? rng.int(4) : rng.int(16));
    return { device, id, commands: D3D8_COMMANDS, state,
        kinds: ['texture', 'vertices', 'indices'], drop: number=>{
            engine.object(id, number, 2);
        },
        records: [
            ...sharedRecords(rng, floats, [2, 3, 16, 17, 23, 256, 257, 300]),
            ['SetTexture', ()=>[rng.int(8), one('texture', rng)]],
            ['SetStreamSource', ()=>[index(), one('vertices', rng), 4 * (1 + rng.int(8))]],
            ['SetIndices', ()=>[one('indices', rng), rng.int(50)]],
            ['SetVertexShader', ()=>[rng.pick(vertex)]],
            ['SetPixelShader', ()=>[rng.pick(pixel)]],
            ['SetVertexShaderConstant', ()=>constants(96)],
            ['SetPixelShaderConstant', ()=>constants(8)],
            ['DrawPrimitive', ()=>[4, 0, 1]],
            ['DrawIndexedPrimitive', ()=>[4, 0, 3, 0, 1]],
            ['DrawPrimitiveUP', ()=>[4, 1, 0x7000, 16, ...floats(12)]],
            ['DrawIndexedPrimitiveUP', ()=>[4, 0, 3, 1, 0x7000, D3DFMT_INDEX.INDEX16, 0x7100, 16,
                0x00010000, 2, ...floats(12)]],
        ],
        getters: [
            ...sharedGetters([51, 62, 38, 43, 41, 45, 47, 49], [2, 3, 16, 17, 23, 256, 257, 300]),
            [77, 'GetVertexShader', [], held=>[held.handle]],
            [89, 'GetPixelShader', [], held=>[held.handle]],
            [80, 'GetVertexShaderConstant', [0, 96], held=>[...held.values].map(bitsOf)],
            [92, 'GetPixelShaderConstant', [0, 8], held=>[...held.values].map(bitsOf)],
        ],
        objects: [
            ...Array.from({ length: 8 }, (_, stage)=>/** @type {Sides['objects'][number]} */ (
                [60, 'GetTexture', [stage], 'texture', ()=>[]])),
            ...Array.from({ length: 16 }, (_, stream)=>/** @type {Sides['objects'][number]} */ (
                [84, 'GetStreamSource', [stream], 'buffer', held=>[held.stride]])),
            [86, 'GetIndices', [], 'buffer', held=>[held.baseVertexIndex]],
        ] };
}

/** @param {Stand} on @returns {Sides} */
function seven(on){
    const { engine, frame, place, out, rng, one, named } = on;
    const native = engine.native;
    const pixelFormat = { size: 32, flags: DDPF_RGB, fourCC: 0, bitCount: 32, redMask: 0xff0000,
        greenMask: 0xff00, blueMask: 0xff, alphaMask: 0 };
    const draw = createDirectDraw({ version: 7, screenWidth: 64, screenHeight: 48 });
    draw.setCooperativeLevel(0x10044, DDSCL_NORMAL);
    /** @param {number} width @param {number} height @param {number} caps @returns {[any, number]} */
    const surface = (width, height, caps)=>{
        assert.equal(native.surface7(engine.head, 0, 0, width, height, caps, DDPF_RGB, 0,
            ...place(OUT), ALL), 0);
        return [draw.createSurface({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT
            | DDSD_PIXELFORMAT, caps, width, height, pixelFormat }).surface, out()];
    };
    const [target, number] = surface(WIDTH, HEIGHT, DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN);
    frame.set(guidBytes(DEVICE_IDS.HAL), ARG);
    assert.equal(native.create7(engine.head, 7, number, ...place(ARG), ALL, ...place(OUT), ALL), 0);
    const id = out();
    const { device } = createDirect3D7(draw, deviceRooms()).createDevice(DEVICE_IDS.HAL, target);
    for (let k = 0; k < 4; k++)
    {
        const [ref, image] = surface(4, 4, DDSCAPS_TEXTURE);
        named(ref, 'texture', image);
    }
    const float = ()=>bitsOf(rng.pick([0, 1, -1, 0.5, 32, -2.25, 1e9, rng.int(1000) / 8]));
    const floats = (/** @type {number} */ count)=>Array.from({ length: count }, float);
    /** @param {number} slot @param {number[]} args */
    const state = (slot, ...args)=>{
        const [a = 0, b = 0, c = 0] = args;
        return native.state7(engine.head, id, slot, a, b, c, ...place(OUT), ALL) >>> 0;
    };
    return { device, id, commands: D3D7_COMMANDS, state, kinds: ['texture'],
        drop: image=>{
            native.surface7(engine.head, image, 2, 0, 0, 0, 0, 0, 0, 0, 0);
        },
        records: [
            ...sharedRecords(rng, floats, [1, 2, 3, 4, 16, 23, 9]),
            ['SetTexture', ()=>[rng.int(8), one('texture', rng)]],
            ['DrawPrimitive', ()=>[4, 0x42, 0x7000, 3, 0, ...floats(12)]],
        ],
        getters: sharedGetters([21, 36, 12, 17, 15, 19, 45, 47], [1, 2, 3, 4, 16, 23, 9]),
        objects: Array.from({ length: 8 }, (_, stage)=>/** @type {Sides['objects'][number]} */ (
            [34, 'GetTexture', [stage], 'surface', ()=>[]])) };
}

/** The records both versions have. @param {ReturnType<typeof picksOf>} rng
 * @param {(count: number) => number[]} floats @param {number[]} transforms
 * @returns {[string, () => number[]][]} */
const sharedRecords = (rng, floats, transforms)=>[
    ['SetRenderState', ()=>[rng.pick([7, 8, 9, 14, 15, 19, 20, 22, 23, 24, 27, 28, 60, 137, 139,
        152, 47, 153, 200]), rng.chance(0.5) ? rng.int(4) : rng.u32()]],
    ['SetTransform', ()=>[rng.pick(transforms), 0x7000, ...floats(16)]],
    ['SetTextureStageState', ()=>[rng.int(9), 1 + rng.int(28), rng.int(8)]],
    ['SetMaterial', ()=>[0x7000, ...floats(17)]],
    ['SetViewport', ()=>[0x7000, rng.int(8), rng.int(8), 1 + rng.int(16), 1 + rng.int(16),
        bitsOf(0), bitsOf(1)]],
    ['SetLight', ()=>[rng.int(3), 0x7000, 1 + rng.int(3), ...floats(25)]],
    ['LightEnable', ()=>[rng.int(4), rng.int(2)]],
    ['SetClipPlane', ()=>[rng.int(6), 0x7000, ...floats(4)]],
    ['BeginScene', ()=>[]], ['EndScene', ()=>[]],
    ['Clear', ()=>[0, 0, 1, rng.u32(), bitsOf(1), 0]],
];
/** And their getters, by the slots of the version. @param {number[]} slots
 * @param {number[]} transforms @returns {Sides['getters']} */
function sharedGetters([state, stage, transform, material, viewport, light, enabled, plane],
    transforms)
{
    /** @param {number} count @param {(k: number) => Sides['getters'][number]} make */
    const each = (count, make)=>Array.from({ length: count }, (_, k)=>make(k));
    return [
        ...each(174, k=>[state, 'GetRenderState', [k + 7], held=>[held.value]]),
        ...each(8 * 28, k=>[stage, 'GetTextureStageState', [k >> 5, 1 + (k & 31)],
            held=>[held.value]]),
        ...transforms.map(type=>/** @type {Sides['getters'][number]} */ ([transform,
            'GetTransform', [type], held=>[...held.matrix].map(bitsOf)])),
        [material, 'GetMaterial', [], held=>floatsOf(held.material)],
        [viewport, 'GetViewport', [], held=>{
            const { X, Y, Width, Height, MinZ, MaxZ } = held.viewport;
            return [X, Y, Width, Height, bitsOf(MinZ), bitsOf(MaxZ)];
        }],
        ...each(4, k=>[light, 'GetLight', [k], held=>{
            const { Type, ...rest } = held.light;
            return [Type, ...floatsOf(rest)];
        }]),
        ...each(4, k=>[enabled, 'GetLightEnable', [k], held=>[held.enabled]]),
        ...each(6, k=>[plane, 'GetClipPlane', [k], held=>[...held.plane].map(bitsOf)]),
    ];
}

/** @param {Stand} on @param {Sides} sides @param {string[]} log */
function compared({ byPointer, out, view }, { device, state, getters, objects, drop }, log){
    const why = ()=>log.join('\n');
    for (const [slot, name, args, answered] of getters)
    {
        /** @type {any} */
        const held = {};
        const hr = device[name](...args, held) >>> 0;
        assert.equal(state(slot, ...args), hr, `${name}(${args}) after\n${why()}`);
        // One that leaves what it was given as it was answers nothing to compare.
        const said = hr === 0 && Object.values(held)[0] !== undefined ? answered(held) : [];
        assert.deepEqual(said.map((_, k)=>out(k)), said.map(value=>Number(value) >>> 0),
            `${name}(${args}) after\n${why()}`);
    }
    for (const [slot, name, args, field, more] of objects)
    {
        /** @type {any} */
        const held = {};
        const hr = device[name](...args, held) >>> 0;
        view.setUint32(OUT, 0, true);
        assert.equal(state(slot, ...args), hr, `${name}(${args}) after\n${why()}`);
        const ref = held[field] ?? null;
        const known = [...byPointer.values()].find(one=>one.ref === ref);
        assert.equal(out(), known?.number ?? 0, `${name}(${args}) after\n${why()}`);
        assert.deepEqual(more(held).map((_, k)=>view.getUint32(ARG + 4 * k, true)), more(held),
            `${name}(${args}) after\n${why()}`);
        ref?.release();
        out() && drop(out());
    }
}

for (const [version, make] of /** @type {const} */ ([[8, eight], [7, seven]]))
{
    for (const wide of [false, true])
    {
        test(`Direct3D ${version}, ${wide ? 64 : 32} bits: a run played at once leaves what its`
            + ' calls do', async t=>{
            let records = 0;
            let refusals = 0;
            for (let seed = 1; seed <= 5; seed++)
            {
                const on = await stand(wide, seed);
                const sides = make(on);
                const { device, id, commands, state } = sides;
                const { engine, frame, words, out, rng, byPointer } = on;
                /** @type {number[]} */
                const blocks = [];
                const log = [`seed ${seed}`];
                compared(on, sides, log);
                for (let turn = 0; turn < 40; turn++)
                {
                    if (turn % 5 === 2)
                    {
                        const held = { handle: 0 };
                        const kind = 1 + rng.int(3);
                        assert.equal(state(version === 8 ? 57 : 42, kind),
                            device.CreateStateBlock(kind, held));
                        assert.equal(out(), held.handle);
                        blocks.push(held.handle);
                    }
                    const list = Array.from({ length: 1 + rng.int(60) }, /** @returns {Made[]} */ ()=>{
                        if (rng.chance(0.06) && blocks.length > 0)
                        {
                            return [([rng.pick(['ApplyStateBlock',
                                'CaptureStateBlock']), [rng.pick(blocks)]])];
                        }
                        const [name, what] = rng.pick(sides.records);
                        /** @type {Made} */
                        const one = [name, what()];
                        // What a routine sees to before such a draw is the ring's.
                        return name.endsWith('UP') ? [...DRAWABLE, one] : [one];
                    }).flat().map(([name, args])=>{
                        log.push(`${name} ${args.map(word=>(word >>> 0).toString(16)).join(' ')}`);
                        return { name, words: [commands.commandSlot(name), 8 + 4 * args.length,
                            ...args] };
                    });
                    const run = list.flatMap(one=>one.words);
                    words.set(run, RUN_AT / 4);
                    const first = (frame.byteOffset + RUN_AT) / 4;
                    const end = engine.play(id, (frame.byteOffset + TABLE_AT) / 4, first,
                        run.length, (frame.byteOffset + TOLD) / 4);
                    assert.equal(end - first, run.length, `all of it\n${log.join('\n')}`);
                    const bytes = new Uint8Array(Uint32Array.from(run).buffer);
                    /** @type {string[]} */
                    const refused = [];
                    commands.runCommands(device, bytes, commands.commandObjects(bytes,
                        (/** @type {number} */ at)=>byPointer.get(at >>> 0)?.ref ?? null),
                    (/** @type {string} */ name, /** @type {number} */ hr)=>{
                        // A draw and a clear are the graphics thread's to make.
                        /^(Draw|Clear)/.test(name) || refused.push(`${name} ${hr >>> 0}`);
                    });
                    const [draws, misses] = words.subarray(TOLD / 4, TOLD / 4 + 2);
                    assert.equal(misses, refused.length, `${refused}\n${log.join('\n')}`);
                    assert.equal(draws, list.filter(({ name })=>/^(Draw|Clear)/.test(name)).length);
                    records += list.length;
                    refusals += misses;
                    compared(on, sides, log);
                    log.splice(1, Math.max(0, log.length - 80));
                }
                on.close();
            }
            assert.ok(records > 4000 && refusals > 50, `${records} records, ${refusals} refused`);
            t.diagnostic(`${records} records, ${refusals} refused`);
        });
    }
}

for (const [version, make, methods] of /** @type {const} */ ([[8, eight, 16], [7, seven, 9]]))
{
    test(`a record a word short is the host's, whichever of Direct3D ${version}'s methods it is of`,
        async t=>{
            const on = await stand(false, 3);
            t.after(on.close);
            const { id, commands, records } = make(on);
            const { engine, frame, words, rng } = on;
            const first = (frame.byteOffset + RUN_AT) / 4;
            shortRefused(()=>{
                const [name, what] = rng.chance(0.1)
                    ? /** @type {const} */ (['ApplyStateBlock', ()=>[1]]) : rng.pick(records);
                const args = what();
                return { name, words: [commands.commandSlot(name), 8 + 4 * args.length, ...args] };
            }, run=>{
                words.set(run, RUN_AT / 4);
                return engine.play(id, (frame.byteOffset + TABLE_AT) / 4, first, run.length,
                    (frame.byteOffset + TOLD) / 4) - first;
            }, methods);
        });
}

for (const [version, make, create, remove] of /** @type {const} */ ([[8, eight, 57, 56],
    [7, seven, 42, 41]]))
{
    test(`Direct3D ${version}'s state blocks give back what they held, one by one and at the end`,
        async t=>{
            const on = await stand(false, 5);
            t.after(on.close);
            const { state } = make(on);
            /** @type {number[]} */
            const held = [];
            // Many times more in all than there is ever room for.
            for (let k = 0; k < 3000; k++)
            {
                assert.equal(state(create, 1), 0, `block ${k}`);
                held.push(on.out());
                held.length === 3 && assert.equal(state(remove, held.splice(k % 3, 1)[0]), 0);
            }
        });
}
