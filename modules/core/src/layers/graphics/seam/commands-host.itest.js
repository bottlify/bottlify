/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the host's own writing of a command (`appendCommand`): for every
 * setter of Direct3D 9 and 8 the host writes into the ring in place of the
 * guest's routine, random blocks -- the slow path's flags, a ring nearly full,
 * the draw bits, the render states the device answers for, the values it has
 * seen validated, the device's lock -- and random arguments go through the routine on cork and
 * through the host's writer; each must go to the host where the other does,
 * and otherwise leave the block, the ring and the record the same, byte for
 * byte.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import * as cork from '../../../../../cork/src/index.js';
import { appendCommand } from './shadow.js';
import { BOUND, HELD_GUEST, HELD_HOST, HELD_TRIES, SHADOW, SURFACE } from './block.js';
import { usagesOf, commandCode } from './routines/command.js';
import { COMMANDS, commandSlot } from '../d3d9/commands.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { COMMAND_MIRRORS as MIRRORS_9, HOST_COMMAND_MIRRORS as HOST_9 } from './d3d9.js';
import { COMMAND_MIRRORS as MIRRORS_8, HOST_COMMAND_MIRRORS as HOST_8 } from './d3d8.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';

const LOW = 0x8000;
const PROGRAM = 0x8000;
const TRAP = 0x8e00;
const OBJECT = 0x9000;
const BLOCK = 0xa000;
const RING = 0xc000;
const RING_BYTES = 0x1000;
const DATA = 0xd000;
const HIGH = 0xe000;
/** Two surfaces' interfaces and their blocks, in the data. */
const SURFACE_OBJECT = DATA + 0xf00;
const SURFACE_BLOCK = DATA + 0xf10;
const OTHER_OBJECT = DATA + 0xf80;
const OTHER_BLOCK = DATA + 0xf90;
/** What is bound already: an object with a block, and one with none. */
const BOUND_OBJECT = DATA + 0xd00;
const BOUND_BLOCK = DATA + 0xd20;
const BLOCKLESS = DATA + 0xd10;
const ROUTINES = 0x20000;
const STACK = 0x300000;

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** @param {number} seed */
const random = seed=>()=>{
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed;
};

/**
 * The setters a version's host writes itself, with the routine's shape and both mirrors.
 *
 * @param {Record<string, any>} commands @param {(name: string) => number} slotOf
 * @param {Record<string, any>} mirrors @param {Record<string, any>} hostMirrors
 */
const setters = (commands, slotOf, mirrors, hostMirrors)=>Object.entries(commands)
    .filter(([name, shape])=>!shape.draws && !shape.self
        && (!(name in mirrors) || name in hostMirrors))
    .map(([name, shape])=>({ name, shape: { ...shape, slot: slotOf(name) },
        mirror: mirrors[name], host: hostMirrors[name] }));

/**
 * @param {string} version
 * @param {{ name: string, shape: any, mirror: any, host: any }[]} list
 */
function gate(version, list){
    const host = createCorkHost({ memoryBudget: testAccount(),
        memorySize: 64 * 1024 * 1024, trapPort: 0xb077, entryVector: 0x7000,
        initialStack: STACK, engine: cork, cork: { sliceMs: Infinity },
    });
    host.writePhysical(TRAP, Uint8Array.of(0xf4));
    host.writePhysical(0x7000, new Uint8Array(u32(PROGRAM)));
    const routines = list.map((entry, i)=>{
        const at = ROUTINES + i * 0x800;
        const code = commandCode(at, TRAP, { ...entry.shape, mirror: entry.mirror });
        assert.ok(code.length < 0x800, `${entry.name}'s routine fits`);
        host.writePhysical(at, code);
        return at;
    });
    const next = random(version === '9' ? 91 : 81);
    /**
     * A number below `n` from the generator's high bits: its low bits repeat
     * within a few draws, and choices made of them come in lockstep.
     *
     * @param {number} n
     */
    const below = n=>(next() >>> 16) % n;
    /**
     * A word an argument takes: small, about the bounds the routines check (a
     * sampler's sixteen, a stage's eight, a type's thirty-two), a pointer into
     * the data, zero, a transform's world types, or anything.
     */
    const argument = ()=>{
        const pick = next() % 10;
        return pick < 4 ? next() % 36 : pick === 4 ? next() % 300 : pick === 5
            ? DATA + 4 * (next() % 512) : pick === 6 ? 0 : pick === 7 ? 248 + next() % 24
                : pick === 8 ? [7, 8, 15, 16, 31, 32, 255, 256][next() % 8] : next();
    };
    let written = 0;
    let handed = 0;
    /** Each routine's records written with a rectangle in them. @type {Map<string, number>} */
    const withRects = new Map();
    // Six hundred rounds for every setter, each its own; eight times as many
    // for one that copies rectangles, which it takes only when both are good.
    const order = list.flatMap((entry, i)=>new Array(entry.shape.rects ? 8 : 1).fill(i));
    for (let round = 0; round < 1200 * order.length; round++)
    {
        const which = order[round % order.length];
        const entry = list[which];
        // The low memory as the round starts: the object, its block, the ring and the data.
        const memory = new Uint8Array(HIGH - LOW);
        const view = new DataView(memory.buffer);
        const put = (/** @type {number} */ at, /** @type {number} */ value)=>
            view.setUint32(at - LOW, value >>> 0, true);
        put(OBJECT + 4, BLOCK);
        // All but the words of the ring's reader, which no routine looks at.
        for (let at = BLOCK; at < BLOCK + SHADOW.READER; at += 4)
        {
            put(at, next() % 4 === 0 ? next() : 0);
        }
        // The device's lock free, or now and then held -- by a routine on
        // another executor, or the host -- where both go to the host.
        put(BLOCK + SHADOW.HELD, next() % 64 === 0 ? [HELD_GUEST, HELD_HOST][next() % 2] : 0);
        const flagPick = next() % 10;
        put(BLOCK + SHADOW.FLAGS, flagPick < 7 ? 0 : [1, 2, 4][flagPick - 7]);
        put(BLOCK + SHADOW.COMMANDS, next() % 30 === 0 ? 0 : RING);
        put(BLOCK + SHADOW.COMMAND_BYTES, RING_BYTES);
        put(BLOCK + SHADOW.COMMAND_HEAD, next() % 6 === 0 ? RING_BYTES - next() % 300
            : 4 * (next() % 256));
        put(BLOCK + SHADOW.DRAWABLE, next() % 64);
        for (let at = BLOCK + SHADOW.RENDER_STATE_VALID; at < BLOCK + SHADOW.RENDER_STATE_VALID
            + 32; at += 4)
        {
            put(at, next());
        }
        // What the method reads through a pointer is in the data, or nowhere: an
        // address past it is a program's fault on Windows too.
        const args = Array.from({ length: entry.shape.args }, (_, i)=>(i === entry.shape.pointer
            ? (next() % 8 === 0 ? 0 : DATA + 4 * (next() % 256)) : argument()));
        for (let i = 0; i < SHADOW.VALIDATED_TABLES * SHADOW.VALIDATED_SLOTS; i++)
        {
            put(BLOCK + SHADOW.VALIDATED + 4 * i, next() % 3 === 0 ? args[next() % Math.max(1,
                args.length)] ?? 0 : next() % 2 === 0 ? 0 : next());
        }
        for (let at = DATA; at < HIGH; at += 4)
        {
            put(at, next());
        }
        put(BOUND_OBJECT + 4, BOUND_BLOCK);
        put(BLOCKLESS + 4, 0);
        for (let place = 0; place < BOUND.COUNT; place++)
        {
            put(BLOCK + SHADOW.BOUND + 4 * place, [0, BOUND_OBJECT, BLOCKLESS][next() % 3]);
        }
        // The objects a routine may look into are surfaces: each interface in
        // the data, the word after it its block (`SURFACE`) of a format, a
        // usage, a pool, a size and a texture at random -- or one with no
        // block, or none, or the other's.
        const surfaceArgs = [...entry.shape.objects ?? [],
            ...usagesOf(entry.shape).map(usage=>usage.arg)];
        // A routine that copies rectangles checks them against their surfaces'
        // sizes, which it reads only of two render targets in the default
        // pool: mostly such surfaces there, or the sizes would decide nothing.
        const sized = entry.shape.rects !== undefined;
        // One size for both, so a rectangle's edges can be put on it, and one past.
        const size = [1 + below(64), 1 + below(64)];
        [[SURFACE_OBJECT, SURFACE_BLOCK], [OTHER_OBJECT, OTHER_BLOCK]].forEach(([object, block])=>{
            put(object + 4, next() % 6 === 0 ? 0 : block);
            put(block + SURFACE.DESC, [75, 77, 22][next() % 3]);
            put(block + SURFACE.DESC + 8, sized && next() % 4 !== 0 ? 1
                : [0, 1, 2, 3, 0x200][next() % 5]);
            put(block + SURFACE.DESC + 12, sized && next() % 4 !== 0 ? 0
                : [0, 0, 0, 1, 2][next() % 5]);
            put(block + SURFACE.DESC + 24, sized ? size[0] : 1 + next() % 2048);
            put(block + SURFACE.DESC + 28, sized ? size[1] : 1 + next() % 2048);
            put(block + SURFACE.CONTAINER, next() % 3);
            put(block + SURFACE.OWNER, next() % 4 === 0 ? BLOCK + 0x40 : BLOCK);
        });
        put(BLOCK + SHADOW.ELSEWHERE, next() % 4 === 0 ? 0 : 1);
        surfaceArgs.forEach((arg, index)=>{
            const pick = next() % 8;
            args[arg] = pick === 0 ? 0 : pick === 1 ? SURFACE_OBJECT
                : index === 0 ? SURFACE_OBJECT : OTHER_OBJECT;
        });
        // A rectangle in the data or none, where a routine copies them: its
        // corner within the surfaces, now and then negative, and each far
        // edge within, on the edge, one past it, or on the near one.
        /** @param {number} near @param {number} extent */
        const far = (near, extent)=>[extent, extent + 1, near,
            near + 1 + below(Math.max(1, extent - near))][[0, 1, 2, 3, 3, 3][below(6)]];
        (entry.shape.rects ?? []).forEach((/** @type {number} */ arg, /** @type {number} */ i)=>{
            if (below(4) === 0)
            {
                args[arg] = 0;
                return;
            }
            const at = DATA + 0x800 + 16 * i;
            const left = below(16) === 0 ? 0xffffffff : below(size[0]);
            const top = below(size[1]);
            put(at, left);
            put(at + 4, top);
            put(at + 8, far(left, size[0]));
            put(at + 12, far(top, size[1]));
            args[arg] = at;
        });
        // And an argument the routine takes within ranges: within, or just past.
        for (const { arg, ranges } of sized ? entry.shape.within ?? [] : [])
        {
            const [low, high] = ranges[0];
            args[arg] = low + below(high - low + 2);
        }
        // Direct3D 8's CopyRects copies none: a rectangle list now and then.
        for (const arg of [1, 3])
        {
            if (entry.shape.objects?.length === 2 && !entry.shape.rects && next() % 4 !== 0)
            {
                args[arg] = 0;
            }
        }

        const headBefore = view.getUint32(BLOCK + SHADOW.COMMAND_HEAD - LOW, true);
        // The routine, on cork.
        host.writePhysical(LOW, memory);
        host.writePhysical(TRAP, Uint8Array.of(0xf4));
        /** @type {number[]} */
        const code = [];
        for (const value of [...args].reverse())
        {
            code.push(0x68, ...u32(value));
        }
        code.push(0x68, ...u32(OBJECT));
        code.push(0xe8, ...u32((routines[which] - (PROGRAM + code.length + 5)) | 0), 0xf4);
        host.writePhysical(PROGRAM, Uint8Array.from(code));
        host.writeReg32('eip', PROGRAM);
        host.writeReg32('esp', STACK);
        // Run to a halt: the call's return, or the trap. A slice may end sooner,
        // at the first entry into code not yet translated.
        const end = PROGRAM + code.length;
        let stopped = 0;
        for (let slice = 0; slice < 50; slice++)
        {
            // A lock that is never let go of is looked at to the last look.
            host.runSlice(HELD_TRIES * 20);
            stopped = host.readReg32('eip');
            if (stopped === TRAP || stopped === TRAP + 1 || stopped === end - 1 || stopped === end)
            {
                break;
            }
        }
        const trapped = stopped === TRAP || stopped === TRAP + 1;
        const guest = host.readPhysical(BLOCK, HIGH - BLOCK).slice();

        // The host's writer, over a copy of the same memory.
        const words = portOver(memory, {}, 4, LOW);
        // The program's copy of its data before the routine wrote nothing of it.
        const answer = appendCommand(words, entry.shape, entry.host, [OBJECT, ...args]);
        const label = `Direct3D ${version} round ${round}: ${entry.name}(${args.map(word=>
            `0x${(word >>> 0).toString(16)}`).join(', ')})`
            + ` flags ${view.getUint32(BLOCK - LOW, true)} head 0x${headBefore.toString(16)}`
            + ` ring ${view.getUint32(BLOCK + SHADOW.COMMANDS - LOW, true).toString(16)}`
            + ` eip 0x${stopped.toString(16)} eax 0x${host.readReg32('eax').toString(16)}`;
        assert.equal(answer === undefined, trapped, `${label}: to the host on both or neither`);
        if (trapped)
        {
            handed++;
            continue;
        }
        written++;
        if ((entry.shape.rects ?? []).some((/** @type {number} */ arg)=>args[arg] !== 0))
        {
            withRects.set(entry.name, (withRects.get(entry.name) ?? 0) + 1);
        }
        assert.equal(host.readReg32('eax'), 0, `${label}: D3D_OK`);
        assert.equal(answer, 0);
        const mine = memory.subarray(BLOCK - LOW);
        const at = mine.findIndex((byte, i)=>byte !== guest[i]);
        assert.equal(at, -1, `${label}: the same block, ring and record (first difference at`
            + ` 0x${(BLOCK + at).toString(16)})`);
    }
    assert.ok(written > 1000 && handed > 500,
        `${version}: ${written} written, ${handed} handed over`);
    const copying = list.filter(entry=>entry.shape.rects).map(entry=>entry.name);
    assert.deepEqual(copying.filter(name=>!((withRects.get(name) ?? 0) > 30)), [],
        `${version}: records written with a rectangle: ${JSON.stringify([...withRects])}`);
}

test('the host writes a setter\'s record as the guest\'s routine does, or goes to the host where'
    + ' it does: Direct3D 9', ()=>{
    gate('9', setters(COMMANDS, commandSlot, MIRRORS_9, HOST_9));
});

test('the host writes a setter\'s record as the guest\'s routine does, or goes to the host where'
    + ' it does: Direct3D 8', ()=>{
    gate('8', setters(D3D8_COMMANDS.COMMANDS, D3D8_COMMANDS.commandSlot, MIRRORS_8, HOST_8));
});
