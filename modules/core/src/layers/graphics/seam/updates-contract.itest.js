/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * UpdateTexture of Direct3D 9 made a record of the command ring, as a gate: what a draw samples is
 * what the source held as the program asked for the update, whatever it did with the source since.
 * A seeded program sends textures of system memory into ones of the default pool and draws from
 * those. Between them it locks the source's levels, through the texture and a level's surface,
 * whole and in part, for reading too; marks rectangles of it dirty; sends it twice; sends it while
 * a level is locked; asks for a device context of it; lets go of it and has another made; lets go
 * of the targets and resets the device; loses it and goes on until it is reset; and asks the host
 * of other things, the ring played between turns now and then. Updates a device refuses are among
 * them: of another shape or format, the two the wrong way round, a cube's.
 *
 * Every answer, and the texels and vertices each draw of the Rust device reads, are compared: the
 * guest code against every call a trap, and that against the JavaScript device.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
// reference: the device in JavaScript, which the one in Rust is compared with.
import { D3D9, D3DFMT_A8R8G8B8, D3DFMT_X8R8G8B8, HWND, OUT, SOFTWARE_VERTEXPROCESSING, machine,
    random, workerRun } from './guest-machine.itest.js';
import { gpuReads, idle } from './frames-contract.itest.js';
import { bytesDrawn, rustTwin } from '../d3d9-core/live/twin.fixture.mjs';

/** @typedef {import('./guest-machine.itest.js').Call} Call */

const SIDE = 16;
const LEVELS = 2;
const [POOL_DEFAULT, POOL_SYSTEM] = [0, 2];
const READONLY = 0x10;
const NO_DIRTY_UPDATE = 0x8000;
const LIGHTING = 137;
const TRIANGLES = 4;
/** Position, already transformed, and a texture coordinate. */
const FVF = 0x104;
const STRIDE = 24;
const float = (/** @type {number} */ value)=>new Uint32Array(new Float32Array([value]).buffer)[0];
const VERTICES = [[0, 0, 0, 0], [32, 0, 1, 0], [0, 32, 0, 1]].flatMap(([x, y, u, v])=>
    [x, y, 0.5, 1, u, v].map(float));

/**
 * @typedef {{ kind: 'write', source: number, level: number, surface: boolean,
 *     rect: number[] | null, flags: number, fill: number }
 *     | { kind: 'hold', source: number, level: number, fill: number }
 *     | { kind: 'mark', source: number, rect: number[] | null }
 *     | { kind: 'update', from: string, to: string }
 *     | { kind: 'draw', target: number }
 *     | { kind: 'context' | 'renew', source: number }
 *     | { kind: 'reset' | 'lose' | 'host' | 'present' | 'turns' }} Step
 */

/** What an update names: its sources and targets by place, and those a device refuses. */
const NAMED = ['source 0', 'source 1', 'target 0', 'target 1', 'small', 'plain', 'cube'];

/** @param {number} seed @param {number} steps @returns {Step[]} */
function generate(seed, steps){
    const { below, pick } = random(seed);
    const rect = (/** @type {number} */ side)=>{
        const [left, top] = [below(side), below(side)];
        return [left, top, left + 1 + below(side - left), top + 1 + below(side - top)];
    };
    return Array.from({ length: steps }, ()=>{
        const roll = below(100);
        const source = below(2);
        if (roll < 30)
        {
            const level = below(LEVELS);
            return { kind: 'write', source, level, surface: below(3) === 0,
                rect: below(2) === 0 ? null : rect(SIDE >> level),
                flags: pick([0, 0, 0, 0, READONLY, NO_DIRTY_UPDATE]), fill: below(256) };
        }
        if (roll < 52)
        {
            return { kind: 'update', from: `source ${source}`, to: `target ${below(2)}` };
        }
        if (roll < 55)
        {
            return { kind: 'update', from: pick(NAMED), to: pick(NAMED) };
        }
        return roll < 76 ? { kind: 'draw', target: below(2) }
            : roll < 82 ? { kind: 'mark', source, rect: below(4) === 0 ? null : rect(SIDE) }
                : roll < 85 ? { kind: 'hold', source, level: below(LEVELS), fill: below(256) }
                    : roll < 87 ? { kind: 'context', source }
                        : roll < 90 ? { kind: 'renew', source }
                            : { kind: roll < 91 ? 'reset' : roll < 92 ? 'lose' : roll < 94 ? 'host'
                                : roll < 97 ? 'turns' : 'present' };
    });
}

/**
 * @param {Step[]} steps @param {boolean} guestCode @param {((services: any) => any)} [plays]
 * @param {32 | 64} [bits]
 */
async function play(steps, guestCode, plays, bits = 32){
    const m = machine(D3D9, guestCode, { gpu: true, worker: await workerRun(), plays, bits });
    const gpu = gpuReads(m.gpu);
    // The window after the first seven words is a pointer, at a whole eight where it is one.
    const presented = bits === 32 ? D3D9.presentParameters : [...D3D9.presentParameters.slice(0, 7),
        0, D3D9.presentParameters[7], 0, ...D3D9.presentParameters.slice(8)];
    let isLost = false;
    let resets = 0;
    /** @type {string[]} */
    const answers = [];
    let inGuest = 0;
    let lost = 0;
    const run = (/** @type {Call} */ call)=>{
        const answer = m.run(call);
        answers.push(`${call.method} ${answer.eax.toString(16)}`);
        inGuest += call.method === 'UpdateTexture' && answer.traps.length === 0 ? 1 : 0;
        return answer;
    };
    const device = (/** @type {string} */ method, /** @type {any[]} */ args = [])=>
        run({ on: '#1', kind: 'device', method, args });
    /** @type {Record<string, string>} */
    const held = {};
    /** @param {string} name @param {number} side @param {number} format @param {number} pool */
    const texture = (name, side, format, pool)=>{
        held[name] = /** @type {string} */ (device('CreateTexture',
            [side, side, LEVELS, 0, format, pool, 'out', 0]).out);
    };
    const release = (/** @type {string} */ name, kind = 'texture')=>
        run({ on: held[name], kind, method: 'Release', args: [] });
    const onTexture = (/** @type {string} */ on, /** @type {string} */ method,
        /** @type {any[]} */ args)=>run({ on, kind: 'texture', method, args });

    /** Bytes through what a lock handed back: a function of the fill and the place.
     * @param {number} width @param {number} height @param {number} fill */
    const through = (width, height, fill)=>{
        const pitch = m.memory.readU32(OUT);
        const bits_ = m.memory.readU32(OUT + m.word);
        for (let row = 0; row < height; row++)
        {
            m.memory.writeBytes(bits_ + row * pitch, Uint8Array.from({ length: width * 4 },
                (unused, i)=>(fill + row * 31 + i * 5) & 0xff));
        }
    };
    const sources = (/** @type {number} */ k)=>texture(`source ${k}`, SIDE, D3DFMT_A8R8G8B8,
        POOL_SYSTEM);
    const filled = (/** @type {number} */ k)=>{
        for (let level = 0; level < LEVELS; level++)
        {
            onTexture(held[`source ${k}`], 'LockRect', [level, 'out', 0, 0]);
            through(SIDE >> level, SIDE >> level, 17 * k + level);
            onTexture(held[`source ${k}`], 'UnlockRect', [level]);
        }
    };
    const targets = ()=>{
        for (const k of [0, 1])
        {
            texture(`target ${k}`, SIDE, D3DFMT_A8R8G8B8, POOL_DEFAULT);
        }
        device('SetRenderState', [LIGHTING, 0]);
        device('SetFVF', [FVF]);
        device('BeginScene');
    };
    const draw = (/** @type {number} */ k)=>{
        device('SetTexture', [0, held[`target ${k}`]]);
        device('DrawPrimitiveUP', [TRIANGLES, 1, { words: VERTICES }, STRIDE]);
    };
    const reset = ()=>{
        device('SetTexture', [0, 0]);
        device('EndScene');
        release('target 0');
        release('target 1');
        resets += device('Reset', [{ words: presented }]).eax === 0 ? 1 : 0;
        isLost = false;
        targets();
    };
    run({ on: '#0', kind: 'root', method: 'CreateDevice', args: [0, 1, HWND,
        SOFTWARE_VERTEXPROCESSING, { words: presented }, 'out'] });
    targets();
    [0, 1].forEach(k=>{
        sources(k);
        filled(k);
    });
    texture('small', SIDE / 2, D3DFMT_A8R8G8B8, POOL_SYSTEM);
    texture('plain', SIDE, D3DFMT_X8R8G8B8, POOL_SYSTEM);
    held.cube = /** @type {string} */ (device('CreateCubeTexture',
        [SIDE, LEVELS, 0, D3DFMT_A8R8G8B8, POOL_SYSTEM, 'out', 0]).out);
    for (const step of steps)
    {
        if (step.kind === 'write')
        {
            const { level, rect, flags, fill } = step;
            const on = held[`source ${step.source}`];
            const area = rect === null ? 0 : { words: rect };
            const [width, height] = rect === null ? [SIDE >> level, SIDE >> level]
                : [rect[2] - rect[0], rect[3] - rect[1]];
            const surface = step.surface ? /** @type {string} */ (onTexture(on,
                'GetSurfaceLevel', [level, 'out']).out) : null;
            const locked = surface === null
                ? onTexture(on, 'LockRect', [level, 'out', area, flags])
                : run({ on: surface, kind: 'level', method: 'LockRect',
                    args: ['out', area, flags] });
            if (locked.eax === 0 && flags !== READONLY)
            {
                through(width, height, fill);
            }
            if (surface === null)
            {
                onTexture(on, 'UnlockRect', [level]);
                continue;
            }
            run({ on: surface, kind: 'level', method: 'UnlockRect', args: [] });
            run({ on: surface, kind: 'level', method: 'Release', args: [] });
        }
        else if (step.kind === 'hold')
        {
            // An update asked for under the lock, which the program writes through after it.
            const on = held[`source ${step.source}`];
            const locked = onTexture(on, 'LockRect', [step.level, 'out', 0, 0]);
            const bits_ = m.memory.readU32(OUT + m.word);
            device('UpdateTexture', [on, held['target 0']]);
            locked.eax === 0 && m.memory.writeBytes(bits_, Uint8Array.of(step.fill));
            onTexture(on, 'UnlockRect', [step.level]);
        }
        else if (step.kind === 'mark')
        {
            onTexture(held[`source ${step.source}`], 'AddDirtyRect',
                [step.rect === null ? 0 : { words: step.rect }]);
        }
        else if (step.kind === 'update')
        {
            device('UpdateTexture', [held[step.from], held[step.to]]);
        }
        else if (step.kind === 'draw')
        {
            draw(step.target);
        }
        else if (step.kind === 'context')
        {
            const surface = /** @type {string} */ (onTexture(held[`source ${step.source}`],
                'GetSurfaceLevel', [0, 'out']).out);
            run({ on: surface, kind: 'level', method: 'GetDC', args: ['out'] });
            run({ on: surface, kind: 'level', method: 'ReleaseDC',
                args: [m.memory.readU32(OUT)] });
            run({ on: surface, kind: 'level', method: 'Release', args: [] });
        }
        else if (step.kind === 'renew')
        {
            release(`source ${step.source}`);
            sources(step.source);
            filled(step.source);
        }
        else if (step.kind === 'reset')
        {
            reset();
        }
        else if (step.kind === 'lose')
        {
            // Updates wait in the ring as it goes, and are asked for after it.
            device('UpdateTexture', [held['source 0'], held['target 0']]);
            m.lose();
            isLost = true;
            lost++;
            device('TestCooperativeLevel');
            device('UpdateTexture', [held['source 1'], held['target 1']]);
        }
        else if (step.kind === 'host')
        {
            device('GetRasterStatus', [0, 'out']);
        }
        else if (step.kind === 'turns')
        {
            m.drain(1);
        }
        else
        {
            device('EndScene');
            device('Present', [0, 0, 0, 0]);
            device('BeginScene');
        }
    }
    // A frame of a lost device is shown to nobody, and need not be drawn.
    isLost && reset();
    draw(0);
    draw(1);
    device('EndScene');
    device('Present', [0, 0, 0, 0]);
    await idle(m.gpu);
    return { answers, gpu, inGuest, lost, resets, gone: m.gone };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`an update in the ring carries what its source held as it was asked for, ${bits} bits`,
        { timeout: 300_000 }, async()=>{
            let [drawn, asked, inGuest, lost, resets] = [0, 0, 0, 0, 0];
            for (let seed = 1; seed <= 40; seed++)
            {
                const steps = generate(seed, 120);
                const guest = await play(steps, true, rustTwin, bits);
                const traps = await play(steps, false, rustTwin, bits);
                const js = await play(steps, false, undefined, bits);
                assert.deepEqual(guest.answers, traps.answers, `seed ${seed}: the answers`);
                for (const [one, other, what] of /** @type {const} */ ([
                    [guest, traps, 'the guest code'], [traps, js, 'the Rust device']]))
                {
                    const [read, expected] = bytesDrawn(one.gpu, other.gpu);
                    assert.deepEqual(read, expected, `seed ${seed}: ${what}`);
                    drawn += expected.length;
                }
                assert.deepEqual(guest.gone, [], `seed ${seed}`);
                asked += guest.answers.filter(one=>one === 'UpdateTexture 0').length;
                inGuest += guest.inGuest;
                lost += guest.lost;
                resets += guest.resets;
            }
            assert.ok(drawn > 1500, `${drawn} draws compared`);
            assert.ok(lost > 20 && resets > 40, `lost ${lost} times, ${resets} resets`);
            assert.ok(inGuest > asked / 2, `${inGuest} of ${asked} updates in the guest`);
        });
}
