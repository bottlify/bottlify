/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DXLoadSurfaceFromSurface over the engine's own Direct3D 9 device on the page's GPU, for
 * `d3dx-copy-gate.mjs`: the loader calls the device through its COM methods, as in a program, and
 * they are answered here. A page loads this file, so the engine is imported from where the page is
 * served it (`tools/jsconfig.json` maps `/src/`).
 */

import { createMemory } from '@bottlify/cellar';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from '/src/layers/graphics/d3d9/constants.js';
import { machineHere } from '/src/layers/graphics/remote/machine-here.fixture.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { createAccessors } from '/src/layers/memory/internal/accessors.js';
import { Access, RegionKind, createRegionMap } from '/src/layers/memory/internal/regions.js';
import { testScratch } from '/src/layers/cache/testing.fixture.js';
import { createGuest } from '/src/layers/win32/common/guest.js';
import { processBytes } from '/src/system/byte-range.js';
import { DEVICE, SURFACE } from '/src/layers/win32/d3dx9/device.js';
import { createTextureLoader } from '/src/layers/win32/d3dx9/texture.js';

const RAM_BYTES = 32 << 20;
const REFUSED = 0x8876086c;
const [ADD_REF, RELEASE] = [1, 2];
/** Where a method is called: past every address of the memory, by its slot. */
const CODE = 0x70000000;
const SLOTS = 128;
const TARGET_USAGE = 1;

/** @typedef {{ format: string, width: number, height: number, levels?: number, cube?: boolean }}
 *     Shape  a texture where it has levels or faces, else a render target */
/** @typedef {{ left: number, top: number, right: number, bottom: number }} Rect */
/**
 * @typedef {object} Plan
 * @property {Shape[]} shapes
 * @property {{ shape: number, level: number, face: number, rect: Rect, colour: number }[]} clears
 *     what is drawn, in order: the GPU's alone, in no memory of the program
 * @property {{ from: End, to: End }[]} copies
 */
/** @typedef {{ shape: number, level: number, face: number, rect: Rect | null }} End */

/** Where the loader converts a picture. */
const run = processBytes(await createMemory({ memory: { hot: 16 << 20 } }));

/**
 * A library's guest over a machine's memory, one region from address 0: `guest.fixture.js` makes
 * the same for Node's tests, and imports Node's.
 *
 * @param {Uint8Array} bytes @param {DataView} view
 * @param {(address: number, length: number) => void} writing  told before each write
 */
function guestOver(bytes, view, writing){
    const regions = createRegionMap();
    regions.register({ name: 'gate', base: 0, size: bytes.length, kind: RegionKind.STACK,
        access: Access.READ_WRITE });
    const part = (/** @type {number} */ at, /** @type {number} */ length)=>
        bytes.subarray(at, at + length);
    const guest = createGuest(createAccessors({ regions, raw: {
        readPhysical: part, contiguousPhysical: part,
        foldPhysical: (at, length, take, seed)=>take(seed, 0, part(at, length)),
        snapshotPhysical: (at, length)=>bytes.slice(at, at + length),
        writePhysicalInto: (at, length, make)=>{
            writing(at, length);
            return make(part(at, length), 0);
        },
        writePhysical: (at, data)=>{
            writing(at, data.length);
            bytes.set(data, at);
        },
        readU32: at=>view.getUint32(at, true),
        writeU32Data: (at, value)=>{
            writing(at, 4);
            view.setUint32(at, value >>> 0, true);
        },
    } }));
    guest.run = run;
    return guest;
}

/**
 * A plan played on a device of its own.
 *
 * @param {any} gpu @param {Plan} plan
 * @param {boolean} byDevice  false: the device refuses to copy into the destination, so the loader
 *     takes its way through the program's memory
 */
export async function play(gpu, plan, byDevice){
    /** @type {string[]} */
    const said = [];
    const tell = (/** @type {string} */ _api, /** @type {string} */ detail)=>said.push(detail);
    /** @type {(() => void)[]} */
    const parts = [];
    const here = machineHere({ gpu: { device: gpu, queue: gpu.queue }, base: 0, ramBytes: RAM_BYTES,
        divergence: tell, closing: close=>void parts.push(close) });
    const backend = createBackend(/** @type {any} */ ({ scratches: testScratch, device: gpu, queue: gpu.queue,
        presentTo: ()=>{} }));
    const { ram } = here;
    const words = new DataView(ram.buffer, ram.byteOffset, ram.length);
    let next = 0x1000;
    const allocate = (/** @type {number} */ bytes)=>{
        const address = next;
        next += (bytes + 0x1f) & ~0xf;
        if (next > RAM_BYTES)
        {
            throw new Error('the gate\'s memory is spent');
        }
        return address;
    };
    const ok = (/** @type {number} */ answer)=>{
        if (answer !== D3D_OK)
        {
            throw new Error(`Direct3D answered 0x${(answer >>> 0).toString(16)}`);
        }
    };
    /** @type {any} */
    const made = {};
    ok(here.createDirect3D9({ backend, allocate }).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD,
        backBufferCount: 1, backBufferWidth: 16, backBufferHeight: 16,
        backBufferFormat: D3DFMT.X8R8G8B8, enableAutoDepthStencil: false }, made));
    const { device } = made;

    const table = allocate(SLOTS * 4);
    for (let slot = 0; slot < SLOTS; slot++)
    {
        words.setUint32(table + slot * 4, CODE + slot, true);
    }
    /** @type {Map<number, any>} */
    const objects = new Map();
    /** @type {Map<any, number>} */
    const pointers = new Map();
    const pointerOf = (/** @type {any} */ object)=>{
        let at = pointers.get(object);
        if (at === undefined)
        {
            at = allocate(8);
            words.setUint32(at, table, true);
            pointers.set(object, at);
            objects.set(at, object);
        }
        return at;
    };
    const rectAt = (/** @type {number} */ at)=>(at === 0 ? null : {
        left: words.getInt32(at, true), top: words.getInt32(at + 4, true),
        right: words.getInt32(at + 8, true),
        bottom: words.getInt32(at + 12, true) });
    const put = (/** @type {number} */ at, /** @type {number[]} */ values)=>values.forEach(
        (value, k)=>words.setUint32(at + k * 4, value >>> 0, true));
    /** The surface a load writes, which the device refuses where the plan has it so. */
    let into = 0;
    /** @type {string[]} */
    const calls = [];
    /** @type {Record<number, (args: number[]) => any>} */
    const ofDevice = {
        [ADD_REF]: ()=>1, [RELEASE]: ()=>1,
        [DEVICE.CreateOffscreenPlainSurface]: ([width, height, format, pool, out])=>{
            const answer = device.CreateOffscreenPlainSurface(width, height, format, pool, made);
            answer === D3D_OK && put(out, [pointerOf(made.surface)]);
            return answer;
        },
        [DEVICE.CreateRenderTarget]: ([width, height, format, , , lockable, out])=>{
            const answer = device.CreateRenderTarget(width, height, format, lockable !== 0, made);
            answer === D3D_OK && put(out, [pointerOf(made.surface)]);
            return answer;
        },
        [DEVICE.GetRenderTargetData]: ([target, copy])=>device.GetRenderTargetData(
            objects.get(target), objects.get(copy)),
        [DEVICE.UpdateSurface]: ([source, rect, target, point])=>device.UpdateSurface(
            objects.get(source), rectAt(rect), objects.get(target), point === 0 ? null
                : { x: words.getInt32(point, true),
                    y: words.getInt32(point + 4, true) }),
        [DEVICE.StretchRect]: ([source, from, target, to, filter])=>(target === into && !byDevice
            ? REFUSED : device.StretchRect(objects.get(source), rectAt(from), objects.get(target),
                rectAt(to), filter)),
    };
    /** @type {Record<number, (surface: any, args: number[]) => any>} */
    const ofSurface = {
        [ADD_REF]: ()=>1, [RELEASE]: ()=>1,
        [SURFACE.GetDevice]: (_, [out])=>{
            put(out, [pointerOf(device)]);
            return D3D_OK;
        },
        [SURFACE.GetDesc]: (surface, [out])=>{
            /** @type {any} */
            const told = {};
            const answer = surface.GetDesc(told);
            const { desc } = told;
            put(out, [desc.Format, desc.Type, desc.Usage, desc.Pool, 0, 0, desc.Width,
                desc.Height]);
            return answer;
        },
        [SURFACE.LockRect]: async(surface, [out, rect, flags])=>{
            /** @type {any} */
            const locked = {};
            const answer = await surface.LockRect(locked, rectAt(rect), flags);
            answer === D3D_OK && put(out, [locked.Pitch, locked.pBits]);
            return answer;
        },
        [SURFACE.UnlockRect]: surface=>surface.UnlockRect(),
    };
    const nameOf = (/** @type {object} */ names, /** @type {number} */ slot)=>
        Object.entries(names).find(([, value])=>value === slot)?.[0] ?? String(slot);
    /** @type {any} */
    const host = { guest: guestOver(ram, words, here.writing), divergence: tell,
        heap: { allocate, free: ()=>true }, currentThread: ()=>undefined,
        callGuest: async(/** @type {{ entry: number, args: number[] }} */ { entry, args })=>{
            const slot = entry - CODE;
            const [at, ...rest] = args;
            const own = objects.get(at) === device;
            calls.push(nameOf(own ? DEVICE : SURFACE, slot));
            const method = own ? ofDevice[slot] : ofSurface[slot];
            if (!method)
            {
                throw new Error(`slot ${slot} of ${own ? 'the device' : 'a surface'} is not here`);
            }
            return own ? ofDevice[slot](rest) : ofSurface[slot](objects.get(at), rest);
        } };
    const loader = createTextureLoader(host);

    const shapes = plan.shapes.map(({ format, width, height, levels = 1, cube = false })=>{
        const code = /** @type {any} */ (D3DFMT)[format];
        if (cube)
        {
            ok(device.CreateCubeTexture(width, levels, TARGET_USAGE, code, D3DPOOL.DEFAULT, made));
            return made.cube ?? made.texture;
        }
        ok(levels > 1 ? device.CreateTexture(width, height, levels, TARGET_USAGE, code,
            D3DPOOL.DEFAULT, made) : device.CreateRenderTarget(width, height, code, false, made));
        return levels > 1 ? made.texture : made.surface;
    });
    const surfaceOf = (/** @type {{ shape: number, level: number, face: number }} */ end)=>{
        const { levels = 1, cube = false } = plan.shapes[end.shape];
        if (!cube && levels === 1)
        {
            return shapes[end.shape];
        }
        ok(cube ? shapes[end.shape].GetCubeMapSurface(end.face, end.level, made)
            : shapes[end.shape].GetSurfaceLevel(end.level, made));
        return made.surface;
    };
    for (const clear of plan.clears)
    {
        ok(device.SetRenderTarget(0, surfaceOf(clear)));
        const { left, top, right, bottom } = clear.rect;
        ok(device.Clear(1, [{ x1: left, y1: top, x2: right, y2: bottom }], 1, clear.colour, 1, 0));
    }
    const rectRoom = (/** @type {Rect | null} */ rect)=>{
        if (!rect)
        {
            return 0;
        }
        const at = allocate(16);
        put(at, [rect.left, rect.top, rect.right, rect.bottom]);
        return at;
    };
    /** @type {{ answer: number, calls: string[], bytes: number[] }[]} */
    const loads = [];
    for (const { from, to } of plan.copies)
    {
        calls.length = 0;
        const target = surfaceOf(to);
        into = pointerOf(target);
        const answer = await loader.loadSurface([into, 0, rectRoom(to.rect),
            pointerOf(surfaceOf(from)), 0, rectRoom(from.rect), 1, 0]);
        const during = calls.slice();
        /** @type {any} */
        const told = {};
        ok(target.GetDesc(told));
        const { desc } = told;
        ok(device.CreateOffscreenPlainSurface(desc.Width, desc.Height, desc.Format,
            D3DPOOL.SYSTEMMEM, made));
        const { surface } = made;
        ok(await device.GetRenderTargetData(target, surface));
        /** @type {any} */
        const locked = {};
        ok(await surface.LockRect(locked, null, 0x10));
        const row = desc.Width * ({ R5G6B5: 2, A16B16F: 8, A16B16G16R16F: 8 }[
            plan.shapes[to.shape].format] ?? 4);
        loads.push({ answer, calls: during, bytes: Array.from({ length: desc.Height }, (_, y)=>[
            ...ram.subarray(locked.pBits + y * locked.Pitch,
                locked.pBits + y * locked.Pitch + row)]).flat() });
        ok(surface.UnlockRect());
        surface.release();
    }
    await device.idle();
    parts.reverse().forEach(close=>close());
    return { loads, said };
}
