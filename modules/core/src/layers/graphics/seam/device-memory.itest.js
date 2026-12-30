/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 8, 9, 10 or 11 device took of the guest's heap goes back when its last reference
 * does: its block, its command ring, the pages its resources' blocks are carved from, and what was
 * bound to it. And nothing is written there after.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { machine as machine10 } from './d3d10-ring.itest.js';
import { D3D10_BIND, D3D10_CPU_ACCESS, D3D10_USAGE } from '../d3d10/constants.js';
import { D3D8, D3D9, HWND, OUT, SOFTWARE_VERTEXPROCESSING, machine, random, workerRun }
    from './guest-machine.itest.js';
import { rustTwin } from '../d3d9-core/live/twin.fixture.mjs';

const DEVICES = 24;
/** What a call that threw on the host answers (`machine`). */
const THREW = 0xffffffff;
/** The process's page of reference counts (`createCountCells`), whose words the next use. */
const COUNTS_PAGE = 4096;

/** @typedef {ReturnType<typeof machine>} Machine */
/** A device of the root, and its calls. @param {Machine} m @param {typeof D3D9} version */
function deviceOf(m, version){
    const made = m.run({ on: '#0', kind: 'root', method: 'CreateDevice', args: [0, 1, HWND,
        SOFTWARE_VERTEXPROCESSING, { words: version.presentParameters }, 'out'] });
    assert.equal(made.eax, 0, String(made.out));
    const device = String(made.out);
    /** @param {string} method @param {any[]} args */
    const call = (method, args)=>m.run({ on: device, kind: 'device', method, args });
    return { call,
        /** Each kind of resource, one: its kind and its pointer. */
        resources: ()=>Object.entries(version.creates).map(([kind, { method, args }])=>
            /** @type {const} */ ([kind, String(call(method,
                args.map(arg=>(arg === 'levels' ? 2 : arg))).out)])),
        release: ()=>call('Release', []).eax };
}

for (const { version, bits } of /** @type {const} */ ([{ version: D3D8, bits: 32 },
    { version: D3D9, bits: 32 }, { version: D3D9, bits: 64 }]))
{
    for (const { drawn, plays } of [{ drawn: 'drawn here', plays: null },
        { drawn: 'through a graphics worker', plays: undefined },
        ...version === D3D9 ? [{ drawn: 'by the Rust device', plays: rustTwin }] : []])
    {
        const where = `${version.library}, ${bits} bits, ${drawn}`;
        const start = async()=>machine(version, true, { gpu: true, bits, plays: plays ?? undefined,
            worker: plays === null ? null : await workerRun() });

        test(`${where}: devices let go in any order leave the heap where it was`, async()=>{
            const m = await start();
            /** @type {number[]} */
            const after = [];
            for (let seed = 0; seed < DEVICES; seed++)
            {
                const { below } = random(seed);
                const device = deviceOf(m, version);
                const resources = device.resources();
                const named = Object.fromEntries(resources);
                // Calls the ring holds yet, and what they bind, as the last references go.
                device.call('SetTexture', [0, named.texture]);
                device.call('SetStreamSource', version.setStream(0, named.vertices));
                if (below(2) === 0)
                {
                    device.call('Reset', [{ words: version.presentParameters }]);
                }
                device.call('SetTexture', [0, below(2) === 0 ? named.cube : 0]);
                const releases = [device.release, ...resources.map(([kind, on])=>()=>
                    m.run({ on, kind, method: 'Release', args: [] }).eax)]
                    .map(release=>({ release, at: below(1000) })).sort((a, b)=>a.at - b.at);
                releases.forEach(({ release })=>assert.notEqual(release(), THREW, `seed ${seed}`));
                after.push(m.heap.held());
            }
            assert.deepEqual(after.slice(1), after.slice(1).map(()=>after[0]), 'bytes held');
            assert.deepEqual([m.heap.writtenFreed(), m.gone], [[], []]);
        });

        test(`${where}: a device let go leaves another of its root drawing`, async()=>{
            const m = await start();
            const [first, second] = [deviceOf(m, version), deviceOf(m, version)];
            const [[, target]] = second.resources().filter(([kind])=>kind === 'vertices');
            const held = m.heap.held();
            assert.equal(first.release(), 0);
            assert.ok(m.heap.held() < held, 'the first gave its memory back');
            assert.equal(second.call('SetRenderState', [7, 0]).eax, 0);
            second.call('SetStreamSource', version.setStream(0, target));
            m.drain(0);
            assert.equal(second.call('GetRenderState', [7, 'out']).eax, 0);
            assert.equal(m.memory.readU32(OUT), 0, 'the state it set');
            assert.deepEqual([m.heap.writtenFreed(), m.gone], [[], []]);
        });
    }
}

for (const eleven of [false, true])
{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        for (const worker of [false, true])
        {
            test(`Direct3D ${eleven ? 11 : 10}, ${bits} bits, ${worker
                ? 'through a graphics worker' : 'drawn here'}: a device let go in any order leaves`
                + ' the heap where it was', async()=>{
                for (let seed = 0; seed < 4; seed++)
                {
                    const { below } = random(seed);
                    const m = await machine10(true, worker, { eleven, bits });
                    const [device, chain, context] = ['#0', '#1', eleven ? '#2' : '#0'];
                    /** The interface the bindings are made on. */
                    const binds = eleven ? 'context' : 'device';
                    const buffers = [D3D10_USAGE.DEFAULT, D3D10_USAGE.DYNAMIC].map(usage=>{
                        const made = m.run({ on: device, kind: eleven ? 'device11' : 'device',
                            method: 'CreateBuffer', args: [{ words: [256, usage,
                                D3D10_BIND.VERTEX_BUFFER, usage === D3D10_USAGE.DYNAMIC
                                    ? D3D10_CPU_ACCESS.WRITE : 0, 0,
                                ...eleven ? [0] : []] }, 0, 'out'] }, true);
                        assert.equal(made.eax, 0, String(made.out));
                        return String(made.out);
                    });
                    // In the ring as the last references go.
                    m.run({ on: context, kind: binds, method: 'IASetPrimitiveTopology',
                        args: [4] });
                    m.run({ on: context, kind: binds, method: 'IASetVertexBuffers', args: [0, 1,
                        { pointers: [buffers[below(2)]] }, { words: [16] }, { words: [0] }] });
                    [device, chain, ...eleven ? [context] : [], ...buffers]
                        .map(on=>({ on, at: below(1000) })).sort((a, b)=>a.at - b.at)
                        .forEach(({ on })=>m.run({ on, kind: on === chain ? 'chain' : 'buffer',
                            method: 'Release', args: [] }));
                    assert.equal(m.heap.held(), m.before + COUNTS_PAGE, `seed ${seed}: bytes held`);
                    assert.deepEqual(m.heap.writtenFreed(), []);
                }
            });
        }
    }
}
