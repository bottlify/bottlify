/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The values a recording device left out, asked of a device that draws a while later, as the
 * graphics worker does: the call that needs them waits, another made meanwhile waits with it,
 * and a ring another thread had played in between is not written over by older values.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { commandSlot } from '../d3d9/commands.js';
import { D3DFMT, D3DSWAPEFFECT } from '../d3d9/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { createReceiver, createSender } from '../remote/channel.js';
import { playedDirect3D, recordedDirect3D } from '../remote/direct3d.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { placeRings } from '../remote/ring.js';
import { createLeftOut, leftOutLine, leftOutTally } from './left-out.js';

const ALPHAREF = 24;

/**
 * A device recording for one that plays when told to (`take`).
 *
 * @param {import('node:test').TestContext} t
 */
async function recording(t){
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    let heap = 0x10000;
    const services = { ...deviceRooms(), guest: shared.guest,
        allocate: (/** @type {number} */ bytes)=>{
            const at = heap;
            heap += (bytes + 0xfff) & ~0xfff;
            return at;
        } };
    const rings = placeRings(shared.run);
    const receiver = createReceiver({ rings, run: shared.run, played: playedDirect3D(
        createDirect3D9, { ...services, borrower: shared.borrower,
            writeBack: shared.raw.setBytes }) });
    const sender = createSender({ rings, run: shared.run, lending: shared.lent,
        whileFull: ()=>receiver.take() });
    const root = recordedDirect3D(createDirect3D9, { ...services, holdPages: shared.holdPages,
        watchWrites: shared.watchWrites }, sender);
    /** @type {any} */
    const made = {};
    assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: D3DFMT.X8R8G8B8 }, made), 0);
    const { device } = made;
    t.after(()=>{
        sender.close();
        receiver.close();
        shared.borrower.close();
    });
    return { device,
        take: ()=>{
            sender.flush();
            receiver.take();
        },
        /** A ring's run that sets the reference. @param {number} value */
        ring: value=>device.commands(new Uint8Array(Uint32Array.of(
            commandSlot('SetRenderState'), 16, ALPHAREF, value).buffer), []) };
}

/** @param {any} device */
const reference = device=>{
    const out = { value: -1 };
    device.GetRenderState(ALPHAREF, out);
    return out.value;
};

test('a call that needs values left out waits for them, and one made meanwhile waits with it',
    async t=>{
        const { device, take, ring } = await recording(t);
        const tally = leftOutTally();
        const { GetRenderState, CreateStateBlock, Reset, Present } = createLeftOut(tally)
            .withValues({ GetRenderState: reference, CreateStateBlock: reference, Reset: reference,
                Present: reference },
            { GetRenderState: true, CreateStateBlock: true, Reset: one=>one.extended === true });
        ring(9);
        assert.equal(Present(device, []), 0, 'left out, and no call that needs it');
        assert.equal(Reset(device, []), 0, 'nor one that needs it for another device');
        assert.equal(leftOutLine(tally), '0 recording, 0 played whole');
        const first = GetRenderState(device, []);
        const second = CreateStateBlock(device, []);
        assert.ok(first instanceof Promise && second instanceof Promise);
        take();
        assert.deepEqual(await Promise.all([first, second]), [9, 9]);
        ring(11);
        assert.equal(GetRenderState(device, []), 11, 'played whole from then on: nothing asked');
        assert.equal(leftOutLine(tally), '0 recording, 1 played whole (GetRenderState 1)');
    });

test('a ring played while the values are on their way is not written over by them', async t=>{
    const { device, take, ring } = await recording(t);
    const { GetRenderState } = createLeftOut(leftOutTally())
        .withValues({ GetRenderState: reference }, { GetRenderState: true });
    ring(9);
    const answer = GetRenderState(device, []);
    ring(12);
    // The values of before the ring come, and are asked again.
    for (let turn = 0; turn < 4; turn++)
    {
        take();
        await new Promise(resolve=>setImmediate(resolve));
    }
    assert.equal(await answer, 12);
});

test('a device that left nothing out is asked for nothing, and values not answered are a loss',
    async t=>{
        const { device } = await recording(t);
        const { GetRenderState } = createLeftOut(leftOutTally())
            .withValues({ GetRenderState: reference }, { GetRenderState: true });
        assert.equal(GetRenderState(device, []), 0);
        /** @type {string[]} */
        const said = [];
        const lost = createLeftOut(leftOutTally(), (_api, detail, severity)=>
            void said.push(`${severity}: ${detail}`)).withValues({ GetLight: ()=>7 },
            { GetLight: true });
        assert.equal(lost.GetLight({ playWhole: ()=>'behind', stateValues: ()=>null }, []), 7);
        assert.match(said.join(), /^loss: GetLight needs state the graphics worker did not answer/);
    });
