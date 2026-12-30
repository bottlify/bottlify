/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The last Release of a buffer or a texture beside its locks, as a gate: seeded programs lock,
 * unlock, bind, draw from, unbind and release in every order, a state block's hold among them.
 * What the device binds lives past the program's last Release, so what is unlocked after it is
 * drawn all the same; what nothing binds is read by nobody, and its range not sent is no loss.
 * What an unbinding ends goes back to the heap once the draws before it are read. The same
 * program with every call the host's says what each draw reads.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    D3D8, D3D9, D3DFMT_A8R8G8B8, HWND, OUT, SOFTWARE_VERTEXPROCESSING, machine, random, workerRun,
} from './guest-machine.itest.js';
import { gpuReads, idle } from './frames-contract.itest.js';
import { rustTwin } from '../d3d9-core/live/twin.fixture.js';

/** @typedef {import('./guest-machine.itest.js').Call} Call */
/** @typedef {[step: string, buffer: number]} Step */

const DEVICE = '#1';
const D3DLOCK_DISCARD = 0x2000;
/** Position and colour. */
const FVF = 0x42;
const LENGTH = 96;
/** A texture's eight rows of eight. */
const TEXELS = 8 * 8 * 4;
/**
 * Buffers, managed and dynamic in the default pool, a managed texture and a dynamic index buffer.
 *
 * @typedef {{ is: string, usage: number, pool: number, flags: number }} Kind
 */
const KINDS = [
    { is: 'vertices', usage: 0, pool: 1, flags: 0 },
    { is: 'vertices', usage: 0x208, pool: 0, flags: D3DLOCK_DISCARD },
    { is: 'indices', usage: 0x208, pool: 0, flags: D3DLOCK_DISCARD },
    { is: 'texture', usage: 0, pool: 1, flags: 0 },
];
/** Position, colour and one pair of coordinates. */
const TEXTURED = 0x142;
const VERTICES = 64 * 24;
const D3DFMT_INDEX16 = 101;

/** The orders by hand, a step's buffer the first unless it says which. */
const ORDERS = {
    'unlocked and never bound': 'lock unlock release',
    'unlocked, bound and released': 'lock unlock bind release draw',
    'bound, unlocked and released': 'bind lock unlock release draw',
    'the binding played before the lock': 'bind host lock unlock release draw',
    'unbound before the lock': 'bind draw unbind host lock unlock release',
    'unbound after a draw that waits': 'bind lock unlock draw unbind release',
    'released locked, unlocked while bound': 'bind lock release unlock draw',
    'the same, drawn before it too': 'bind draw lock release draw unlock draw',
    'released locked, a host call between': 'bind lock release host unlock draw',
    'released locked, unlocked, unbound': 'bind lock release unlock unbind host',
    'in a state block alone': 'bind capture unbind lock unlock',
    'in a state block, bound by it again': 'bind capture unbind lock unlock release apply draw',
    'the same, its block let go of': 'bind capture release unbind host apply drop draw',
    'in a state block that takes another': 'bind capture unbind release bind1 recapture apply draw',
    'written a half at a time between draws of either half':
        'bind lock unlock draw locklow unlock drawhigh lockhigh unlock draw drawhigh',
    'its halves written in a row between draws':
        'bind lock unlock draw drawhigh locklow unlock lockhigh unlock draw drawhigh draw',
    // Its storage goes back inside the record its last draw is of.
    'first drawn from after its last Release, then unbound': 'release1 bind release draw2 unbind',
};

/**
 * @param {import('./guest-machine.itest.js').Version} version @param {Step[]} steps
 * @param {Kind} kind @param {{ guest: boolean, worker?: boolean, plays?: any }} how
 */
async function played(version, steps, { is: kind, usage, pool, flags }, { guest, worker, plays }){
    const [textured, indexed] = [kind === 'texture', kind === 'indices'];
    /** @type {string[]} */
    const lost = [];
    /** @type {any} */
    let device = null;
    const m = machine(version, guest, { gpu: true, worker: worker ? await workerRun() : null,
        plays,
        onDevice: made=>{
            device = made;
        },
        divergence: (api, detail, what)=>what === 'loss' && lost.push(`${api}: ${detail}`) });
    const reads = gpuReads(m.gpu);
    const nine = version === D3D9;
    /** @param {string} on @param {string} table @param {string} method @param {Call['args']} [args] */
    const ok = (on, table, method, args = [])=>{
        const answer = m.run({ on, kind: table, method, args });
        assert.equal(answer.eax, 0, `${table}.${method}: ${answer.out}`);
        return /** @type {string} */ (answer.out);
    };
    /** @param {string} method @param {Call['args']} [args] */
    const on = (method, args)=>ok(DEVICE, 'device', method, args);
    ok('#0', 'root', 'CreateDevice', [0, 1, HWND, SOFTWARE_VERTEXPROCESSING,
        { words: version.presentParameters }, 'out']);
    on(nine ? 'SetFVF' : 'SetVertexShader', [textured ? TEXTURED : FVF]);
    on('BeginScene');
    /** @type {string[]} */
    const buffers = [];
    let fill = 0;
    /** The state block: Direct3D 9's, and Direct3D 8's number; 0 for none. */
    let block = '';
    let token = 0;
    const shared = nine ? [0] : [];
    if (textured || indexed)
    {
        // What is drawn beside it: each vertex its own bytes, so that an index says which it took.
        const vertices = on('CreateVertexBuffer', [VERTICES, 0, textured ? TEXTURED : FVF, 1,
            'out', ...shared]);
        ok(vertices, 'vertices', 'Lock', [0, 0, 'out3', 0]);
        m.memory.writeBytes(m.memory.readU32(OUT + 2 * m.word),
            Uint8Array.from({ length: VERTICES }, (_, at)=>at >> 4));
        ok(vertices, 'vertices', 'Unlock');
        on('SetStreamSource', [...version.setStream(0, vertices).slice(0, -1),
            textured ? 24 : 16]);
    }
    const rect = textured ? 'Rect' : '';
    /** @param {string | number} resource */
    const bind = resource=>{
        if (indexed)
        {
            on('SetIndices', version.setIndices(resource));
            return;
        }
        textured ? on('SetTexture', [0, resource])
            : on('SetStreamSource', version.setStream(0, resource));
    };
    /** A texture's lock is of all of it. @param {string} buffer @param {number} from
     * @param {number} length @param {number} [how]  the lock's flags */
    const written = (buffer, from, length, how = 0)=>{
        ok(buffer, kind, `Lock${rect}`, textured ? [0, OUT, 0, 0] : [from, length, 'out3', how]);
        m.memory.writeBytes(m.memory.readU32(OUT + (textured ? 1 : 2) * m.word),
            indexed ? new Uint8Array(new Uint16Array(length / 2).fill(++fill % 64).buffer)
                : new Uint8Array(textured ? TEXELS : length).fill(++fill));
    };
    /** One triangle, of the buffer's first half or its second. @param {0 | 1} half */
    const drawn = half=>indexed
        ? on('DrawIndexedPrimitive', [4, ...nine ? [0] : [], 0, 64, half * LENGTH / 4, 1])
        : on('DrawPrimitive', [4, textured ? 0 : half * 3, 1]);
    /** @type {Record<string, (buffer: string) => void>} */
    const calls = {
        lock: buffer=>written(buffer, 0, LENGTH, flags),
        locklow: buffer=>written(buffer, 0, LENGTH / 2),
        lockhigh: buffer=>written(buffer, LENGTH / 2, LENGTH / 2),
        unlock: buffer=>ok(buffer, kind, `Unlock${rect}`, textured ? [0] : []),
        release: buffer=>ok(buffer, kind, 'Release'),
        bind,
        unbind: ()=>bind(0),
        draw: ()=>drawn(0),
        drawhigh: ()=>drawn(1),
        host: ()=>on('ValidateDevice', ['out3']),
        capture(){
            calls.drop('');
            block = on('CreateStateBlock', [1, nine ? 'out' : 'out3']);
            token = m.memory.readU32(OUT + 2 * m.word);
        },
        recapture: ()=>nine ? ok(block, 'block', 'Capture') : on('CaptureStateBlock', [token]),
        apply: ()=>nine ? ok(block, 'block', 'Apply') : on('ApplyStateBlock', [token]),
        drop(){
            if (token !== 0)
            {
                nine ? ok(block, 'block', 'Release') : on('DeleteStateBlock', [token]);
                token = 0;
            }
        },
    };
    for (const [step, at] of steps)
    {
        if (buffers[at] === undefined)
        {
            buffers[at] = textured
                ? on('CreateTexture', [8, 8, 1, 0, D3DFMT_A8R8G8B8, pool, 'out', ...shared])
                : on(indexed ? 'CreateIndexBuffer' : 'CreateVertexBuffer', [LENGTH, usage,
                    indexed ? D3DFMT_INDEX16 : FVF, pool, 'out', ...shared]);
            // The first locks are the host's: past them the guest takes its own.
            for (let time = 0; time < 3; time++)
            {
                calls.lock(buffers[at]);
                calls.unlock(buffers[at]);
            }
            calls.host(buffers[at]);
        }
        calls[step](buffers[at]);
    }
    on('EndScene');
    on('Present', [0, 0, 0, 0]);
    await device.idle?.();
    await idle(m.gpu);
    assert.deepEqual(m.gpu?.errors, []);
    return { lost, reads, inGuest: m.guestSlots() };
}

/** Whether a pointer still answers past the last Release while the device binds what it is of:
 * a buffer's of Direct3D 9. @param {unknown} version @param {Kind} kind */
const answersLate = (version, { is })=>version === D3D9 && is !== 'texture';

/** `draw1`: the step, and its buffer, made there if it was not.
 * @param {string} step @returns {Step} */
const stepOf = step=>[step.replace(/\d$/, ''), Number(/\d$/.exec(step)?.[0] ?? 0)];

/** Three buffers' steps, each legal: a lock let go of, a pointer held or its buffer bound.
 * @param {number} seed @param {boolean} late @returns {Step[]} */
function drawnFrom(seed, late){
    const { below, pick } = random(seed);
    /** @type {Step[]} */
    const steps = [];
    const held = [0, 1, 2].map(()=>({ locked: false, released: false }));
    let bound = -1;
    /** The state block's: -1 for a block of none, null for no block. @type {number | null} */
    let kept = null;
    for (let time = 0; time < 40; time++)
    {
        const at = below(3);
        const one = held[at];
        const may = !one.released || (late && bound === at);
        const step = pick(['lock', 'locklow', 'lockhigh', 'unlock', 'unlock', 'unlock', 'bind',
            'draw', 'draw', 'drawhigh', 'release', 'host', 'unbind', 'capture', 'recapture',
            'apply', 'apply', 'drop']);
        const lock = !one.released && !one.locked;
        const draw = bound !== -1 && !held[bound].locked;
        const legal = {
            lock, locklow: lock, lockhigh: lock, draw, drawhigh: draw, unlock: may && one.locked,
            bind: !one.released && bound !== at,
            release: !one.released && (late || !one.locked), host: true,
            unbind: bound !== -1, capture: true, recapture: kept !== null, apply: kept !== null,
            drop: kept !== null }[step];
        if (!legal)
        {
            continue;
        }
        steps.push([step, at]);
        one.locked = step.startsWith('lock') || (one.locked && step !== 'unlock');
        one.released ||= step === 'release';
        kept = step === 'capture' || step === 'recapture' ? bound : step === 'drop' ? null : kept;
        bound = step === 'bind' ? at : step === 'unbind' ? -1
            : step === 'apply' ? kept ?? -1 : bound;
    }
    return steps;
}

/** Who draws: the device itself, its twin as in a graphics worker, and the Rust device as one. */
const SIDES = [{ where: 'here', worker: false, plays: undefined },
    { where: 'by a graphics worker', worker: true, plays: undefined }];
const RUST = { where: 'by the Rust device', worker: true, plays: rustTwin };
/**
 * The Rust device copies into an index buffer a draw of the same submit reads, which Safari 26
 * loses the frame's draws over: allowed here until its uploads go ahead of the pass
 * (`roadmap/gpu-buffers.md`).
 */
const LATE_INDICES = /is written after a draw that reads its indices is encoded/;
/** The vertices, indices and texels of each draw. @param {string[]} reads */
const bytesDrawn = reads=>reads.filter(line=>!line.startsWith('clear')).map(line=>
    /** @type {RegExpExecArray} */ (/ (draw(?:Indexed)? .*?) uniforms.*( texels .*)$/.exec(line))
        .slice(1).join(''));

for (const [name, version] of /** @type {[string, typeof D3D9][]} */ ([['8', D3D8], ['9', D3D9]]))
{
    for (const { where, worker, plays } of version === D3D9 ? [...SIDES, RUST] : SIDES)
    {
        /** The Rust device's programs `LATE_INDICES` ended. */
        let known = 0;
        /** @param {(late: boolean) => Step[] | null} stepsOf  null where a kind
         *     cannot be asked it @param {string} said */
        const same = async(stepsOf, said)=>{
            let drawn = 0;
            for (const kind of KINDS)
            {
                const steps = stepsOf(answersLate(version, kind));
                if (steps === null)
                {
                    continue;
                }
                const host = await played(version, steps, kind, { guest: false });
                const guest = await played(version, steps, kind, { guest: true, worker, plays })
                    .catch(e=>{
                        if (plays && kind.is === 'indices' && LATE_INDICES.test(e.message))
                        {
                            known++;
                            return null;
                        }
                        throw e;
                    });
                if (guest === null)
                {
                    continue;
                }
                const what = `${said}, kind ${KINDS.indexOf(kind)}: ${
                    steps.map(one=>one.join('')).join(' ')}`;
                assert.deepEqual(guest.lost, [], what);
                // Each renderer has shaders and uniforms of its own.
                const [read, expected] = plays ? [guest.reads, host.reads].map(bytesDrawn)
                    : [guest.reads, host.reads];
                assert.deepEqual(read, expected, what);
                assert.ok(guest.inGuest.includes(kind.is === 'texture' ? 'LockRect' : 'Lock')
                    || steps.some(([step])=>step === 'release'), 'the locks are the guest\'s');
                drawn += host.reads.length;
            }
            return drawn;
        };
        for (const [said, order] of Object.entries(ORDERS))
        {
            test(`Direct3D ${name}, ${where}, a buffer ${said}`, async()=>{
                await same(late=>(late || !order.includes(' lock release')
                    ? order.split(' ').map(stepOf) : null), said);
            });
        }
        test(`Direct3D ${name}, ${where}: buffers let go of in any order beside their locks`,
            { timeout: 300_000 }, async()=>{
                let drawn = 0;
                for (let seed = 1; seed <= 60; seed++)
                {
                    drawn += await same(late=>drawnFrom(seed, late), `seed ${seed}`);
                }
                assert.ok(drawn >= 200, `${drawn} draws compared`);
                assert.equal(known > 0, plays !== undefined, 'LATE_INDICES goes with its cause');
            });
    }
}
