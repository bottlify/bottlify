/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the setters a recording Direct3D 9 device leaves out of its rings
 * (`CommandEntry.knownFrom`, `left-out.js`): one program with every call a trap, where nothing
 * is left out, and with the guest code, its state set through the ring. Every call that needs
 * a value left out must answer the same bytes, and the device that draws must hold the same
 * state at the end - after a state block's Apply too, whose values the guest's own setters
 * then compare with.
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D9, D3DSBT_ALL, OUT, machine, random, workerRun } from './guest-machine.itest.js';

/** @typedef {[method: string, args: any[], read?: number]} Step  `read`: bytes it answers */

/** D3DRS_ALPHAREF, D3DRS_FILLMODE and D3DRS_FOGCOLOR; D3DTS_WORLD. */
const [ALPHAREF, FILLMODE, FOGCOLOR, WORLD] = [24, 8, 34, 256];
const floats = (/** @type {number[]} */ ...values)=>
    ({ words: [...new Uint32Array(Float32Array.from(values).buffer)] });
const many = (/** @type {number} */ count, /** @type {number} */ from)=>
    floats(...Array.from({ length: count }, (_, k)=>from + k));
/** D3DLIGHT9: a point light of its own colour and place. @param {number} from */
const light = from=>({ words: [1, ...many(25, from).words] });

/** A setter of every kind the ring leaves out, by `n`. @type {((n: number) => Step)[]} */
const SETTERS = [
    n=>['SetRenderState', [ALPHAREF, n & 0xff]],
    n=>['SetRenderState', [FOGCOLOR, n * 0x10101]],
    n=>['SetTransform', [WORLD, many(16, n)]],
    n=>['SetTransform', [2, many(16, n + 1)]],
    n=>['SetTextureStageState', [n % 8, 1, 2 + n % 5]],
    n=>['SetSamplerState', [n % 16, 5, 1 + n % 2]],
    n=>['SetSamplerState', [257 + n % 4, 5, 1 + n % 2]],
    n=>['SetMaterial', [many(17, n)]],
    n=>['SetLight', [n % 3, light(n)]],
    n=>['LightEnable', [n % 5, n & 1]],
    n=>['SetClipPlane', [n % 6, many(4, n)]],
    n=>['SetVertexShaderConstantF', [n % 200, many(8, n), 2]],
    n=>['SetVertexShaderConstantI', [n % 16, { words: [n, 2, 3, 4] }, 1]],
    n=>['SetVertexShaderConstantB', [n % 16, { words: [1] }, 1]],
    n=>['SetPixelShaderConstantF', [n % 200, many(8, n), 2]],
    n=>['SetPixelShaderConstantI', [n % 16, { words: [n, 6, 7, 8] }, 1]],
    n=>['SetPixelShaderConstantB', [n % 16, { words: [1] }, 1]],
];

/** What reads them back, each through the host where the block does not answer. @type {Step[]} */
const GETTERS = [
    ['GetRenderState', [ALPHAREF, 'out'], 4], ['GetRenderState', [FOGCOLOR, 'out'], 4],
    ['GetTransform', [WORLD, 'out'], 64], ['GetTransform', [2, 'out'], 64],
    ...Array.from({ length: 8 }, (_, k)=>/** @type {Step} */ (
        ['GetTextureStageState', [k, 1, 'out'], 4])),
    ...[0, 1, 15, 257, 260].map(k=>/** @type {Step} */ (['GetSamplerState', [k, 5, 'out'], 4])),
    ['GetMaterial', ['out'], 68], ...[0, 1, 2, 3, 4].flatMap(k=>/** @type {Step[]} */ ([
        ['GetLight', [k, 'out'], 104], ['GetLightEnable', [k, 'out'], 4]])),
    ...[0, 1, 2, 3, 4, 5].map(k=>/** @type {Step} */ (['GetClipPlane', [k, 'out'], 16])),
    ['GetVertexShaderConstantF', [0, 'out', 256], 4096],
    ['GetVertexShaderConstantI', [0, 'out', 16], 256],
    ['GetVertexShaderConstantB', [0, 'out', 16], 64],
    ['GetPixelShaderConstantF', [0, 'out', 224], 3584],
    ['GetPixelShaderConstantI', [0, 'out', 16], 256],
    ['GetPixelShaderConstantB', [0, 'out', 16], 64],
];

/**
 * A machine whose device records, with the device itself on both sides.
 *
 * @param {boolean} guestCode
 */
async function recorded(guestCode){
    /** @type {{ recording: any, drawing: any }} */
    const devices = { recording: null, drawing: null };
    const { root: rootOf } = D3D9;
    // The machine knows the version by its table, so its root is watched there while it is made.
    D3D9.root = caps=>{
        const root = rootOf(caps);
        const make = root.CreateDevice;
        root.CreateDevice = (/** @type {any[]} */ ...args)=>{
            const hr = make.apply(root, args);
            devices[/** @type {any} */ (caps).renderedElsewhere ? 'recording' : 'drawing']
                = args[1]?.device;
            return hr;
        };
        return root;
    };
    const worker = await workerRun();
    /** @type {ReturnType<typeof machine>} */
    let m;
    try
    {
        m = machine(D3D9, guestCode, { gpu: true, worker, caps: { maxUserClipPlanes: 6 } });
    }
    finally
    {
        D3D9.root = rootOf;
    }
    m.run({ on: '#0', kind: 'root', method: 'CreateDevice',
        args: [0, 1, 0x10044, 0x40, { words: D3D9.presentParameters }, 'out'] });
    /** @type {string[]} */
    const answers = [];
    /** @param {Step} step @param {string} [on] @param {string} [kind] */
    const run = ([method, args, read = 0], on = '#1', kind = 'device')=>{
        const answer = m.run({ on, kind, method, args });
        answers.push(`${method} ${answer.eax.toString(16)} ${
            read > 0 ? Buffer.from(m.memory.readBytes(OUT, read)).toString('hex') : ''}`);
        return answer;
    };
    return { m, run, answers, devices,
        /** What the device that draws holds, the ring played. */
        drawn: ()=>{
            m.drain(1);
            // A stage's states are made as it is first asked for: every one, set or not.
            for (const stage of [...Array(16).keys(), 257, 258, 259, 260])
            {
                devices.drawing.GetSamplerState(stage, 5, {});
            }
            return devices.drawing.stateValues();
        } };
}

/** @param {(r: Awaited<ReturnType<typeof recorded>>) => void} program @param {string} what */
async function same(program, what){
    const [plain, ringed] = [await recorded(false), await recorded(true)];
    for (const one of [plain, ringed])
    {
        program(one);
    }
    assert.deepEqual(ringed.answers, plain.answers, what);
    assert.deepEqual(ringed.drawn(), plain.drawn(), `${what}: the device that draws`);
    assert.deepEqual(ringed.m.gone, []);
    return ringed;
}

/** @param {{ run: (step: Step) => any }} r @param {number} n */
const setAll = (r, n)=>SETTERS.forEach((set, k)=>void r.run(set(n + k)));

test('setters through the ring reach the device that draws and are left out of the recording,'
    + ' but how triangles are filled', async()=>{
    const { devices, m } = await same(r=>{
        setAll(r, 40);
        r.run(['SetRenderState', [FILLMODE, 2]]);
    }, 'setters alone');
    m.drain(1);
    const { recording, drawing } = devices;
    /** @param {any} device @param {number} state */
    const held = (device, state)=>{
        const out = { value: -1 };
        device.GetRenderState(state, out);
        return out.value;
    };
    assert.deepEqual([held(recording, ALPHAREF), held(drawing, ALPHAREF)], [0, 40], 'left out');
    assert.equal(held(recording, FILLMODE), 2, 'played in its place');
    /** @type {any} */
    const read = {};
    recording.GetVertexShaderConstantF(0, 256, read);
    assert.ok(read.values.every((/** @type {number} */ value)=>value === 0));
    assert.notEqual(recording.GetLight(1, {}), 0, 'no light there');
});

for (const getter of GETTERS)
{
    test(`${getter[0]} ${typeof getter[1][0] === 'number' ? getter[1][0] : ''} answers what was`
        + ' set through the ring, and so does every getter after it', async()=>{
        await same(r=>{
            setAll(r, 60);
            r.run(getter);
            setAll(r, 81);
            GETTERS.forEach(one=>void r.run(one));
        }, getter[0]);
    });
}

/** The steps that need the values, but for the getters. @type {[string, Step[]][]} */
const OTHERS = [
    ['MultiplyTransform', [['MultiplyTransform', [WORLD, many(16, 3)]]]],
    // Refused for a colour operation there is none of.
    ['ValidateDevice', [['SetTextureStageState', [0, 1, 99]], ['ValidateDevice', ['out'], 4]]],
    ['Reset', [['Reset', [{ words: D3D9.presentParameters }]]]],
];
for (const [name, steps] of OTHERS)
{
    test(`${name} works on what was set through the ring`, async()=>{
        await same(r=>{
            setAll(r, 20);
            steps.forEach(step=>void r.run(step));
            GETTERS.forEach(one=>void r.run(one));
            setAll(r, 33);
            GETTERS.forEach(one=>void r.run(one));
        }, name);
    });
}

test('a value set again after a state block brought it back is not taken for the same',
    async()=>{
        const { m } = await same(r=>{
            r.run(['SetRenderState', [ALPHAREF, 5]]);
            r.run(['SetTransform', [WORLD, many(16, 5)]]);
            const block = /** @type {string} */ (r.run(['CreateStateBlock',
                [D3DSBT_ALL, 'out']]).out);
            for (const ref of [0, 5, 7])
            {
                r.run(['SetRenderState', [ALPHAREF, 7]]);
                r.run(['SetTransform', [WORLD, many(16, 7)]]);
                r.run(['Apply', []], block, 'block');
                // Played: the guest compares with what the host then wrote in its block.
                r.m.drain(1);
                // Were the block's value here the one from before the ring's, this would be
                // the same as what the guest then holds, and reach nobody.
                r.run(['SetRenderState', [ALPHAREF, ref]]);
                r.answers.push(String(r.drawn().renderStates.get(ALPHAREF)));
                r.run(['Capture', []], block, 'block');
            }
        }, 'after an Apply');
        assert.equal(m.pending(), 0);
    });

test('seeded programs of setters, getters, state blocks and Resets answer the same, whichever'
    + ' call needs a value first', async()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        const { below } = random(seed);
        /** @type {((r: Awaited<ReturnType<typeof recorded>>, blocks: string[]) => void)[]} */
        const program = [];
        const setter = ()=>{
            const set = SETTERS[below(SETTERS.length)](below(250));
            program.push(r=>void r.run(set));
        };
        for (let k = below(30); k >= 0; k--)
        {
            setter();
        }
        for (let k = 0; k < 30; k++)
        {
            const roll = below(20);
            const getter = GETTERS[below(GETTERS.length)];
            const at = below(8);
            program.push(roll < 12 ? r=>void r.run(SETTERS[(at + k) % SETTERS.length](k + at))
                : roll < 15 ? r=>void r.run(getter)
                    : roll < 16 ? (r, blocks)=>{
                        blocks.push(/** @type {string} */ (r.run(['CreateStateBlock',
                            [1 + at % 3, 'out']]).out));
                    } : roll < 17 ? (r, blocks)=>{
                        r.run(['BeginStateBlock', []]);
                        setAll(r, k);
                        blocks.push(/** @type {string} */ (r.run(['EndStateBlock', ['out']]).out));
                    } : (r, blocks)=>{
                        const block = blocks[at % Math.max(1, blocks.length)];
                        block && r.run([roll < 19 ? 'Apply' : 'Capture', []], block, 'block');
                    });
        }
        await same(r=>{
            /** @type {string[]} */
            const blocks = [];
            program.forEach(step=>step(r, blocks));
            GETTERS.forEach(one=>void r.run(one));
        }, `seed ${seed}`);
    }
});
