/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ID3DX10Sprite and ID3DX10Font over a stand-in device that records what it is asked: which
 * corners are drawn with what, which of the program's state comes back, and that every
 * reference taken is given up. That the pixels are Windows' is Wine's d3dx10 test, on WebGPU.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { argBytesOf } from '../../../system/signature.js';
import { floatBits } from '../../../system/floats.js';
import { deviceRig } from '../d3dx9/device.fixture.js';
import { createD3dx10Functions } from './functions.js';
import { spriteShaders } from '../../../../scripts/build-sprite-shaders.mjs';

const E_FAIL = 0x80004005;
const D3DERR_INVALIDCALL = 0x8876086c;
const STRIDE = 44;
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** The device's slots by name, as far as these two use them. */
const SLOTS = { 1: 'AddRef', 2: 'Release', 3: 'VSSetConstantBuffers', 4: 'PSSetShaderResources',
    5: 'PSSetShader', 6: 'PSSetSamplers', 7: 'VSSetShader', 9: 'Draw', 10: 'PSSetConstantBuffers',
    11: 'IASetInputLayout', 12: 'IASetVertexBuffers', 16: 'GSSetConstantBuffers',
    17: 'GSSetShader', 18: 'IASetPrimitiveTopology', 25: 'OMSetBlendState', 33: 'CopyResource',
    39: 'VSGetConstantBuffers', 40: 'PSGetShaderResources', 41: 'PSGetShader',
    42: 'PSGetSamplers', 43: 'VSGetShader', 44: 'PSGetConstantBuffers', 45: 'IAGetInputLayout',
    46: 'IAGetVertexBuffers', 48: 'GSGetConstantBuffers', 49: 'GSGetShader',
    50: 'IAGetPrimitiveTopology', 57: 'OMGetBlendState', 61: 'RSGetViewports',
    71: 'CreateBuffer', 73: 'CreateTexture2D', 75: 'CreateShaderResourceView',
    78: 'CreateInputLayout', 79: 'CreateVertexShader', 82: 'CreatePixelShader',
    83: 'CreateBlendState', 86: 'CreateSamplerState' };
const LISTS = new Set(['VSSetConstantBuffers', 'PSSetShaderResources', 'PSSetSamplers',
    'PSSetConstantBuffers', 'GSSetConstantBuffers']);

/** @param {4 | 8} pointerSize @param {number} [version] */
function machine(pointerSize, version = 43){
    const rig = deviceRig({ pointerSize });
    const { guest } = rig.host;
    const { heap } = rig;
    /** @type {Map<number, { kind: string, refs: number, [more: string]: any }>} */
    const objects = new Map();
    /** What the device has set, by the setter's name: the program's own to begin with. */
    const state = /** @type {Record<string, any>} */ ({});
    /** @type {{ texture: number, shader: string, corners: number[][] }[]} */
    const draws = [];
    const table = heap.allocate(100 * pointerSize);
    const object = (/** @type {string} */ kind, more = {})=>{
        const at = heap.allocate(pointerSize);
        guest.setPtr(at, table);
        objects.set(at, { kind, refs: 1, ...more });
        return at;
    };
    const of = (/** @type {number} */ at)=>/** @type {any} */ (objects.get(at));
    const give = (/** @type {number} */ out, /** @type {number} */ at)=>{
        guest.setPtr(out, at);
        at !== 0 && of(at).refs++;
        return 0;
    };
    const words = (/** @type {number} */ at, /** @type {number} */ n)=>
        Array.from({ length: n }, (_, i)=>guest.u32(at + i * 4));
    const floats = (/** @type {number} */ at, /** @type {number} */ n)=>
        Array.from({ length: n }, (_, i)=>guest.f32(at + i * 4));

    /** @type {Record<string, (args: number[]) => number>} */
    const device = {
        Draw: ([, count, first])=>{
            const data = of(state.IASetVertexBuffers[0]).data;
            draws.push({ texture: state.PSSetShaderResources,
                shader: of(state.PSSetShader).entry, corners: Array.from({ length: count },
                    (_, i)=>floats(data + (first + i) * STRIDE, 11)) });
            return 0;
        },
        IASetVertexBuffers: ([, , , at, stride, offset])=>{
            state.IASetVertexBuffers = [guest.ptr(at), guest.u32(stride), guest.u32(offset)];
            return 0;
        },
        IAGetVertexBuffers: ([, , , at, stride, offset])=>{
            guest.set32(stride, state.IASetVertexBuffers[1]);
            guest.set32(offset, state.IASetVertexBuffers[2]);
            return give(at, state.IASetVertexBuffers[0]);
        },
        IAGetPrimitiveTopology: ([, out])=>{
            guest.set32(out, state.IASetPrimitiveTopology);
            return 0;
        },
        OMSetBlendState: ([, at, factor, mask])=>{
            state.OMSetBlendState = [at, factor === 0 ? [1, 1, 1, 1] : floats(factor, 4),
                mask >>> 0];
            return 0;
        },
        OMGetBlendState: ([, at, factor, mask])=>{
            const [blend, by, samples] = state.OMSetBlendState;
            by.forEach((/** @type {number} */ value, /** @type {number} */ i)=>
                guest.setF32(factor + i * 4, value));
            guest.set32(mask, samples);
            return give(at, blend);
        },
        RSGetViewports: ([, count, at])=>{
            guest.set32(count, state.viewport ? 1 : 0);
            state.viewport && guest.set32s(at, state.viewport);
            return 0;
        },
        CopyResource: ([, to, from])=>{
            of(to).copied = (of(to).copied ?? 0) + 1;
            assert.equal(of(from).usage, 3, 'written in a staging texture');
            return 0;
        },
        CreateBuffer: ([, desc, initial, out])=>{
            const [bytes, usage, bind, access] = words(desc, 4);
            assert.deepEqual([usage, bind, access, initial], [2, 1, 0x10000, 0]);
            guest.setPtr(out, object('buffer', { bytes, data: heap.allocate(bytes) }));
            return 0;
        },
        CreateTexture2D: ([, desc, , out])=>{
            const [width, , mips, , format, , , usage, bind] = words(desc, 9);
            guest.setPtr(out, object('texture', { width, mips, format, usage, bind,
                levels: Array.from({ length: mips }, (_, i)=>({ pitch: (width >> i) * 4 + 16,
                    data: heap.allocate(((width >> i) * 4 + 16) * (width >> i)) })) }));
            return 0;
        },
        CreateShaderResourceView: ([, resource, , out])=>{
            guest.setPtr(out, object('view', { resource, dimension: 4 }));
            return 0;
        },
        CreateInputLayout: ([, at, count, , , out])=>{
            const size = pointerSize === 8 ? 32 : 28;
            guest.setPtr(out, object('layout', { elements: Array.from({ length: count }, (_, i)=>[
                guest.cstr(guest.ptr(at + i * size), 16),
                ...[1, 3].map(k=>guest.u32(at + i * size + pointerSize + k * 4))]) }));
            return 0;
        },
    };
    for (const [kind, name] of [['shader', 'CreateVertexShader'], ['shader', 'CreatePixelShader']])
    {
        device[name] = ([, code, size, out])=>{
            assert.equal(guest.cstr(code, 4), 'DXBC');
            const made = [...objects.values()].filter(one=>one.entry).length;
            guest.setPtr(out, object(kind, { size, entry: ['corner', 'one', 'slice'][made % 3] }));
            return 0;
        };
    }
    device.CreateBlendState = ([, desc, out])=>{
        guest.setPtr(out, object('blend', { words: words(desc, 17) }));
        return 0;
    };
    device.CreateSamplerState = ([, desc, out])=>{
        guest.setPtr(out, object('sampler', { words: words(desc, 13) }));
        return 0;
    };
    for (const name of Object.values(SLOTS))
    {
        const set = name.replace('Get', 'Set');
        device[name] ??= LISTS.has(name) ? ([, first, count, at])=>{
            assert.deepEqual([first, count], [0, 1]);
            state[name] = guest.ptr(at);
            return 0;
        } : LISTS.has(set) ? ([, , , at])=>give(at, state[set])
            : name.includes('Set') ? ([, value])=>{
                state[name] = value;
                return 0;
            } : ([, out])=>give(out, state[set]);
    }
    /** The methods of everything that is not the device, which share its table. */
    const others = /** @type {Record<number, (args: number[]) => number>} */ ({
        8: ([at, out])=>{
            guest.set32s(out, [28, of(at).dimension]);
            return 0;
        },
        10: ([at, ...args])=>{
            const self = of(at);
            if (self.kind === 'buffer')
            {
                assert.deepEqual(args.slice(0, 2), [4, 0], 'written anew');
                guest.setPtr(args[2], self.data);
                return 0;
            }
            const [level, type, , out] = args;
            assert.equal(type, 3);
            guest.setPtr(out, self.levels[level].data);
            guest.set32(out + pointerSize, self.levels[level].pitch);
            return 0;
        },
        11: ()=>0 });
    for (let slot = 0; slot < 100; slot++)
    {
        const name = /** @type {Record<number, string>} */ (SLOTS)[slot];
        guest.setPtr(table + slot * pointerSize, rig.guestFunction(args=>{
            const self = of(args[0]);
            assert.ok(self, `slot ${slot} of what was let go`);
            if (slot === 1)
            {
                return ++self.refs;
            }
            if (slot === 2)
            {
                if (--self.refs === 0)
                {
                    objects.delete(args[0]);
                }
                return self.refs;
            }
            return self.kind === 'device' ? device[name](args) : others[slot](args);
        }));
    }
    const at = object('device');
    Object.assign(state, { IASetPrimitiveTopology: 1, IASetVertexBuffers: [0, 0, 0],
        OMSetBlendState: [object('blend'), [0.5, 0.25, 0, 1], 7], viewport: [0, 0, 100, 50,
            0, 0x3f800000] });
    for (const name of ['IASetInputLayout', 'VSSetShader', 'GSSetShader', 'PSSetShader',
        'PSSetSamplers', 'PSSetShaderResources', 'PSSetConstantBuffers', 'GSSetConstantBuffers',
        'VSSetConstantBuffers'])
    {
        state[name] = object(name);
    }
    const host = { ...rig.host, drive: undefined,
        fontMetrics: ()=>({ height: 12, ascent: 10, aveCharWidth: 4 }),
        glyph: (/** @type {number} */ code, /** @type {any} */ font,
            /** @type {(glyph: any, arg: any) => any} */ read, /** @type {any} */ arg)=>read(
            { advance: 5, left: 1, top: 2, width: 2, height: 3, offset: 0,
                bytes: new Uint8Array(6).fill(200) }, arg),
        gdi: ()=>0x50 };
    const fns = /** @type {any} */ (createD3dx10Functions(/** @type {any} */ (host), version));
    /** @param {string} name @param {number[]} args */
    const create = async(name, ...args)=>{
        const out = heap.allocate(8);
        assert.equal(await rig.call(fns[name], [...args, out]) >>> 0, 0, name);
        const pointer = guest.ptr(out);
        const self = rig.published(pointer);
        const descriptor = self.interfaceFor(name.includes('Sprite')
            ? '{BA0B762D-8D28-43EC-B9DC-2F84443B0614}' : '{D79DBB70-5F21-4D36-BBC2-FF525C213CDC}');
        return { pointer,
            // As the bridge has it: asked inside the Release that ends the object.
            release: ()=>rig.call({ handler: ()=>self.lastRelease() }, []),
            call: async(/** @type {string} */ method, /** @type {number[]} */ ...rest)=>
                (await rig.invoke(descriptor, method, self, rest)) >>> 0 };
    };
    /**
     * D3DX10_SPRITE records in the guest.
     *
     * @param {{ texture?: number, world?: number[], place?: number[], size?: number[],
     *     color?: number[], slice?: number }[]} list
     */
    const sprites = list=>{
        const bytes = pointerSize === 8 ? 112 : 104;
        const start = heap.allocate(list.length * bytes);
        list.forEach((given, i)=>{
            const { texture = 0, world = IDENTITY, place = [0, 0], size = [1, 1],
                color = [1, 1, 1, 1], slice = 0 } = given;
            const one = start + i * bytes;
            [...world, ...place, ...size, ...color].forEach((value, k)=>
                guest.setF32(one + k * 4, value));
            guest.setPtr(one + 96, texture);
            guest.set32(one + 96 + pointerSize, slice);
        });
        return start;
    };
    return { rig, guest, heap, objects, state, draws, device: at, object, of, fns, create,
        sprites };
}

/** A matrix that moves. @param {number} x @param {number} y @param {number} [z] */
const moved = (x, y, z = 0)=>[...IDENTITY.slice(0, 12), x, y, z, 1];

test('the shaders carried are what this project\'s compiler makes of their source', async()=>{
    assert.equal(readFileSync(new URL('./sprite-shaders.js', import.meta.url), 'utf8'),
        await spriteShaders(), 'run scripts/build-sprite-shaders.mjs');
});

test('what the library exports takes as many bytes as the import library says', ()=>{
    const { fns } = machine(4);
    for (const [name, bytes] of Object.entries({ CreateFontA: 48, CreateFontW: 48,
        CreateFontIndirectA: 12, CreateFontIndirectW: 12, CreateSprite: 12 }))
    {
        assert.equal(argBytesOf(fns[`D3DX10${name}`]), bytes, name);
    }
});

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    const bits = `${pointerSize * 8} bits`;

    test(`a sprite is a unit through its matrix, the view and the projection, ${bits}`,
        async()=>{
            const m = machine(pointerSize);
            const sprite = await m.create('D3DX10CreateSprite', m.device, 0);
            const view = m.object('view', { dimension: 4 });
            const layered = m.object('view', { dimension: 5 });
            const matrix = m.heap.allocate(64);
            moved(0, 1).forEach((value, i)=>m.guest.setF32(matrix + i * 4, value));
            assert.equal(await sprite.call('SetViewTransform', matrix), 0);
            [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1].forEach((value, i)=>
                m.guest.setF32(matrix + i * 4, value));
            assert.equal(await sprite.call('SetProjectionTransform', matrix), 0);
            assert.equal(await sprite.call('Begin', 0), 0);
            assert.equal(await sprite.call('DrawSpritesBuffered', m.sprites([
                { texture: view, world: moved(3, 0), place: [0.25, 0.5], size: [0.5, 0.25],
                    color: [0.5, 0.25, 1, 2] }, { texture: view }, { texture: layered, slice: 3 },
            ]), 3), 0);
            assert.equal(m.draws.length, 0, 'queued until the end');
            assert.equal(await sprite.call('End'), 0);
            assert.deepEqual(m.draws.map(one=>[one.texture, one.shader, one.corners.length]),
                [[view, 'one', 12], [layered, 'slice', 6]]);
            const color = [0.5, 0.25, 1, 2];
            assert.deepEqual(m.draws[0].corners.slice(0, 6), [
                [5, 3, 0, 1, 0.25, 0.5, 0, ...color], [7, 3, 0, 1, 0.75, 0.5, 0, ...color],
                [5, 1, 0, 1, 0.25, 0.75, 0, ...color], [7, 3, 0, 1, 0.75, 0.5, 0, ...color],
                [7, 1, 0, 1, 0.75, 0.75, 0, ...color], [5, 1, 0, 1, 0.25, 0.75, 0, ...color]]);
            assert.equal(m.draws[1].corners[0][6], 3, 'the slice of the array');
            assert.deepEqual(m.of(m.state.IASetInputLayout).elements,
                [['POSITION', 2, 0], ['TEXCOORD', 6, 16], ['COLOR', 2, 28]]);
        });

    test(`SAVE_STATE puts back what a sprite sets and leaves the rest, ${bits}`, async()=>{
        for (const all of [false, true])
        {
            const m = machine(pointerSize, all ? 40 : 43);
            const texture = m.object('view', { dimension: 4 });
            const sprite = await m.create('D3DX10CreateSprite', m.device, 0);
            /** @type {Record<string, any>} */
            const before = { ...m.state };
            const blend = before.OMSetBlendState;
            assert.equal(await sprite.call('Begin', 8), 0);
            const other = m.object('constants');
            Object.assign(m.state, { VSSetConstantBuffers: other, GSSetConstantBuffers: other,
                IASetPrimitiveTopology: 2 });
            await sprite.call('DrawSpritesBuffered', m.sprites([{ texture }]), 1);
            assert.equal(await sprite.call('End'), 0);
            assert.equal(m.draws.length, 1);
            assert.deepEqual({ ...m.state }, { ...before, ...all ? {}
                : { VSSetConstantBuffers: other } });
            assert.equal(m.state.OMSetBlendState, blend, 'never touched');
            for (const name of ['VSSetShader', 'PSSetSamplers', 'IASetInputLayout'])
            {
                assert.equal(m.of(before[name]).refs, 1, `${name} as many references as before`);
            }
            // Without the flag the sprite's stays.
            await sprite.call('Begin', 0);
            await sprite.call('DrawSpritesBuffered', m.sprites([{ texture }]), 1);
            await sprite.call('End');
            assert.equal(m.state.IASetPrimitiveTopology, 4);
        }
    });

    test(`the queue's order, its references and the buffer's size, ${bits}`, async()=>{
        const m = machine(pointerSize);
        const [a, b] = [m.object('view', { dimension: 4 }), m.object('view', { dimension: 4 })];
        const sprite = await m.create('D3DX10CreateSprite', m.device, 2);
        const list = [[b, 0.5], [a, 0.9], [b, 0.9], [a, 0.1]];
        const at = m.sprites(list.map(([texture, z])=>({ texture, world: moved(0, 0, z) })));
        for (const [flags, order] of /** @type {[number, number[]][]} */ ([[0, [0, 1, 2, 3]],
            [1, [1, 3, 0, 2]], [2, [1, 2, 0, 3]], [4, [3, 0, 1, 2]], [5, [3, 0, 1, 2]]]))
        {
            m.draws.length = 0;
            await sprite.call('Begin', flags | 0x10);
            await sprite.call('DrawSpritesBuffered', at, 4);
            assert.deepEqual([m.of(a).refs, m.of(b).refs], [3, 3]);
            await sprite.call('End');
            assert.deepEqual([m.of(a).refs, m.of(b).refs], [1, 1]);
            assert.deepEqual(m.draws.flatMap(one=>Array.from({ length: one.corners.length / 6 },
                (_, i)=>[one.texture, Math.round(one.corners[i * 6][2] * 10) / 10])),
            order.map(i=>list[i]), `flags ${flags}`);
            assert.ok(m.draws.every(one=>one.corners.length <= 12), 'two sprites at once');
        }
        const buffers = [...m.objects.values()].filter(one=>one.kind === 'buffer');
        assert.deepEqual(buffers.map(one=>one.bytes), [2 * 6 * STRIDE]);
        // Immediate: with no Begin, and not what is queued.
        m.draws.length = 0;
        assert.equal(await sprite.call('DrawSpritesImmediate', at, 1, 0, 0), 0);
        assert.equal(m.draws.length, 1);
        await sprite.release();
        assert.deepEqual([...m.objects.values()].filter(one=>['buffer', 'shader', 'layout',
            'sampler'].includes(one.kind)), [], 'nothing of its own is left');
        assert.equal(m.of(m.device).refs, 1);
    });

    test(`what a sprite refuses, ${bits}`, async()=>{
        const m = machine(pointerSize);
        const out = m.heap.allocate(8);
        for (const args of [[0, 0, out], [m.device, 0, 0]])
        {
            assert.equal(await m.rig.call(m.fns.D3DX10CreateSprite, args) >>> 0,
                D3DERR_INVALIDCALL);
        }
        const sprite = await m.create('D3DX10CreateSprite', m.device, 0);
        const one = m.sprites([{}]);
        for (const [name, ...args] of /** @type {[string, ...number[]][]} */ ([['GetDevice', 0],
            ['GetViewTransform', 0], ['SetViewTransform', 0], ['GetProjectionTransform', 0],
            ['SetProjectionTransform', 0], ['Flush'], ['End'], ['DrawSpritesBuffered', one, 1],
            ['DrawSpritesImmediate', 0, 1, 0, 0]]))
        {
            assert.equal(await sprite.call(name, ...args), E_FAIL, name);
        }
        assert.equal(await sprite.call('Begin', 0), 0);
        for (const [name, ...args] of /** @type {[string, ...number[]][]} */ ([['Begin', 0],
            ['DrawSpritesBuffered', 0, 1], ['DrawSpritesBuffered', one, 0]]))
        {
            assert.equal(await sprite.call(name, ...args), E_FAIL, `${name}, begun`);
        }
        assert.equal(await sprite.call('DrawSpritesBuffered', one, 1), 0, 'no texture is one');
        assert.equal(await sprite.call('End'), 0);
    });

    test(`text lies in the viewport's pixels, drawn by its alpha where no sprite is given, ${bits}`,
        async()=>{
            const m = machine(pointerSize);
            const face = m.heap.allocate(16);
            m.guest.writeAnsi(face, 'Tahoma', 16);
            const font = await m.create('D3DX10CreateFontA', m.device, 12, 0, 400, 0, 0, 1, 0, 0,
                0, face);
            const text = m.heap.allocate(8);
            m.guest.writeAnsi(text, 'ab', 8);
            const rect = m.heap.allocate(16);
            m.guest.set32s(rect, [10, 20, 90, 40]);
            const color = [1, 0.5, 0.25, 0.75];
            const before = { ...m.state };
            const draw = (/** @type {number} */ sprite)=>font.call('DrawTextA', sprite, text, -1,
                rect, 0, ...color.map(floatBits));
            assert.equal(await draw(0), 12);
            assert.deepEqual({ ...m.state }, before, 'the blend state too is put back');
            const [{ texture, corners }] = m.draws;
            assert.equal(corners.length, 12);
            // 'a' is inked from (11, 22), two by three, in a viewport of 100 by 50.
            const near = (/** @type {number} */ n)=>Math.round(n * 1e4) / 1e4;
            assert.deepEqual(corners[0].map(near), [2 * 11 / 100 - 1, 1 - 2 * 22 / 50, 0, 1,
                1 / 256, 1 / 256, 0, ...color].map(near));
            assert.deepEqual(corners[4].slice(0, 2).map(near), [2 * 13 / 100 - 1, 1 - 2 * 25 / 50]
                .map(near));
            const blends = [...m.objects.values()].filter(one=>one.kind === 'blend' && one.words);
            assert.deepEqual(blends[0].words.slice(9, 15), [5, 6, 1, 2, 6, 1]);
            const page = m.of(m.of(texture).resource);
            assert.deepEqual([page.width, page.mips, page.format, page.usage, page.bind,
                page.copied], [256, 5, 28, 0, 8, 1]);
            // Through the program's sprite: queued, under its own state, drawn at its End.
            m.draws.length = 0;
            const sprite = await m.create('D3DX10CreateSprite', m.device, 0);
            await sprite.call('Begin', 1);
            assert.equal(await draw(sprite.pointer), 12);
            assert.equal(m.draws.length, 0);
            await sprite.call('End');
            assert.equal(m.draws[0].corners.length, 12);
            assert.deepEqual(m.state.OMSetBlendState, before.OMSetBlendState);
            assert.equal(page.copied, 1, 'its glyphs are on the page already');
            const out = m.heap.allocate(8);
            assert.equal(await font.call('GetGlyphData', 0x61, out, 0, 0), 0);
            assert.equal(m.guest.ptr(out), texture);
            assert.equal(m.of(texture).refs, 2);
            // No viewport: measured, not drawn.
            m.state.viewport = null;
            m.draws.length = 0;
            assert.equal(await draw(0), 12);
            assert.equal(m.draws.length, 0);
            await sprite.release();
            await font.release();
            assert.deepEqual([...m.objects.values()].filter(one=>['texture', 'buffer', 'shader',
                'sampler', 'layout'].includes(one.kind)), []);
            assert.equal(m.of(m.device).refs, 1);
        });
}
