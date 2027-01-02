/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A queued command the core refuses is lost alone: what the GPU is given, and the state after it,
 * are those of the packet without it. Every command of the three versions, refused every way.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D7_COMMANDS } from '../d3d7/commands.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import * as D3D9_COMMANDS from '../d3d9/commands.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createHere } from './live/twin.fixture.mjs';

const [BUFFER, NONE, TRIANGLES, POSITION_COLOUR] = [7, 0xdead, 4, 0x42];
const SETS = /** @type {const} */ ([[7, D3D7_COMMANDS], [8, D3D8_COMMANDS], [9, D3D9_COMMANDS]]);
/** @typedef {{ words: number[], objects: number[] }} Call */

/** A device with a buffer, what it lost, and what it has at an end. @param {number} api */
function deviceOf(api){
    const gpu = createFakeDevice();
    /** @type {[any, string][]} */
    const lost = [];
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, comBindings: true,
            refused: (/** @type {any} */ call, /** @type {string} */ why)=>lost.push([call, why]) });
    api !== 9 && probe.openLegacy(api);
    probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, 1);
    probe.lock(BUFFER, 0, 96, 0).fill(1);
    probe.unlock(BUFFER);
    /** @param {Call[]} calls */
    const play = (...calls)=>{
        const words = Uint32Array.from(calls.flatMap(one=>one.words));
        probe.input.set(new Uint8Array(words.buffer));
        bound.clear();
        const objects = calls.flatMap(one=>one.objects);
        const result = probe.replay(words.byteLength, objects, undefined, api);
        probe.syncBindings((/** @type {Uint32Array} */ all, /** @type {number} */ head)=>{
            for (let at = head + 1; at < head + 1 + all[head] * 5; at += 5)
            {
                const [slot, index, of, ...values] = all.subarray(at, at + 5);
                bound.set(`${slot} ${of}`, [objects[index] ?? 0, ...values]);
            }
        }, objects);
        return result;
    };
    /** What the last packet left bound on the COM objects. @type {Map<string, number[]>} */
    const bound = new Map();
    const states = ()=>[
        ...Array.from({ length: 210 }, (_, id)=>probe.numericState(0, 0, id)),
        ...Array.from({ length: 16 * 14 }, (_, k)=>probe.numericState(1, k >> 4, k & 15)),
        ...Array.from({ length: 8 * 33 }, (_, k)=>probe.numericState(2, k & 7, k >> 3)),
        ...probe.constantValues(false, 'F', 0, 8), ...probe.constantValues(true, 'F', 0, 8)];
    /** Each call on the GPU, an object of its by name. @param {any} one @returns {any} */
    const plain = one=>ArrayBuffer.isView(one) ? [...new Uint8Array(one.buffer, one.byteOffset,
        one.byteLength)] : one?.id ?? (one && typeof one === 'object'
        ? Object.entries(one).map(([key, value])=>[key, plain(value)]) : one);
    const given = ()=>gpu.device.calls.map(plain);
    return { gpu, probe, lost, play, states, given, bound };
}
/** @param {typeof SETS[number][1]} set @param {string} name @param {number[]} args
 * @param {number[]} [objects] @returns {Call} */
const call = (set, name, args, objects = [])=>(
    { words: [set.commandSlot(name), 8 + args.length * 4, ...args], objects });
/** What a frame is before and after the command on trial. @param {number} api @param {any} set */
const around = (api, set)=>{
    const stream = { 7: null, 8: ()=>call(set, 'SetStreamSource', [0, 0, 16], [BUFFER]),
        9: ()=>call(set, 'SetStreamSource', [0, 0, 0, 16], [BUFFER]) }[api];
    const layout = { 7: null, 8: ()=>call(set, 'SetVertexShader', [POSITION_COLOUR]),
        9: ()=>call(set, 'SetFVF', [POSITION_COLOUR]) }[api];
    const draw = api === 7 ? call(set, 'DrawPrimitiveVB', [TRIANGLES, 0, 0, 3, 0], [BUFFER])
        : call(set, 'DrawPrimitive', [TRIANGLES, 0, 1]);
    return { before: [...layout ? [layout()] : [], ...stream ? [stream()] : [],
        call(set, 'SetRenderState', [22, 1]), draw], draw };
};

for (const [api, set] of SETS)
{
    test(`version ${api}: a command refused is lost alone, whichever it is`, ()=>{
        /** @type {string[]} */
        const never = [];
        for (const [name, entry] of Object.entries(/** @type {any} */ (set.COMMANDS)))
        {
            const objects = (entry.objects ?? []).map(()=>BUFFER);
            const good = Array(entry.args).fill(0);
            let refusals = 0;
            for (const bad of [call(set, name, good.slice(1), objects),
                call(set, name, [...good, 0], objects),
                call(set, name, good, objects.map(()=>NONE)),
                call(set, name, good.map(()=>0xffffffff), objects)])
            {
                const [one, without] = [deviceOf(api), deviceOf(api)];
                const { before, draw } = around(api, set);
                assert.equal(one.play(...before, bad, draw), before.length + 2, name);
                // A draw the core leaves out by itself (`drawn`) is counted, and held to the same.
                if (!one.lost.length && !(name.startsWith('Draw') && one.probe.stats.undrawn))
                {
                    continue;
                }
                refusals++;
                assert.deepEqual(one.lost.map(([slot])=>slot),
                    one.probe.stats.undrawn ? [] : [set.commandSlot(name)], name);
                without.play(...before, draw);
                assert.deepEqual([...one.bound].sort(), [...without.bound].sort(),
                    `${name}: what COM has bound`);
                assert.ok(api === 7 || one.bound.size > 1, 'something is bound');
                // And the packet after it.
                [one, without].forEach(({ play })=>play(draw));
                assert.deepEqual(one.given(), without.given(), `${name}: what the GPU is given`);
                assert.ok(one.given().length > 4, 'something is given');
                assert.deepEqual(one.states(), without.states(), `${name}: the state after`);
            }
            refusals || never.push(name);
        }
        assert.deepEqual(never, []);
    });
}

test('two refused in one packet are two losses, and the draws about them are made', ()=>{
    const { play, lost, probe } = deviceOf(9);
    const { before, draw } = around(9, D3D9_COMMANDS);
    const bad = call(D3D9_COMMANDS, 'SetTexture', [0, 0], [NONE]);
    assert.equal(play(bad, ...before, bad, draw), before.length + 3);
    assert.equal(lost.length, 2);
    assert.equal(probe.stats.draws, 2);
});

test('a packet of refusals alone is read once over, not once for each', { timeout: 20_000 }, ()=>{
    const { play, lost, probe } = deviceOf(9);
    const { before, draw } = around(9, D3D9_COMMANDS);
    const bad = call(D3D9_COMMANDS, 'SetFVF', []);
    // As many as the core's input holds, a device's whole ring.
    const many = (probe.input.byteLength >> 3) - 32;
    assert.ok(many > 200_000);
    const all = { words: Array(many).fill(bad.words).flat(), objects: [] };
    assert.equal(play(...before, all, draw), before.length + many + 1);
    assert.equal(lost.length, many);
    assert.equal(probe.stats.draws, 2);
});

test('an operation the GPU refuses is lost alone', ()=>{
    const { gpu, play, lost, probe } = deviceOf(9);
    const { before, draw } = around(9, D3D9_COMMANDS);
    const { createRenderPipeline } = gpu.device;
    gpu.device.createRenderPipeline = ()=>{
        throw new TypeError('no such pipeline');
    };
    assert.equal(play(...before), before.length);
    assert.deepEqual(lost, [['a draw', 'no such pipeline']]);
    gpu.device.createRenderPipeline = createRenderPipeline;
    play(draw);
    assert.equal(probe.stats.draws, 1);
});

test('an object that cannot be made loses the commands that name it', ()=>{
    const { probe, lost } = deviceOf(9);
    const { before, draw } = around(9, D3D9_COMMANDS);
    const calls = [...before, call(D3D9_COMMANDS, 'SetTexture', [0, 0], [1]), draw];
    const words = Uint32Array.from(calls.flatMap(one=>one.words));
    probe.input.set(new Uint8Array(words.buffer));
    assert.equal(probe.replay(words.byteLength, calls.flatMap(one=>one.objects),
        (/** @type {number} */ ref)=>{
            if (ref !== BUFFER)
            {
                throw new RangeError('no such format');
            }
            return ref;
        }), calls.length);
    assert.deepEqual(lost.map(([what])=>what),
        ['the making of an object', D3D9_COMMANDS.commandSlot('SetTexture')]);
    assert.equal(probe.stats.draws, 2);
});

test('a ring that is no ring stops: a length past its end, a slot of no command', ()=>{
    const { before } = around(9, D3D9_COMMANDS);
    for (const words of [[1, 4], [1, 4000], [255, 8]])
    {
        const { play, lost } = deviceOf(9);
        assert.throws(()=>play(...before, { words, objects: [] }), /D3D9 error -[12]/);
        assert.equal(lost.length, 0);
    }
});
