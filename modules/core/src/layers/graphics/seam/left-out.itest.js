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
import { IDIRECT3DDEVICE9EX_SLOTS } from '../d3d9/interfaces.js';
import { D3D9, D3DSBT_ALL, OUT, machine, random, workerRun } from './guest-machine.itest.js';

/** @typedef {[method: string, args: any[], read?: number]} Step  `read`: bytes it answers */

/** D3DRS_ALPHAREF, D3DRS_FILLMODE and D3DRS_FOGCOLOR; D3DTS_WORLD. */
const [ALPHAREF, FILLMODE, FOGCOLOR, WORLD] = [24, 8, 34, 256];
// An Ex device's own methods follow the plain one's in its table.
D3D9.slots.device = [...D3D9.slots.device, ...IDIRECT3DDEVICE9EX_SLOTS];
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
 * How the device is made: as `Direct3DCreate9Ex` makes one, its behaviour flags, the process's
 * width.
 *
 * @typedef {{ extended?: boolean, behaviour?: number, bits?: 32 | 64 }} Made
 */
/**
 * A machine whose device records, with the device itself on both sides.
 *
 * @param {boolean} guestCode @param {Made} [made]
 */
async function recorded(guestCode, { extended = false, behaviour = 0x40, bits = 32 } = {}){
    /** @type {{ recording: any, drawing: any }} */
    const devices = { recording: null, drawing: null };
    /** The recording device as the seam holds it. @type {any} */
    let held = null;
    const { root: rootOf } = D3D9;
    // The machine knows the version by its table, so its root is watched there while it is made.
    D3D9.root = caps=>{
        const root = rootOf(caps);
        const make = root.CreateDevice;
        root.CreateDevice = (/** @type {any[]} */ ...args)=>{
            const hr = make.apply(root, [...args.slice(0, 4), extended]);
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
        m = machine(D3D9, guestCode, { gpu: true, worker, caps: { maxUserClipPlanes: 6 }, bits,
            onDevice: device=>{
                held = device;
            } });
    }
    finally
    {
        D3D9.root = rootOf;
    }
    m.run({ on: '#0', kind: 'root', method: 'CreateDevice',
        args: [0, 1, 0x10044, behaviour, { words: D3D9.presentParameters }, 'out'] });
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
        /** As a hook on the focus window has it lost. */
        lose: (/** @type {boolean} */ restorable)=>held.injectDeviceLoss(restorable),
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

/**
 * @param {(r: Awaited<ReturnType<typeof recorded>>) => void} program @param {string} what
 * @param {Made} [made]
 */
async function same(program, what, made){
    const [plain, ringed] = [await recorded(false, made), await recorded(true, made)];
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

/** A size no display mode has, full screen: refused before it reaches the device. */
const NO_MODE = D3D9.presentParameters.map((word, k)=>(k < 2 ? 123 : k === 8 ? 0 : word));

/**
 * What leaves the state as it was, though the device answers for all of it.
 * @type {[string, (r: Awaited<ReturnType<typeof recorded>>) => void][]}
 */
const LEAVES_STATE = [
    ['a Reset refused for a buffer still held', r=>{
        r.run(['CreateVertexBuffer', [256, 0, 0x42, 0, 'out', 0]]);
        r.run(['Reset', [{ words: D3D9.presentParameters }]]);
    }],
    ['a Reset refused for its size', r=>void r.run(['Reset', [{ words: NO_MODE }]])],
    ['a loss that a Reset mends', r=>r.lose(true)],
    ['a loss for good', r=>r.lose(false)],
];
for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [what, leaves] of LEAVES_STATE)
    {
        test(`after ${what} the guest answers what it set, and sets it anew, in a ${
            bits}-bit process`, async()=>{
            const { devices } = await same(r=>{
                setAll(r, 45);
                leaves(r);
                r.run(['TestCooperativeLevel', []]);
                r.run(['GetRenderState', [ALPHAREF, 'out'], 4]);
                r.run(['GetTransform', [WORLD, 'out'], 64]);
                r.run(['GetTextureStageState', [1, 1, 'out'], 4]);
                r.run(['GetSamplerState', [2, 5, 'out'], 4]);
                // What a new device has: the same as the block, were it written over.
                r.run(['SetRenderState', [ALPHAREF, 0]]);
                r.run(['SetRenderState', [FOGCOLOR, 0]]);
                r.run(['SetTransform', [WORLD,
                    floats(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)]]);
                r.run(['SetTextureStageState', [1, 1, 1]]);
                r.answers.push(String(r.drawn().renderStates.get(ALPHAREF)));
            }, what, { bits });
            assert.equal(devices.drawing.stateValues().renderStates.get(ALPHAREF), 0);
        });
    }
}

test('a Reset leaves nothing behind: the defaults are here, and nobody is asked for them',
    async()=>{
        const { devices } = await same(r=>{
            setAll(r, 45);
            r.run(['Reset', [{ words: D3D9.presentParameters }]]);
            GETTERS.slice(0, 2).forEach(one=>void r.run(one));
            r.run(['SetRenderState', [ALPHAREF, 0]]);
            r.run(['SetRenderState', [ALPHAREF, 77]]);
        }, 'a Reset');
        assert.equal(devices.recording.valuesBehind(), true, 'left out again after it');
    });

for (const method of ['Reset', 'ResetEx'])
{
    test(`an Ex device's ${method} keeps what was set through the ring`, async()=>{
        await same(r=>{
            setAll(r, 52);
            r.run(method === 'Reset' ? ['Reset', [{ words: D3D9.presentParameters }]]
                : ['ResetEx', [{ words: D3D9.presentParameters }, 0]]);
            r.run(['SetRenderState', [ALPHAREF, 51]]);
            r.run(['GetRenderState', [ALPHAREF, 'out'], 4]);
            GETTERS.forEach(one=>void r.run(one));
            r.run(['SetRenderState', [ALPHAREF, 0]]);
            GETTERS.forEach(one=>void r.run(one));
        }, method, { extended: true });
    });
}

test('ProcessVertices transforms and lights by what was set through the ring', async()=>{
    const { answers } = await same(r=>{
        const { memory } = r.m;
        /** @param {number} fvf @returns {string} */
        const buffer = fvf=>/** @type {string} */ (r.run(['CreateVertexBuffer',
            [256, 0x10, fvf, 0, 'out', 0]]).out);
        const [source, destination] = [buffer(0x42), buffer(0x44)];
        /** @param {string} on @param {(at: number) => void} use */
        const locked = (on, use)=>{
            assert.equal(r.run(['Lock', [0, 0, 'out', 0]], on, 'vertices').eax, 0);
            use(memory.readU32(OUT));
            r.run(['Unlock', []], on, 'vertices');
        };
        locked(source, at=>memory.writeBytes(at, new Uint8Array(Float32Array.of(
            0.5, 0.25, 0.5, 1, -0.5, 0.75, 0.25, 1, 0.125, -0.25, 0.75, 1).buffer)));
        r.run(['SetTransform', [WORLD,
            floats(0.5, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, 1, 0, 0.125, 0.25, 0, 1)]]);
        r.run(['SetRenderState', [137, 0]]);
        r.run(['SetFVF', [0x42]]);
        r.run(['SetStreamSource', [0, source, 0, 16]]);
        assert.equal(r.run(['ProcessVertices', [0, 0, 3, destination, 0, 0]]).eax, 0);
        locked(destination, at=>r.answers.push(
            [...new Float32Array(memory.readBytes(at, 48).slice().buffer)].join()));
    }, 'ProcessVertices', { behaviour: 0x20 });
    assert.ok(answers.some(one=>one.startsWith('44,')), answers.at(-2));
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
