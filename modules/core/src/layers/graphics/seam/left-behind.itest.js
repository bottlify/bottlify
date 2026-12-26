/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 8 or 9 program made and let go of leaves nothing behind, as a gate: resources
 * of each kind are made, filled, drawn with and released by the program's own calls, down the
 * guest code, by the thousand; after a third more there is as much in every `Map` and `Set` the
 * engine made, as many bytes of the program's memory taken and as large a heap. The maps are
 * found by where they were made (`system/left-behind.fixture.js`): none has to be named here.
 */

import { grown, leftNow } from '../../../system/left-behind.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import {
    D3D8, D3D9, D3DFMT_A8R8G8B8, D3DFMT_D24S8, D3DPOOL_MANAGED, HWND, OUT,
    SOFTWARE_VERTEXPROCESSING, machine, workerRun,
} from './guest-machine.itest.js';
import { generationOf } from '../webgpu/internal/object-cache.js';
import { reusingHeap } from './heap.fixture.js';

/** @typedef {import('./guest-machine.itest.js').Call} Call */
/** @typedef {ReturnType<typeof stand>} Stand */

const DEVICE = '#1';
const D3DPT_TRIANGLELIST = 4;
const D3DRS_LIGHTING = 137;
const D3DPOOL_DEFAULT = 0;
const D3DUSAGE_DYNAMIC = 0x208;
const D3DLOCK_DISCARD = 0x2000;
/** Position, colour and one pair of coordinates: 24 bytes. */
const FVF = 0x142;
const STRIDE = 24;

/**
 * A program over the seam, its device drawing.
 *
 * @param {import('./guest-machine.itest.js').Version} version
 * @param {Awaited<ReturnType<typeof workerRun>> | null} worker
 */
function stand(version, worker){
    /** @type {any} */
    let device = null;
    let taken = 0;
    const m = machine(version, true, { gpu: true, quiet: true, worker, onDevice: made=>{
        device = made;
    }, heapOver: /** @type {any} */ ((/** @type {(bytes: number) => number} */ place)=>
        reusingHeap(bytes=>{
            taken += bytes;
            return place(bytes);
        })) });
    /** @param {string} on @param {string} kind @param {string} method @param {Call['args']} [args] */
    const call = (on, kind, method, args = [])=>{
        const answer = m.run({ on, kind, method, args });
        assert.equal(typeof answer.out === 'string' && answer.out.includes(' ')
            ? answer.out : '', '', method);
        return answer;
    };
    /** @param {string} on @param {string} kind @param {string} method @param {Call['args']} [args] */
    const ok = (on, kind, method, args)=>{
        const answer = call(on, kind, method, args);
        assert.equal(answer.eax, 0, `${kind}.${method}`);
        return /** @type {string} */ (answer.out);
    };
    const nine = version === D3D9;
    return {
        m, ok, nine,
        call,
        taken: ()=>taken,
        /** A resource of the version's: its last argument the pointer, 9's a shared handle past it.
         * @param {string} method @param {Call['args']} args */
        made: (method, args)=>ok(DEVICE, 'device', method, [...args, 'out',
            ...nine && method !== 'CreateQuery' && method !== 'CreateStateBlock' ? [0] : []]),
        /** @param {string} known @param {string} kind */
        gone(known, kind){
            assert.equal(call(known, kind, 'Release').eax, 0, `the last Release of a ${kind}`);
            m.forget(known);
        },
        /** @param {string} buffer @param {string} kind @param {number[]} words @param {number} [flags] */
        fill(buffer, kind, words, flags = 0){
            ok(buffer, kind, 'Lock', [0, 0, 'out3', flags]);
            m.memory.writeBytes(m.memory.readU32(OUT + 2 * m.word),
                new Uint8Array(Uint32Array.from(words).buffer));
            ok(buffer, kind, 'Unlock');
        },
        draw: ()=>ok(DEVICE, 'device', 'DrawPrimitive', [D3DPT_TRIANGLELIST, 0, 1]),
        begin(){
            ok('#0', 'root', 'CreateDevice', [0, 1, HWND, SOFTWARE_VERTEXPROCESSING,
                { words: version.presentParameters }, 'out']);
            ok(DEVICE, 'device', 'SetRenderState', [D3DRS_LIGHTING, 0]);
            ok(DEVICE, 'device', nine ? 'SetFVF' : 'SetVertexShader', [FVF]);
            ok(DEVICE, 'device', 'BeginScene');
        },
        end(){
            assert.equal(call(DEVICE, 'device', 'Release').eax, 0, 'the device\'s last');
            assert.equal(call('#0', 'root', 'Release').eax, 0);
        },
        async present(){
            ok(DEVICE, 'device', 'EndScene');
            ok(DEVICE, 'device', 'Present', [0, 0, 0, 0]);
            await device.idle?.();
            m.gpu?.finish?.();
            await turn();
            ok(DEVICE, 'device', 'BeginScene');
        },
    };
}

const TRIANGLE = Array.from({ length: 3 * STRIDE / 4 }, (_, word)=>word * 0x01010101 >>> 0);
/** @param {Stand} on @param {number} usage @param {number} pool */
const vertices = (on, usage, pool)=>
    on.made('CreateVertexBuffer', [3 * STRIDE, usage, FVF, pool]);
/** @param {Stand} on @param {string | number} buffer */
const stream = (on, buffer)=>on.ok(DEVICE, 'device', 'SetStreamSource',
    on.nine ? [0, buffer, 0, STRIDE] : [0, buffer, STRIDE]);
/** @param {Stand} on @param {string} texture @param {string} kind @param {string} method */
const written = (on, texture, kind, method)=>{
    // The third lock on is the guest's (`createLevelLocks`).
    for (let time = 0; time < 4; time++)
    {
        on.ok(texture, kind, method, [0, OUT, 0, 0]);
        on.ok(texture, kind, method.replace('Lock', 'Unlock'), [0]);
    }
};

/**
 * A target drawn into beside a depth surface, or beside the device's own, larger, and the
 * device's back after it.
 *
 * @param {Stand} on @param {string} target @param {string | null} depth
 */
const targeted = (on, target, depth)=>{
    const first = on.ok(DEVICE, 'device', 'GetRenderTarget', on.nine ? [0, 'out'] : ['out']);
    const own = on.ok(DEVICE, 'device', 'GetDepthStencilSurface', ['out']);
    /** @param {string} colour @param {string} depths */
    const set = (colour, depths)=>{
        if (!on.nine)
        {
            on.ok(DEVICE, 'device', 'SetRenderTarget', [colour, depths]);
            return;
        }
        on.ok(DEVICE, 'device', 'SetRenderTarget', [0, colour]);
        on.ok(DEVICE, 'device', 'SetDepthStencilSurface', [depths]);
    };
    set(target, depth ?? own);
    on.ok(DEVICE, 'device', 'Clear', [0, 0, 1, 0xff00ff00, 0, 0]);
    on.draw();
    set(first, own);
    on.call(first, 'target', 'Release');
    on.call(own, 'depth', 'Release');
};

/**
 * One resource of a kind made, filled, used and let go of.
 *
 * @type {Record<string, (on: Stand, turn: number) => void>}
 */
const KINDS = {
    'vertex buffer': on=>{
        const buffer = vertices(on, 0, D3DPOOL_MANAGED);
        on.fill(buffer, 'vertices', TRIANGLE);
        stream(on, buffer);
        on.draw();
        on.gone(buffer, 'vertices');
    },
    'dynamic vertex buffer, written under a draw': on=>{
        const buffer = vertices(on, D3DUSAGE_DYNAMIC, D3DPOOL_DEFAULT);
        stream(on, buffer);
        for (let time = 0; time < 4; time++)
        {
            on.fill(buffer, 'vertices', TRIANGLE, D3DLOCK_DISCARD);
            on.draw();
        }
        on.gone(buffer, 'vertices');
    },
    'index buffer': on=>{
        const buffer = on.made('CreateIndexBuffer', [6, 0, 101, D3DPOOL_MANAGED]);
        on.fill(buffer, 'indices', [0x00010000, 2]);
        on.ok(DEVICE, 'device', 'SetIndices', on.nine ? [buffer] : [buffer, 0]);
        on.ok(DEVICE, 'device', 'DrawIndexedPrimitive', on.nine
            ? [D3DPT_TRIANGLELIST, 0, 0, 3, 0, 1] : [D3DPT_TRIANGLELIST, 0, 3, 0, 1]);
        on.gone(buffer, 'indices');
    },
    'buffer unlocked and never drawn': on=>{
        const buffer = vertices(on, 0, D3DPOOL_MANAGED);
        on.fill(buffer, 'vertices', TRIANGLE);
        on.gone(buffer, 'vertices');
    },
    'texture, its level let go of last or first': (on, time)=>{
        const texture = on.made('CreateTexture', [8, 8, 2, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED]);
        written(on, texture, 'texture', 'LockRect');
        const level = on.ok(texture, 'texture', 'GetSurfaceLevel', [time % 2, 'out']);
        on.ok(DEVICE, 'device', 'SetTexture', [0, texture]);
        on.draw();
        const both = [[texture, 'texture'], [level, 'level']];
        const [first, last] = time % 3 === 0 ? both : both.reverse();
        assert.equal(on.call(first[0], first[1], 'Release').eax, 1);
        on.gone(last[0], last[1]);
        on.m.forget(first[0]);
    },
    'texture never drawn': on=>{
        const texture = on.made('CreateTexture', [8, 8, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED]);
        written(on, texture, 'texture', 'LockRect');
        on.gone(texture, 'texture');
    },
    'cube texture': on=>{
        const texture = on.made('CreateCubeTexture', [8, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED]);
        const face = on.ok(texture, 'cube', 'GetCubeMapSurface', [1, 0, 'out']);
        on.ok(DEVICE, 'device', 'SetTexture', [0, texture]);
        on.draw();
        assert.equal(on.call(face, 'face', 'Release').eax, 1);
        on.m.forget(face);
        on.gone(texture, 'cube');
    },
    'volume texture': on=>{
        const texture = on.made('CreateVolumeTexture', [4, 4, 4, 1, 0, D3DFMT_A8R8G8B8,
            D3DPOOL_MANAGED]);
        written(on, texture, 'volumeTexture', 'LockBox');
        on.ok(DEVICE, 'device', 'SetTexture', [0, texture]);
        on.draw();
        on.gone(texture, 'volumeTexture');
    },
    'render target': on=>{
        const texture = on.made('CreateTexture', [8, 8, 1, 1, D3DFMT_A8R8G8B8, D3DPOOL_DEFAULT]);
        const level = on.ok(texture, 'texture', 'GetSurfaceLevel', [0, 'out']);
        targeted(on, level, null);
        on.ok(DEVICE, 'device', 'SetTexture', [0, texture]);
        on.draw();
        assert.equal(on.call(level, 'level', 'Release').eax, 1);
        on.m.forget(level);
        on.gone(texture, 'texture');
    },
    'target and depth surface of their own': on=>{
        // Direct3D 9 takes a depth surface smaller than the target, 8 refuses it.
        const target = on.made('CreateRenderTarget', on.nine ? [32, 32, D3DFMT_A8R8G8B8, 0, 0, 0]
            : [32, 32, D3DFMT_A8R8G8B8, 0, 0]);
        const depth = on.made('CreateDepthStencilSurface', on.nine
            ? [16, 16, D3DFMT_D24S8, 0, 0, 0] : [48, 48, D3DFMT_D24S8, 0]);
        targeted(on, target, depth);
        on.gone(target, 'target');
        on.gone(depth, 'depth');
    },
    'surface of its own': on=>{
        const surface = on.nine
            ? on.made('CreateOffscreenPlainSurface', [8, 8, D3DFMT_A8R8G8B8, 2])
            : on.made('CreateImageSurface', [8, 8, D3DFMT_A8R8G8B8]);
        for (let time = 0; time < 4; time++)
        {
            on.ok(surface, 'surface', 'LockRect', [OUT, 0, 0]);
            on.ok(surface, 'surface', 'UnlockRect');
        }
        on.gone(surface, 'surface');
    },
};
/** Direct3D 9's own. @type {typeof KINDS} */
const KINDS_9 = {
    query: on=>{
        const query = on.made('CreateQuery', [9]);
        on.ok(query, 'query', 'Issue', [2]);
        on.draw();
        on.ok(query, 'query', 'Issue', [1]);
        on.gone(query, 'query');
    },
    'state block': on=>{
        const block = on.made('CreateStateBlock', [1]);
        on.ok(block, 'block', 'Apply');
        on.gone(block, 'block');
    },
};

/**
 * How many of each are made before the count, and a third of it after: what one leaves is well
 * past `MOST_MORE` then, and past what the caches not `BOUNDED` may hold.
 */
const MANY = 600;
const DRAWN_WITH = 3000;
/** Entries more in the maps one place makes, of thousands made. */
const MOST_MORE = 100;
/** What is kept on purpose up to a number, and swings below it: held to that. */
const BOUNDED = [
    { at: /webgpu\/internal\/object-cache\.js/, most: 8 * generationOf('bind group') },
    // Of the devices of the tests before too: their rooms' timer has them for a while.
    { at: /webgpu\/internal\/word-table\.js/, most: 16 * 1024 },
    { at: /system\/names-held\.js/, most: 4 * 1024 },
    // Cellar's names of reservations ended.
    { at: /^reader\.js/, most: 4 * 4096 }];

/** @param {Stand} on @param {number} share @param {[string, (on: Stand, turn: number) => void][]} kinds */
const makeAll = async(on, share, kinds)=>{
    for (const [kind, one] of kinds)
    {
        const many = kind.startsWith('texture, its level') ? DRAWN_WITH : MANY;
        for (let k = 0; k < many * share; k++)
        {
            one(on, k);
            if (k % 16 === 15)
            {
                await on.present();
            }
        }
    }
};

for (const [name, version] of /** @type {[string, typeof D3D9][]} */ ([['8', D3D8], ['9', D3D9]]))
{
    for (const worker of [false, true])
    {
        test(`what a Direct3D ${name} program made and let go of leaves nothing behind, drawn ${
            worker ? 'by a twin' : 'here'}`, { timeout: 600_000 }, async t=>{
            const on = stand(version, worker ? await workerRun() : null);
            on.begin();
            const kinds = Object.entries({ ...KINDS, ...on.nine ? KINDS_9 : {} });
            const now = async()=>{
                for (let k = 0; k < 20; k++)
                {
                    await on.present();
                }
                return { ...await leftNow(), taken: on.taken() };
            };
            await makeAll(on, 1, kinds);
            const before = await now();
            await makeAll(on, 1 / 3, kinds);
            const after = await now();
            const more = grown(before.entries, after.entries, { most: MOST_MORE,
                bounded: BOUNDED });
            t.diagnostic(`the most more in one place ${more.largest}, heap ${
                ((after.heap - before.heap) / 1024).toFixed(0)} KB more`);
            assert.deepEqual(more.grown, []);
            assert.equal(after.taken, before.taken, 'bytes of the program\'s memory');
            on.end();
        });
    }
}
