/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run that is over is held by nothing: objects and lists shared by every device of a module, kept
 * to make no garbage, held a surface of the last game, and by it all of that game's memory, until
 * the next. Each part plays in this thread, the program's and the graphics worker's, in a run of
 * its own; the run's memory is to be collected once it has left.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { D3DCLEAR, D3DFMT, D3DPOOL, D3DPT, D3DSWAPEFFECT, D3D_OK } from '../d3d8/constants.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { runOver } from '../../../system/run-scratch.js';
import { connectGraphicsWorker } from './connect.js';
import { lendingOver } from './lending.fixture.js';
import { open, openedWorker, recording, settle } from './played-root.fixture.js';

const D3DFMT_INDEX16 = 101;

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');

/** What a call handed out, its answer D3D_OK. @param {(out: any) => number} call */
const given = call=>{
    /** @type {Record<string, any>} */
    const out = {};
    assert.equal(call(out), D3D_OK);
    return Object.values(out)[0];
};

/**
 * A program of every kind of object, each written through a lock of its own and drawn with.
 *
 * @param {any} device @param {boolean} nine
 */
async function program(device, nine){
    const texture = given(out=>device.CreateTexture(16, 16, 2, 0, D3DFMT.A8R8G8B8,
        D3DPOOL.MANAGED, out));
    const cube = given(out=>device.CreateCubeTexture(8, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED,
        out));
    const volume = given(out=>device.CreateVolumeTexture(8, 8, 2, 1, 0, D3DFMT.A8R8G8B8,
        D3DPOOL.MANAGED, out));
    const vertices = given(out=>device.CreateVertexBuffer(1024, 0, 0x042, D3DPOOL.MANAGED, out));
    const indices = given(out=>device.CreateIndexBuffer(64, 0, D3DFMT_INDEX16, D3DPOOL.MANAGED,
        out));
    const shader = nine ? given(out=>device.CreatePixelShader([0xffff0101, 0x0000ffff], out))
        : given(out=>device.CreatePixelShader([0xffff0101, 0x0000ffff], out));
    const surface = given(out=>texture.GetSurfaceLevel(0, out));
    /** @type {[() => number, () => any][]} */
    const locks = [
        [()=>texture.LockRect(0, {}, null, 0), ()=>texture.UnlockRect(0)],
        [()=>surface.LockRect({}, null, 0), ()=>surface.UnlockRect()],
        [()=>cube.LockCubeRect(0, 0, {}, null, 0), ()=>cube.UnlockCubeRect(0, 0)],
        [()=>volume.LockBox(0, {}, null, 0), ()=>volume.UnlockBox(0)],
        [()=>vertices.Lock(0, 0, {}, 0), ()=>vertices.Unlock()],
        [()=>indices.Lock(0, 0, {}, 0), ()=>indices.Unlock()]];
    for (const [lock, unlock] of locks)
    {
        assert.equal(lock(), D3D_OK, lock.toString());
        unlock();
    }
    // And one copied out of another, by its levels.
    const [from, to] = [D3DPOOL.SYSTEMMEM, D3DPOOL.DEFAULT].map(pool=>given(out=>
        device.CreateTexture(16, 16, 2, 0, D3DFMT.A8R8G8B8, pool, out)));
    assert.equal(device.UpdateTexture(from, to), D3D_OK);
    for (let frame = 0; frame < 4; frame++)
    {
        device.BeginScene();
        device.Clear(0, null, D3DCLEAR.TARGET, 0xff000000 + frame, 1, 0);
        nine ? device.SetFVF(0x042) : device.SetVertexShader(0x042);
        nine ? device.SetStreamSource(0, vertices, 0, 16) : device.SetStreamSource(0, vertices, 16);
        nine ? device.SetIndices(indices) : device.SetIndices(indices, 0);
        for (const each of [texture, cube, volume, to])
        {
            device.SetTexture(0, each);
            device.SetPixelShader(null);
            nine ? device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 0, 3, 0, 1)
                : device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 3, 0, 1);
        }
        device.SetPixelShader(shader);
        device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1);
        device.EndScene();
        await device.Present();
        await settle();
    }
}

/**
 * Plays a run from its memory to its end: what is left to hold on to of it.
 *
 * @param {(root: (api: 'd3d8' | 'd3d9', create: any) => any) => Promise<void>} play
 * @param {boolean} rust
 */
async function run(play, rust){
    const over = await lendingOver(4 << 20, 0x10000, 3);
    const gpu = createFakeDevice();
    Object.assign(gpu.device, {
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const { linking, served } = await openedWorker(gpu, undefined, over);
    linking.handlers.graphics.rust(rust);
    let next = 0x50000;
    const end = connectGraphicsWorker({ worker: /** @type {any} */ (new EventTarget()),
        link: { ...linking.bridge, handlers: {} }, device: /** @type {any} */ (null),
        presentTo: ()=>{}, run: over.run, sharedMemory: ()=>over.ram, framesAt: ()=>over.frames,
        ramInRun: ()=>true, holdPages: ()=>({ lend: -1 }) });
    try
    {
        await play((api, create)=>end.root(api, create, { ...recording(), guest: portOver(over.ram),
            allocate: (/** @type {number} */ bytes)=>{
                const at = next;
                next += (bytes + 0xff) & ~0xff;
                return at;
            } }, null));
        await settle();
    }
    finally
    {
        await end.dispose();
        await served.leave();
        await linking.close();
        open.delete(linking);
        runOver();
    }
    return new WeakRef(over.run.memory);
}

/** @param {WeakRef<object>} held */
async function collected(held){
    for (let turn = 0; turn < 8; turn++)
    {
        await new Promise(done=>{
            setImmediate(done);
        });
        gc();
    }
    return held.deref() === undefined;
}

test('a run nothing was drawn in is collected once it is over', async()=>{
    assert.ok(await collected(await run(async()=>{}, false)));
});

for (const [name, create, api] of /** @type {const} */ ([['8', createDirect3D8, 'd3d8'],
    ['9', createDirect3D9, 'd3d9']]))
{
    for (const rust of [false, true])
    {
        test(`a Direct3D ${name} game's memory is collected once its run is over, drawn in ${
            rust ? 'Rust' : 'JavaScript'}`, async()=>{
            assert.ok(await collected(await run(async root=>{
                const direct3D = root(api, create);
                const device = given(out=>direct3D.CreateDevice({ backBufferCount: 1,
                    swapEffect: D3DSWAPEFFECT.DISCARD, backBufferWidth: 8, backBufferHeight: 8,
                    backBufferFormat: D3DFMT.X8R8G8B8 }, out));
                await program(device, name === '9');
            }, rust)));
        });
    }
}

test('what a Direct3D 10 call of the ring named is held by no list of the next', async()=>{
    const named = (()=>{
        const view = { of: 'a run' };
        const slot = D3D10_COMMANDS.commandSlot('PSSetShaderResources');
        const record = new Uint8Array(Uint32Array.of(slot, 20, 0, 1, 16).buffer);
        /** @type {any[][]} */
        const seen = [];
        D3D10_COMMANDS.runCommands({ PSSetShaderResources: (/** @type {number} */ _first,
            /** @type {any[]} */ views)=>void seen.push([...views]) }, record,
        D3D10_COMMANDS.commandObjects(record, ()=>view), assert.fail);
        assert.equal(seen[0][0], view);
        return new WeakRef(view);
    })();
    runOver();
    assert.ok(await collected(named));
});
