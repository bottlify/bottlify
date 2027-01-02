/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Resources the program let go of while the device binds them, ended by the call that unbinds
 * them, as a gate: seeded programs release buffers, textures and targets bound, some of them
 * locked, and unbind them by calls the host makes and by the ring's, a Reset among them, the
 * device drawing here and in a graphics worker. An end in the middle of a call is a record inside
 * a record there: Crysis stopped so at the first level it loaded. What is held to: no call
 * throws, every record of a batch ends where the next begins (the replay reads them all), every
 * resource let go of is gone, and the device draws on.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    D3D8, D3D9, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, HWND, OUT, HARDWARE_VERTEXPROCESSING, machine,
    random, workerRun,
} from './guest-machine.itest.js';
import { rustTwin } from '../d3d9-core/live/twin.fixture.mjs';

/** @typedef {import('./guest-machine.itest.js').Call} Call */

const DEVICE = '#1';
const D3DUSAGE_DYNAMIC = 0x208;
const D3DLOCK_NOOVERWRITE = 0x1000;
const D3DLOCK_DISCARD = 0x2000;
/** Position and colour. */
const FVF = 0x42;
/** The setters the host makes in half the programs, and the ring in the others. */
const SETTERS = ['SetStreamSource', 'SetIndices', 'SetTexture', 'SetRenderTarget',
    'SetDepthStencilSurface', 'DrawPrimitive'];

/**
 * @param {import('./guest-machine.itest.js').Version} version @param {number} seed
 * @param {Awaited<ReturnType<typeof workerRun>> | null} worker
 * @param {((services: any) => any) | undefined} plays  the twin, where not the version's own
 */
async function program(version, seed, worker, plays){
    const { below, pick } = random(seed);
    const nine = version === D3D9;
    /** @type {any} */
    let device = null;
    const m = machine(version, true, { gpu: true, worker, plays, traps: seed % 2 ? SETTERS : [],
        onDevice: made=>{
            device = made;
        } });
    /** @param {string} on @param {string} kind @param {string} method @param {Call['args']} [args] */
    const call = (on, kind, method, args = [])=>{
        const answer = m.run({ on, kind, method, args });
        assert.ok(answer.out === null || answer.out === 'untouched'
            || /^#\d+$/.test(String(answer.out)) || typeof answer.out === 'number',
        `seed ${seed}, ${kind}.${method}: ${answer.out}`);
        return answer;
    };
    /** @param {string} on @param {string} kind @param {string} method @param {Call['args']} [args] */
    const ok = (on, kind, method, args)=>{
        const answer = call(on, kind, method, args);
        assert.equal(answer.eax, 0, `seed ${seed}, ${kind}.${method}`);
        return /** @type {string} */ (answer.out);
    };
    /** @param {string} method @param {Call['args']} args */
    const made = (method, args)=>ok(DEVICE, 'device', method, [...args, 'out', ...nine ? [0] : []]);
    ok('#0', 'root', 'CreateDevice', [0, 1, HWND, HARDWARE_VERTEXPROCESSING,
        { words: version.presentParameters }, 'out']);
    /** The device's own target, the program's reference to it taken anew after a Reset. */
    let back = '';
    const begin = ()=>{
        back = ok(DEVICE, 'device', 'GetRenderTarget', version.getRenderTarget);
        ok(DEVICE, 'device', 'BeginScene');
        ok(DEVICE, 'device', nine ? 'SetFVF' : 'SetVertexShader', [FVF]);
    };
    begin();
    /** Let go of, to be gone once nothing binds them. @type {Set<string>} */
    const ended = new Set();
    /** @type {string[]} */
    const held = [];
    const steps = {
        buffer(){
            const vertices = below(3) > 0;
            const buffer = vertices ? made('CreateVertexBuffer', [96, D3DUSAGE_DYNAMIC, FVF, 0])
                : made('CreateIndexBuffer', [96, D3DUSAGE_DYNAMIC, 101, 0]);
            const kind = vertices ? 'vertices' : 'indices';
            ok(buffer, kind, 'Lock', [0, 0, 'out3', pick([D3DLOCK_DISCARD, D3DLOCK_NOOVERWRITE])]);
            m.memory.writeBytes(m.memory.readU32(OUT + 2 * m.word), new Uint8Array(96).fill(seed));
            // One left locked: every call the host makes looks at it.
            below(3) === 0 || ok(buffer, kind, 'Unlock');
            ok(DEVICE, 'device', vertices ? 'SetStreamSource' : 'SetIndices', vertices
                ? version.setStream(below(2), buffer) : version.setIndices(buffer));
            ended.add(buffer);
            below(4) === 0 ? held.push(buffer) : assert.equal(call(buffer, kind, 'Release').eax, 0);
        },
        texture(){
            const texture = made('CreateTexture', [8, 8, 2, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED]);
            const level = ok(texture, 'texture', 'GetSurfaceLevel', [below(2), 'out']);
            ok(DEVICE, 'device', 'SetTexture', [below(2), texture]);
            ended.add(texture);
            const both = [[texture, 'texture'], [level, 'level']];
            below(2) === 0 || both.reverse();
            both.forEach(([one, kind])=>call(one, kind, 'Release'));
        },
        target(){
            const target = made('CreateRenderTarget', nine ? [64, 64, D3DFMT_A8R8G8B8, 0, 0, 0]
                : [64, 64, D3DFMT_A8R8G8B8, 0, 0]);
            ok(DEVICE, 'device', 'SetRenderTarget', nine ? [0, target] : [target, 0]);
            ended.add(target);
            call(target, 'target', 'Release');
        },
        unbind(){
            ok(DEVICE, 'device', 'SetStreamSource', version.setStream(below(2), 0));
            ok(DEVICE, 'device', 'SetIndices', version.setIndices(0));
            ok(DEVICE, 'device', 'SetTexture', [below(2), 0]);
            ok(DEVICE, 'device', 'SetRenderTarget', nine ? [0, back] : [back, 0]);
        },
        // Refused while the program holds a resource of the default pool; those it let go of
        // bound go in it.
        reset(){
            held.splice(0).forEach(buffer=>call(buffer, 'vertices', 'Release'));
            ok(DEVICE, 'device', 'EndScene');
            call(back, 'target', 'Release');
            ok(DEVICE, 'device', 'Reset', [{ words: version.presentParameters }]);
            begin();
        },
        draw: ()=>void call(DEVICE, 'device', 'DrawPrimitive', [4, 0, 1]),
        host: ()=>void call(DEVICE, 'device', 'ValidateDevice', ['out3']),
        async present(){
            ok(DEVICE, 'device', 'EndScene');
            ok(DEVICE, 'device', 'Present', [0, 0, 0, 0]);
            await device.idle();
            ok(DEVICE, 'device', 'BeginScene');
        },
    };
    for (let step = 0; step < 120; step++)
    {
        await pick([steps.buffer, steps.buffer, steps.texture, steps.target, steps.unbind,
            steps.draw, steps.draw, steps.host, steps.present, steps.reset])();
    }
    for (let stage = 0; stage < 2; stage++)
    {
        ok(DEVICE, 'device', 'SetStreamSource', version.setStream(stage, 0));
        ok(DEVICE, 'device', 'SetTexture', [stage, 0]);
    }
    ok(DEVICE, 'device', 'SetIndices', version.setIndices(0));
    ok(DEVICE, 'device', 'SetRenderTarget', nine ? [0, back] : [back, 0]);
    held.splice(0).forEach(buffer=>call(buffer, 'vertices', 'Release'));
    await steps.present();
    call(DEVICE, 'device', 'AddRef');
    call(DEVICE, 'device', 'Release');
    const gone = new Set(m.ended());
    assert.deepEqual([...ended].filter(one=>!gone.has(one)), [], `seed ${seed}: let go of`);
    assert.deepEqual(m.gone, [], `seed ${seed}: no record names what the host let go of`);
    assert.deepEqual(m.gpu?.errors, [], `seed ${seed}`);
    // And the device's own end, with what it binds then.
    steps.buffer();
    steps.texture();
    held.splice(0).forEach(buffer=>call(buffer, 'vertices', 'Release'));
    call(back, 'target', 'Release');
    assert.equal(call(DEVICE, 'device', 'Release').eax, 0, `seed ${seed}: the device's last`);
    call('#0', 'root', 'Release');
    assert.deepEqual(m.gpu?.errors, [], `seed ${seed}, over`);
}

for (const [name, version] of /** @type {[string, typeof D3D9][]} */ ([['8', D3D8], ['9', D3D9]]))
{
    for (const drawn of ['here', 'by a graphics worker',
        ...version === D3D9 ? ['by the Rust device'] : []])
    {
        test(`Direct3D ${name}: what goes by an unbinding ends after that call, drawn ${
            drawn}`, { timeout: 120_000 }, async()=>{
            for (let seed = 1; seed <= 12; seed++)
            {
                await program(version, seed, drawn === 'here' ? null : await workerRun(),
                    drawn === 'by the Rust device' ? rustTwin : undefined);
            }
        });
    }
}
