/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GuestSpan, viewOf, putBytes } from '../internal/guest-span.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { commandWord, recordWords, wordBase } from '../d3d8/commands.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import {
    HOST_MIRRORS, createCommandReader, createDeviceRings, createShadow, placeCommandRing,
    syncedMethods, wordsInPlace,
} from './shadow.js';
import { portOver } from '../../memory/pointers.fixture.js';
import {
    BUFFER, COMMAND, COMMAND_RING_BYTES, FLAG_SLOW_PATH, FLAG_STALE, HELD_GUEST, HELD_HOST, LEVEL,
    LOCK_IN_PLACE, SHADOW, SURFACE, TEXTURE, transformSlot, transformType,
} from './block.js';
import {
    getRenderStateCode, getSurfaceLevelCode, getTextureStageStateCode, getTransformCode,
} from './routines/getters.js';
import { lockCode, unlockCode } from './routines/locks.js';
import { D3DTSS } from '../d3d8/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import {
    D3DFMT as D3DFMT9, D3DRS as D3DRS9, D3DSWAPEFFECT as D3DSWAPEFFECT9,
} from '../d3d9/constants.js';
import { D3DTSS9 } from '../d3d9/samplerstates.js';

/** @param {import('../internal/guest-span.js').ByteSource} records */
function captureRecords(records){
    const out = new Uint8Array(records.length);
    putBytes(out, 0, records);
    return out;
}

/** Direct3D 8's stage state types, a bit each. */
const STAGE_STATE_TYPES = Object.values(D3DTSS).reduce((mask, type)=>mask | (1 << type), 0) >>> 0;

/**
 * A buffer that remembers its locks and refuses a second one, as the device's does.
 *
 * @param {number} base @param {number} length
 */
function fakeBuffer(base, length){
    /** @type {string[]} */
    const calls = [];
    let locked = false;
    return {
        base, length, calls, refCount: 1, name: '', type: 0,
        release: ()=>0,
        /**
         * @param {number} offset @param {number} size
         * @param {{ pBits?: number } | null} out @param {number} [flags]
         */
        Lock(offset, size, out, flags = 0){
            calls.push(`lock ${offset}+${size} 0x${flags.toString(16)}`);
            if (locked)
            {
                return -1;
            }
            locked = true;
            if (out)
            {
                out.pBits = base + offset;
            }
            return 0;
        },
        Unlock(){
            calls.push('unlock');
            if (!locked)
            {
                return -1;
            }
            locked = false;
            return 0;
        },
    };
}

/** A device that answers for some render states, one transform and three stage states a stage. */
function fakeDevice(){
    /** @type {Map<number, number>} */
    const states = new Map([[7, 1], [8, 3], [14, 0]]);
    /** @type {Map<number, Float32Array>} */
    const transforms = new Map([[2, Float32Array.from({ length: 16 }, (unused, i)=>i)]]);
    /** @type {Map<number, number>[]} */
    const stageStates = Array.from({ length: 8 }, (unused, stage)=>new Map([
        [D3DTSS.COLOROP, stage === 0 ? 4 : 1], [D3DTSS.COLORARG1, 2], [D3DTSS.MAGFILTER, 1],
    ]));
    return {
        states, transforms, stageStates,
        /** @param {number} state @param {{ value?: number }} out */
        GetRenderState(state, out){
            if (!states.has(state))
            {
                return -1;
            }
            out.value = states.get(state);
            return 0;
        },
        /** @param {number} type @param {{ matrix?: ArrayLike<number> }} out */
        GetTransform(type, out){
            out.matrix = transforms.get(type) ?? new Float32Array(16);
            return 0;
        },
        /** @param {number} stage @param {number} type @param {{ value?: number }} out */
        GetTextureStageState(stage, type, out){
            if (stage >= 8 || !stageStates[stage].has(type))
            {
                return -1;
            }
            out.value = stageStates[stage].get(type);
            return 0;
        },
    };
}

/**
 * @param {{ readU32?: boolean, commands?: boolean,
 *     phases?: import('./shadow.js').ShadowPhases,
 *     pumpMemory?: () => number, taking?: () => void,
 *     exchange?: (address: number) => void, base?: number }} [options]  exchange: a
 *     compare-and-swap of the memory's, as with threads on other executors,
 *     told of each swap first; base: where its memory starts
 */
function machine(options = {}){
    /** What the shadow took and gave back. @type {number[]} */
    const spans = [];
    /** @type {number[]} */
    const freed = [];
    const memory = new Uint8Array(0x240000);
    const view = new DataView(memory.buffer);
    // Where the machine's memory starts in the guest's space: above 2 GB, an
    // address is a word past what a signed 32-bit number holds.
    const base = options.base ?? 0;
    /** @param {number} address */
    const offset = address=>(address >>> 0) - base;
    /**
     * How often guest memory was copied out, which regions of it relative to
     * the block, and which words were read in place.
     */
    const reads = {
        memory: 0,
        regions: /** @type {[number, number][]} */ ([]),
        words: /** @type {number[]} */ ([]),
    };
    let free = 0x1008;
    const device = fakeDevice();
    /** @type {string[]} */
    const divergences = [];
    /** Each run of records the host was handed, as dwords, and when. @type {number[][]} */
    const taken = [];
    /** What happened, in order: the buffers' calls and the runs taken. @type {string[]} */
    const order = [];
    /** @param {number} address @param {number} expected @param {number} value */
    const swap = (address, expected, value)=>{
        options.exchange?.(address);
        const held = view.getUint32(offset(address), true);
        if (held === expected >>> 0)
        {
            view.setUint32(offset(address), value >>> 0, true);
        }
        return held;
    };
    const shadow = createShadow({
        allocate: bytes=>{
            const made = free;
            free += bytes;
            spans.push(made + base);
            return made + base;
        },
        free: at=>freed.push(at),
        guest: portOver(memory, {
            readU32: address=>{
                reads.words.push(address - shadow.address());
                return view.getUint32(offset(address), true);
            },
            readBytes: (address, length)=>{
                reads.memory++;
                reads.regions.push([address - shadow.address(), length]);
                return memory.slice(offset(address), offset(address) + length);
            },
            window: (address, length)=>{
                reads.memory++;
                reads.regions.push([address - shadow.address(), length]);
                return memory.subarray(offset(address), offset(address) + length);
            },
            ...options.exchange ? { compareExchangeU32: swap } : {},
        }, 4, base),
        device,
        divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
        commands: options.commands
            ? {
                take: records=>{
                    const words = [...new Uint32Array(captureRecords(records).buffer)];
                    taken.push(words);
                    order.push(`take ${words.length}`);
                    options.taking?.();
                    let made = 0;
                    for (let at = 0; at < words.length; at += words[at + 1] >>> 2)
                    {
                        made++;
                    }
                    return made;
                },
            }
            : undefined,
        phases: options.phases,
        pumpMemory: options.pumpMemory,
    });
    return {
        reads, taken, order, spans, freed,
        memory, device, shadow, divergences,
        /** @param {number} address */
        u32: address=>view.getUint32(offset(address), true),
        /** @param {number} address @param {number} value */
        put32: (address, value)=>view.setUint32(offset(address), value >>> 0, true),
    };
}

test('the transform slots cover the types a device holds and refuse the rest', ()=>{
    assert.equal(transformSlot(2), 2, 'VIEW');
    assert.equal(transformSlot(23), 23, 'TEXTURE7');
    assert.equal(transformSlot(256), 24, 'WORLD');
    assert.equal(transformSlot(259), 27, 'WORLD3');
    assert.equal(transformSlot(24), -1);
    assert.equal(transformSlot(260), -1);
    for (let slot = 0; slot < SHADOW.TRANSFORM_SLOTS; slot++)
    {
        assert.equal(transformSlot(transformType(slot)), slot);
    }
});

test('the block fits its two pages and its regions follow one another', ()=>{
    assert.ok(SHADOW.SIZE > 4096, 'the stage states push it past one page');
    assert.ok(SHADOW.SIZE <= 2 * 4096);
    // The words every entry may look at, together at the start.
    assert.equal(SHADOW.FLAGS, 0);
    assert.equal(SHADOW.FLAGS + 4, SHADOW.COMMANDS);
    assert.equal(SHADOW.COMMANDS + 4, SHADOW.COMMAND_BYTES);
    assert.equal(SHADOW.COMMAND_BYTES + 4, SHADOW.COMMAND_HEAD);
    assert.equal(SHADOW.COMMAND_HEAD + 4, SHADOW.DRAWS_PENDING);
    assert.equal(SHADOW.DRAWS_PENDING + 4, SHADOW.LOCK_CALLS);
    // The two counts, the ring's head and the ring in one run, which the
    // host reads in one go when the ring holds something.
    assert.equal(SHADOW.LOCK_CALLS + 4, SHADOW.UNLOCK_CALLS);
    assert.equal(SHADOW.UNLOCK_CALLS + 4, SHADOW.RING_HEAD);
    assert.equal(SHADOW.RING_HEAD + 4, SHADOW.RING);
    assert.equal(SHADOW.RING + SHADOW.RING_CAPACITY * 4, SHADOW.RENDER_STATES);
    assert.equal(SHADOW.RENDER_STATES + SHADOW.RENDER_STATE_COUNT * 4, SHADOW.RENDER_STATE_VALID);
    assert.equal(SHADOW.RENDER_STATE_VALID + SHADOW.RENDER_STATE_COUNT / 8, SHADOW.TRANSFORMS);
    assert.equal(SHADOW.TRANSFORMS + SHADOW.TRANSFORM_SLOTS * 64, SHADOW.STAGE_STATES);
    assert.equal(SHADOW.STAGE_STATES + SHADOW.STAGE_COUNT * SHADOW.STAGE_STATE_STRIDE * 4,
        SHADOW.VIEWPORT);
    assert.equal(SHADOW.VIEWPORT + 6 * 4, SHADOW.SAMPLER_STATES);
    assert.equal(SHADOW.SAMPLER_STATES
        + SHADOW.SAMPLER_COUNT * SHADOW.SAMPLER_STATE_STRIDE * 4, SHADOW.DRAWABLE);
    // What the command routines check a call against, written by the host in one go.
    assert.equal(SHADOW.DRAWABLE + 4, SHADOW.TARGET_WIDTH);
    assert.equal(SHADOW.TARGET_WIDTH + 4, SHADOW.TARGET_HEIGHT);
    assert.equal(SHADOW.TARGET_HEIGHT + 4, SHADOW.CLIP_PLANES);
    assert.equal(SHADOW.CLIP_PLANES + 4, SHADOW.VALIDATED);
    assert.equal(SHADOW.VALIDATED + SHADOW.VALIDATED_TABLES * SHADOW.VALIDATED_SLOTS * 4,
        SHADOW.LOCK_RING);
    // The lock routine's own, which the host only reads.
    assert.equal(SHADOW.LOCK_RING_CAPACITY & (SHADOW.LOCK_RING_CAPACITY - 1), 0);
    assert.equal(SHADOW.LOCK_RING + SHADOW.LOCK_RING_CAPACITY * 4, SHADOW.COOPERATIVE);
    assert.equal(SHADOW.COOPERATIVE + 4, SHADOW.ELSEWHERE);
    assert.equal(SHADOW.ELSEWHERE + 4, SHADOW.FVF_STRIDES);
    assert.equal(SHADOW.FVF_STRIDES + SHADOW.FVF_STRIDE_PAIRS * 8, SHADOW.STATE_BLOCKS);
    // A bit per token, of the blocks held and of those holding what a draw checks.
    assert.equal(SHADOW.STATE_BLOCKS + SHADOW.STATE_BLOCK_TOKENS / 8, SHADOW.STATE_BLOCK_DRAWS);
    assert.equal(SHADOW.STATE_BLOCK_DRAWS + SHADOW.STATE_BLOCK_TOKENS / 8, SHADOW.HELD);
    // The device's lock, a word the routines take with xchg: aligned.
    assert.equal(SHADOW.HELD % 4, 0);
    assert.equal(SHADOW.HELD + 4, SHADOW.SHADERS);
    assert.equal(SHADOW.SHADERS + 8, SHADOW.SHADERS_VALID);
    assert.equal(SHADOW.SHADERS_VALID + 4, SHADOW.TARGETS);
    // Two pairs of the target getters, a pointer and a count's word each.
    assert.equal(SHADOW.TARGETS + 16, SHADOW.TARGETS_VALID);
    // Why routines left for the host, counted by the routines.
    assert.equal(SHADOW.TARGETS_VALID + 4, SHADOW.LEFT_HELD);
    assert.equal(SHADOW.LEFT_HELD + 4, SHADOW.LEFT_FULL);
    assert.equal(SHADOW.LEFT_FULL + 4, SHADOW.LEFT_CHECKS);
    // The bytes the moves copied, two words.
    assert.equal(SHADOW.LEFT_CHECKS + 4, SHADOW.MOVE_COPIED);
    assert.equal(SHADOW.MOVE_COPIED + 8, SHADOW.CREATION);
    // The creation parameters, four dwords, and the scissor rectangle, four.
    assert.equal(SHADOW.CREATION + 16, SHADOW.SCISSOR);
    assert.equal(SHADOW.SCISSOR + 16, SHADOW.SIZE);
    assert.equal(BUFFER.QUEUED + 4, BUFFER.SPARES);
    // A dynamic buffer's other storages, then whether each is the guest's to move onto.
    assert.equal(BUFFER.SPARES + BUFFER.SPARE_COUNT * 4, BUFFER.SPARE_FREE);
    assert.equal(BUFFER.SPARE_FREE + BUFFER.SPARE_COUNT * 4, BUFFER.SIZE);
    assert.equal(TEXTURE.LEVELS + TEXTURE.LEVEL_SLOTS * 4, TEXTURE.DEVICE);
    assert.deepEqual([TEXTURE.WIDTH, TEXTURE.HEIGHT, TEXTURE.DEPTH, TEXTURE.LOCKS],
        [TEXTURE.DEVICE + 4, TEXTURE.DEVICE + 8, TEXTURE.DEVICE + 12, TEXTURE.DEVICE + 16]);
    assert.equal(TEXTURE.LOCKS + TEXTURE.LEVEL_SLOTS * 4, TEXTURE.SIZE);
    // The words a level's routines share with a buffer's, where a buffer's block has them.
    assert.deepEqual([LEVEL.LOCKED, LEVEL.LOCK_FLAGS, LEVEL.DEVICE, LEVEL.QUEUED],
        [BUFFER.LOCKED, BUFFER.LOCK_FLAGS, BUFFER.DEVICE, BUFFER.QUEUED]);
    assert.equal(LEVEL.BOX + 24, LEVEL.SIZE);
    // A displacement of a byte reaches every word of it.
    assert.ok(LEVEL.SIZE <= 128 && TEXTURE.DEPTH < 128 && SURFACE.OWNER < 128);
    assert.deepEqual([SURFACE.OWNER, SURFACE.SIZE], [SURFACE.LEVEL + 4, SURFACE.LEVEL + 8]);
    // Enough for the longest chain a texture of this era can have: a 32768
    // texel side is sixteen levels, and no device of the era reports one.
    assert.ok(TEXTURE.LEVEL_SLOTS >= 14);
    assert.ok(TEXTURE.SIZE <= 4096, 'a texture block comes out of one page with others');
});

test('the routines end in a jump to their own trap, and check the flag first', ()=>{
    const rs = getRenderStateCode(0x20000, 0x105000);
    assert.deepEqual([...rs.slice(0, 7)], [0x8b, 0x4c, 0x24, 0x04, 0x8b, 0x49, 0x04],
        'this, then the block one word past it');
    assert.deepEqual([...rs.slice(7, 9)], [0x85, 0xc9], 'a block at all');
    assert.equal(rs[9], 0x74, 'jz to the slow path');
    assert.deepEqual([...rs.slice(11, 17)], [0xf7, 0x01, FLAG_SLOW_PATH | FLAG_STALE, 0, 0, 0],
        'the flags: a getter waits for the host while what it reads may be stale');
    assert.equal(rs[17], 0x75, 'jnz to the slow path');
    assert.equal(rs[rs.length - 5], 0xe9);
    const rel = new DataView(rs.buffer).getInt32(rs.length - 4, true);
    assert.equal(0x20000 + rs.length + rel, 0x105000, 'the jump lands on the trap');
    // Every short branch lands inside the routine, at an instruction boundary
    // the assembler laid out: the slow label is the jump at the end.
    const slow = rs.length - 5;
    assert.equal(9 + 2 + rs[10], slow, 'jz reaches the slow path');
    assert.equal(17 + 2 + rs[18], slow, 'jnz reaches the slow path');

    // Each routine pops exactly its arguments, which is the one thing a
    // wrong count does silently: the caller returns into an argument.
    /** @type {Record<string, [Uint8Array, number]>} */
    const rets = {
        renderState: [rs, 12],
        transform: [getTransformCode(0x20100, 0x105010), 12],
        lock: [lockCode(0x20200, 0x105020), 20],
        unlock: [unlockCode(0x20300, 0x105030), 4],
        stageState: [getTextureStageStateCode(0x20400, 0x105040, STAGE_STATE_TYPES), 16],
    };
    /** Where `bytes` first are in `code`, or -1. @param {Uint8Array} code @param {number[]} bytes */
    const find = (code, bytes)=>[...code].findIndex((_, at)=>bytes
        .every((byte, i)=>code[at + i] === byte));
    /** @param {number} value */
    const le = value=>[...new Uint8Array(Uint32Array.of(value).buffer)];
    for (const [name, [code, popped]] of Object.entries(rets))
    {
        assert.equal(code[code.length - 5], 0xe9, `${name} ends in the jump`);
        assert.notEqual(find(code, [0x31, 0xc0, 0xc2, popped, 0x00]), -1,
            `${name} answers D3D_OK and pops ${popped}`);
        assert.deepEqual([...code.slice(0, 7)], [...rs.slice(0, 7)], `${name} starts the same`);
    }
    const lock = rets.lock[0];
    const unlock = rets.unlock[0];
    // The two buffer routines take the device's lock, through EDX, before
    // they look at the buffer.
    const takeLock = [0xb8, ...le(1), 0x87, 0x82, ...le(SHADOW.HELD), 0x85, 0xc0];
    assert.ok(find(lock, takeLock) > 0 && find(lock, takeLock) < 40, 'the lock takes it first');
    assert.ok(find(unlock, takeLock) > 0 && find(unlock, takeLock) < 30,
        'and so does the unlock');
    // They count the call in the device's block and let the lock go last --
    // before the lock writes the program's pointer, which may fault.
    const counted = find(lock, [0xff, 0x83, ...le(SHADOW.LOCK_CALLS)]);
    assert.notEqual(counted, -1, 'the lock counts the call');
    // With a locked store: on several executors an atomic one, which orders
    // what the routine wrote under the lock before it for whoever takes it next.
    assert.deepEqual([...lock.slice(counted + 6, counted + 14)],
        [0xf0, 0x83, 0xa3, ...le(SHADOW.HELD), 0x00], 'then lets the device go');
    assert.deepEqual([...lock.slice(counted + 14, counted + 21)],
        [0x8b, 0x5c, 0x24, 0x14, 0x89, 0x03, 0x5b], 'then answers the pointer and pops');
    const uncounted = find(unlock, [0xff, 0x82, ...le(SHADOW.UNLOCK_CALLS)]);
    assert.notEqual(uncounted, -1, 'the unlock counts the call');
    assert.deepEqual([...unlock.slice(uncounted + 6, uncounted + 14)],
        [0xf0, 0x83, 0xa2, ...le(SHADOW.HELD), 0x00], 'then lets the device go');
    // A refused unlock lets it go too, on its way to the host.
    assert.deepEqual([...unlock.slice(unlock.length - 13, unlock.length - 5)],
        [0xf0, 0x83, 0xa2, ...le(SHADOW.HELD), 0x00], 'and so does the way to the host');

    // The level getter refuses a level the texture has not got, and reads
    // the count out of the block rather than assuming the table's length is it.
    const level = getSurfaceLevelCode(0x20a00, 0x1050a0);
    assert.deepEqual([...level.slice(0, 7)], [...rs.slice(0, 7)],
        'the level getter starts the same');
    assert.deepEqual([...level.slice(11, 17)], [0xf7, 0x01, FLAG_SLOW_PATH, 0, 0, 0]);
    assert.deepEqual([...level.slice(19, 26)],
        [0x8b, 0x44, 0x24, 0x08, 0x3b, 0x41, TEXTURE.LEVEL_COUNT],
        'the level, against the count in the block');
    assert.deepEqual([...level.slice(level.length - 13, level.length - 5)],
        [0xb8, 0x6c, 0x08, 0x76, 0x88, 0xc2, 12, 0x00],
        'D3DERR_INVALIDCALL for a level the texture has not got');
    assert.deepEqual([...level.slice(level.length - 18, level.length - 13)],
        [0x31, 0xc0, 0xc2, 12, 0x00], 'D3D_OK, popping its three arguments');
    assert.equal(level[level.length - 5], 0xe9);
    assert.equal(0x20a00 + level.length
        + new DataView(level.buffer).getInt32(level.length - 4, true), 0x1050a0,
    'the jump lands on the trap');

    // The stage-state getter answers exactly the types it is given: a bit
    // per type, tested before the stage.
    const tss = rets.stageState[0];
    const at = [...tss].findIndex((byte, i)=>byte === 0xba
        && new DataView(tss.buffer).getUint32(i + 1, true) === STAGE_STATE_TYPES);
    assert.notEqual(at, -1, 'the mask is an immediate in the routine');
    assert.deepEqual([...tss.slice(at + 5, at + 8)], [0x0f, 0xa3, 0xc2], 'bt edx, eax');
    assert.equal(tss[at + 8], 0x73, 'jnc to the slow path');
});

test('the block is made on first use and mirrors what the device holds', ()=>{
    const m = machine();
    assert.equal(m.shadow.diagnostics().placed, 0);

    const at = m.shadow.address();

    assert.notEqual(at, 0);
    assert.equal(m.shadow.address(), at, 'once');
    assert.equal(at & 0xfff, 0, 'on a page boundary, whatever the heap handed out');
    assert.ok(at + 0x2000 <= 0x1008 + 0x3000, 'both pages are inside what was taken');
    assert.equal(m.shadow.diagnostics().placed, 1);
    assert.equal(m.u32(at + SHADOW.RENDER_STATES + 8 * 4), 3, 'state 8 as the device holds it');
    assert.equal(m.u32(at + SHADOW.RENDER_STATES + 7 * 4), 1);
    assert.equal(m.u32(at + SHADOW.RENDER_STATES + 9 * 4), 0, 'a state the device has not got');
    assert.equal(m.u32(at + SHADOW.RENDER_STATE_VALID), 1 << 7 | 1 << 8 | 1 << 14,
        'and a bit for each state the device answers for, so the getter leaves the rest');
    for (let word = 1; word < SHADOW.RENDER_STATE_COUNT / 32; word++)
    {
        assert.equal(m.u32(at + SHADOW.RENDER_STATE_VALID + word * 4), 0);
    }
    const view = new DataView(m.memory.buffer);
    assert.equal(view.getFloat32(at + SHADOW.TRANSFORMS + 2 * 64 + 4, true), 1, 'VIEW[1]');
    assert.equal(m.u32(at + SHADOW.FLAGS), 0);
    const tss = (/** @type {number} */ stage, /** @type {number} */ type)=>
        m.u32(at + SHADOW.STAGE_STATES + (stage * SHADOW.STAGE_STATE_STRIDE + type) * 4);
    assert.equal(tss(0, D3DTSS.COLOROP), 4, 'stage 0 as the device holds it');
    assert.equal(tss(3, D3DTSS.COLOROP), 1);
    assert.equal(tss(3, D3DTSS.MAGFILTER), 1);
    assert.equal(tss(3, D3DTSS.ADDRESSU), 0, 'a type the device has not got');
    assert.equal(m.u32(at + SHADOW.COMMANDS), 0, 'a device without commands has no ring');
});

test('the slow-path flag is the host\'s, and a re-mirror brings the block to the device', ()=>{
    const m = machine();
    const at = m.shadow.address();

    m.shadow.slowPath(true);
    assert.equal(m.u32(at + SHADOW.FLAGS), FLAG_SLOW_PATH);
    assert.equal(m.shadow.diagnostics().slowPath, 1);
    m.shadow.slowPath(false);
    assert.equal(m.u32(at + SHADOW.FLAGS), 0);
    assert.equal(m.shadow.diagnostics().slowPath, 0);

    // The host changed state on its own: a state block applied, a reset.
    m.device.states.set(8, 77);
    m.device.transforms.set(3, Float32Array.from({ length: 16 }, ()=>9));
    m.device.stageStates[1].set(D3DTSS.COLOROP, 6);
    m.shadow.remirror();

    assert.equal(m.u32(at + SHADOW.RENDER_STATES + 8 * 4), 77);
    const view = new DataView(m.memory.buffer);
    assert.equal(view.getFloat32(at + SHADOW.TRANSFORMS + 3 * 64, true), 9);
    assert.equal(m.u32(at + SHADOW.STAGE_STATES
        + (SHADOW.STAGE_STATE_STRIDE + D3DTSS.COLOROP) * 4), 6);
});

test('a re-mirror of what a block named, or a transform the host multiplied, reads only that',
    ()=>{
        const m = machine();
        const at = m.shadow.address();
        /** @type {string[]} */
        const asked = [];
        const { GetRenderState, GetTransform, GetTextureStageState } = m.device;
        /** @param {number} state @param {{ value?: number }} out */
        m.device.GetRenderState = (state, out)=>{
            asked.push(`rs ${state}`);
            return GetRenderState(state, out);
        };
        /** @param {number} type @param {{ matrix?: ArrayLike<number> }} out */
        m.device.GetTransform = (type, out)=>{
            asked.push(`tr ${type}`);
            return GetTransform(type, out);
        };
        /** @param {number} stage @param {number} type @param {{ value?: number }} out */
        m.device.GetTextureStageState = (stage, type, out)=>{
            asked.push(`tss ${stage}.${type}`);
            return GetTextureStageState(stage, type, out);
        };
        const view = new DataView(m.memory.buffer);
        const tss = (/** @type {number} */ stage, /** @type {number} */ type)=>
            m.u32(at + SHADOW.STAGE_STATES + (stage * SHADOW.STAGE_STATE_STRIDE + type) * 4);

        // The host changed states of each kind; a block names one of each.
        m.device.states.set(7, 5);
        m.device.states.set(8, 6);
        m.device.transforms.set(256, Float32Array.from({ length: 16 }, ()=>2));
        m.device.transforms.set(2, Float32Array.from({ length: 16 }, ()=>3));
        m.device.stageStates[2].set(D3DTSS.COLOROP, 9);
        m.device.stageStates[4].set(D3DTSS.COLOROP, 5);
        const before = tss(4, D3DTSS.COLOROP);
        m.shadow.remirror({
            renderStates: [8, 300],
            transforms: [256, 260],
            stageStates: [(2 << 8) | D3DTSS.COLOROP, (8 << 8) | D3DTSS.COLOROP],
        });
        assert.deepEqual(asked, ['rs 8', 'tr 256', `tss 2.${D3DTSS.COLOROP}`],
            'one read each, and none for what the block has no room for');
        assert.equal(m.u32(at + SHADOW.RENDER_STATES + 8 * 4), 6, 'the state named');
        assert.equal(m.u32(at + SHADOW.RENDER_STATES + 7 * 4), 1, 'a state not named');
        assert.equal(view.getFloat32(at + SHADOW.TRANSFORMS + 24 * 64, true), 2, 'WORLD');
        assert.equal(view.getFloat32(at + SHADOW.TRANSFORMS + 2 * 64 + 4, true), 1,
            'VIEW not read');
        assert.equal(tss(2, D3DTSS.COLOROP), 9);
        assert.equal(tss(4, D3DTSS.COLOROP), before, 'a stage state not named');

        // A transform the host multiplied on its own.
        asked.length = 0;
        m.shadow.refreshTransform(2);
        m.shadow.refreshTransform(24);
        assert.deepEqual(asked, ['tr 2'], 'a type the block has no slot for is not read');
        assert.equal(view.getFloat32(at + SHADOW.TRANSFORMS + 2 * 64 + 60, true), 3);

        // Every stage state, when that is what is asked.
        asked.length = 0;
        m.shadow.remirror({ stageStates: true });
        assert.equal(asked.length, SHADOW.STAGE_COUNT * SHADOW.STAGE_STATE_STRIDE);
        assert.equal(tss(4, D3DTSS.COLOROP), 5);
    });

test('a buffer gets a block on its own page, naming its bytes and its device', ()=>{
    const m = machine();
    const vb = fakeBuffer(0x8000, 0x100);
    const ib = fakeBuffer(0x9000, 0x40);

    const block = m.shadow.attachBuffer(vb);
    assert.notEqual(block, 0);
    assert.equal(m.shadow.attachBuffer(vb), block, 'once');
    assert.equal(block & 0xfff, 0, 'the first of its page');
    assert.notEqual(block >>> 12, m.shadow.address() >>> 12, 'not the device\'s page');
    assert.equal(m.u32(block + BUFFER.BASE), 0x8000);
    assert.equal(m.u32(block + BUFFER.LENGTH), 0x100);
    assert.equal(m.u32(block + BUFFER.LOCKED), 0);
    assert.equal(m.u32(block + BUFFER.DEVICE), m.shadow.address());
    assert.equal(m.shadow.attachBuffer(ib), block + BUFFER.SIZE, 'the next carved from the page');
    assert.equal(m.shadow.diagnostics().buffers, 2);
});

test('a block above 2 GB is the one the guest hands back: its unlock reaches the device', ()=>{
    // The page a block was carved from came back as a signed number past
    // 2 GB, and the host's map of blocks was keyed by it; the guest puts the
    // unsigned word on the ring, so no unlock was ever found, and a menu's
    // text drew from vertex buffers never sent.
    const m = machine({ base: 0x80000000 });
    const at = m.shadow.address();
    const vb = fakeBuffer(0x8000, 0x100);
    const block = m.shadow.attachBuffer(vb);
    assert.ok(at >= 0x80000000 && block >= 0x80000000, 'both unsigned, above 2 GB');
    m.put32(block + BUFFER.FROM, 0);
    m.put32(block + BUFFER.TO, 0x40);
    m.put32(at + SHADOW.RING, block);
    m.put32(at + SHADOW.RING_HEAD, 1);
    m.shadow.sync();
    assert.deepEqual(vb.calls, ['lock 0+64 0x0', 'unlock']);
    assert.deepEqual(m.shadow.diagnostics().settled,
        { sent: 1, unknown: 0, released: 0, unattached: 0 });
});

test('a lock and unlock taken in the guest are replayed before the host goes on', ()=>{
    const m = machine();
    const at = m.shadow.address();
    const vb = fakeBuffer(0x8000, 0x100);
    const block = m.shadow.attachBuffer(vb);

    // What the guest routines leave behind: a range, its flags, and the
    // block on the ring once the lock is released.
    m.put32(block + BUFFER.FROM, 16);
    m.put32(block + BUFFER.TO, 48);
    m.put32(block + BUFFER.LOCK_FLAGS, 0x2000);
    m.put32(at + SHADOW.LOCK_CALLS, 1);
    m.put32(at + SHADOW.RING, block);
    m.put32(at + SHADOW.RING_HEAD, 1);
    m.put32(at + SHADOW.UNLOCK_CALLS, 1);
    m.shadow.sync();

    assert.deepEqual(vb.calls, ['lock 16+32 0x2000', 'unlock']);
    assert.equal(m.u32(at + SHADOW.RING_HEAD), 0, 'the ring is the host\'s to empty');
    assert.equal(m.u32(block + BUFFER.FROM), 0, 'and the range is spent');
    assert.equal(m.u32(block + BUFFER.TO), 0);
    assert.equal(m.u32(block + BUFFER.LOCK_FLAGS), 0);
    assert.equal(m.shadow.diagnostics().lockCalls, 1);
    assert.equal(m.shadow.diagnostics().unlockCalls, 1);

    // The same block twice on the ring, from two lock-unlock pairs between
    // entries: one replay of the union, and the second entry finds nothing.
    m.put32(block + BUFFER.FROM, 0);
    m.put32(block + BUFFER.TO, 0x100);
    m.put32(at + SHADOW.RING, block);
    m.put32(at + SHADOW.RING + 4, block);
    m.put32(at + SHADOW.RING_HEAD, 2);
    m.put32(at + SHADOW.UNLOCK_CALLS, 2);
    m.shadow.sync();
    assert.deepEqual(vb.calls.slice(2), ['lock 0+256 0x0', 'unlock']);
    assert.equal(m.shadow.diagnostics().unlockCalls, 2);
});

test('a lock the guest holds across an entry is held by the host until the guest lets go', ()=>{
    const m = machine();
    const at = m.shadow.address();
    const vb = fakeBuffer(0x8000, 0x100);
    const block = m.shadow.attachBuffer(vb);

    // Locked in the guest, then a crossing: what the range held reaches the
    // buffer now, for the draws that read it, and the host locks again,
    // keeping it, so that a lock through the host's own path is refused as
    // the real interface would.
    m.put32(block + BUFFER.LOCKED, 1);
    m.put32(block + BUFFER.FROM, 0);
    m.put32(block + BUFFER.TO, 64);
    m.put32(at + SHADOW.LOCK_CALLS, 1);
    m.shadow.settleBuffer(vb);
    assert.deepEqual(vb.calls, ['lock 0+64 0x0', 'unlock', 'lock 0+64 0x1000']);
    assert.equal(vb.Lock(0, 0, {}), -1, 'the real buffer is locked');
    vb.calls.length = 0;

    // Unlocked in the guest, re-locked, unlocked again, all before the next
    // entry: the held lock ends, the new range is replayed, and nothing is
    // held after.
    m.put32(block + BUFFER.LOCKED, 0);
    m.put32(block + BUFFER.FROM, 64);
    m.put32(block + BUFFER.TO, 128);
    m.put32(at + SHADOW.RING, block);
    m.put32(at + SHADOW.RING_HEAD, 1);
    m.put32(at + SHADOW.UNLOCK_CALLS, 1);
    m.shadow.sync();
    assert.deepEqual(vb.calls, ['unlock', 'lock 64+64 0x0', 'unlock']);
    assert.equal(vb.Lock(0, 0, {}), 0, 'free again');
    vb.Unlock();
});

test('a lock the host took itself is one the guest routine sees', ()=>{
    const m = machine();
    const vb = fakeBuffer(0x8000, 0x100);
    const block = m.shadow.attachBuffer(vb);

    m.shadow.noteLocked(vb, true);
    assert.equal(m.u32(block + BUFFER.LOCKED), 1, 'the guest routine will refuse a second lock');
    m.shadow.noteLocked(vb, false);
    assert.equal(m.u32(block + BUFFER.LOCKED), 0);

    // A buffer the program released with an unlock still on the ring is
    // left alone: its storage is gone.
    const at = m.shadow.address();
    vb.refCount = 0;
    m.put32(block + BUFFER.FROM, 0);
    m.put32(block + BUFFER.TO, 16);
    m.put32(at + SHADOW.RING, block);
    m.put32(at + SHADOW.RING_HEAD, 1);
    m.shadow.sync();
    assert.deepEqual(vb.calls, []);
    assert.equal(m.shadow.diagnostics().buffers, 0);
});


test('a sync before the block exists is nothing', ()=>{
    const m = machine({ commands: true });
    m.shadow.sync();
    m.shadow.remirror();
    m.shadow.refreshTransform(256);
    m.shadow.slowPath(true);
    m.shadow.settleBuffer(fakeBuffer(0, 16));
    m.shadow.noteLocked(fakeBuffer(0, 16), true);
    assert.equal(m.reads.memory, 0);
    assert.deepEqual(m.taken, []);
    assert.equal(m.shadow.diagnostics().placed, 0);
});

test('an entry with nothing to do reads its few words in place and copies none', ()=>{
    // The block is looked at on every device call; with a dword reader an
    // entry after nothing was unlocked or recorded costs the ring's head,
    // the draw flag and the command ring's head, and no view.
    const m = machine({ readU32: true, commands: true });
    m.shadow.address();
    const before = m.reads.memory;
    m.shadow.sync();
    m.shadow.sync();
    assert.equal(m.reads.memory, before, 'no copy of the block for a call that changed nothing');
    // Each entry under the device's lock: taken (a swap of HELD), let go
    // (HELD read, then swapped back); this memory's swap reads the word too.
    const entry = [SHADOW.HELD, SHADOW.RING_HEAD, SHADOW.DRAWS_PENDING, SHADOW.COMMAND_HEAD,
        SHADOW.HELD, SHADOW.HELD];
    assert.deepEqual(m.reads.words, [...entry, ...entry]);

    // Without a ring, the ring's head is all.
    const bare = machine({ readU32: true });
    bare.shadow.address();
    bare.shadow.sync();
    assert.deepEqual(bare.reads.words, [SHADOW.HELD, SHADOW.RING_HEAD, SHADOW.HELD, SHADOW.HELD]);

    // The device lock covers both counts and every slot until the ring is empty.
    const vb = fakeBuffer(0x8000, 0x100);
    const block = bare.shadow.attachBuffer(vb);
    const at = bare.shadow.address();
    bare.put32(block + BUFFER.FROM, 0);
    bare.put32(block + BUFFER.TO, 16);
    bare.put32(at + SHADOW.RING, block);
    bare.put32(at + SHADOW.RING_HEAD, 1);
    bare.reads.regions.length = 0;
    bare.reads.words.length = 0;
    bare.shadow.sync();
    assert.deepEqual(bare.reads.regions, []);
    assert.deepEqual(bare.reads.words.slice(0, 5), [SHADOW.HELD, SHADOW.RING_HEAD,
        SHADOW.LOCK_CALLS, SHADOW.UNLOCK_CALLS, SHADOW.RING]);
    assert.deepEqual(vb.calls, ['lock 0+16 0x0', 'unlock']);
});

/**
 * A record as a command routine writes it: the slot, the length, the arguments.
 *
 * @param {number} slot @param {number[]} args
 */
const record = (slot, args)=>[slot, COMMAND.ARGS + 4 * args.length, ...args];

test('the command ring is made with the block, and its whole records are taken in order', ()=>{
    const m = machine({ commands: true });
    const at = m.shadow.address();
    const ring = m.u32(at + SHADOW.COMMANDS);
    assert.notEqual(ring, 0, 'a device with commands has a ring');
    assert.equal(ring & 0xfff, 0, 'on pages of its own');
    assert.notEqual(ring >>> 12, at >>> 12);
    const bytes = m.u32(at + SHADOW.COMMAND_BYTES);
    assert.ok(bytes >= 0x8000);

    /** @param {number} from @param {number[]} words */
    const write = (from, words)=>words.forEach((word, i)=>m.put32(ring + from + i * 4, word));
    // Two records, then one whose space was taken and whose length is not
    // there yet: a routine another thread is in the middle of.
    const first = record(7, [1, 2]);
    const second = record(9, [3]);
    const third = record(11, [4, 5, 6]);
    write(0, first);
    write(16, second);
    write(28, [third[0], 0, ...third.slice(2)]);
    m.put32(at + SHADOW.COMMAND_HEAD, 28 + 20);
    m.put32(at + SHADOW.DRAWS_PENDING, 1);
    m.shadow.sync();
    assert.deepEqual(m.taken, [[...first, ...second]], 'the whole ones, in order');
    assert.equal(m.u32(at + SHADOW.DRAWS_PENDING), 0, 'the draws are the host\'s now');
    assert.equal(m.shadow.diagnostics().commandCalls, 2);

    m.shadow.sync();
    assert.equal(m.taken.length, 1, 'the one not yet whole is left');
    m.put32(ring + 28 + COMMAND.BYTES, third[1]);
    m.shadow.sync();
    assert.deepEqual(m.taken[1], third, 'and taken once it is');
    assert.equal(m.shadow.diagnostics().commandCalls, 3);
    assert.deepEqual(m.divergences, []);

    // A head that went back is no head the routines leave.
    m.put32(at + SHADOW.COMMAND_HEAD, 16);
    m.shadow.sync();
    assert.equal(m.taken.length, 2);
    assert.match(m.divergences[0], /commands.*head went back/);
    assert.equal(m.shadow.diagnostics().refused, 1);
});

test('a count is settled with the ring taken only when what waits can bind or unbind it', ()=>{
    // A texture let go of mid-frame played a frame's records for nothing.
    const m = machine({ commands: true });
    const at = m.shadow.address();
    const ring = m.u32(at + SHADOW.COMMANDS);
    const texture = 0x5000;
    const other = 0x6000;
    const free = { counter: { held: 0 } };
    // A record that binds the other one, written where the routines would.
    const append = ()=>{
        const head = m.u32(at + SHADOW.COMMAND_HEAD);
        record(7, [0, other]).forEach((word, i)=>m.put32(ring + head + i * 4, word));
        m.put32(at + SHADOW.COMMAND_HEAD, head + 16);
    };
    append();
    m.shadow.syncFor(free, new Set([texture]));
    assert.equal(m.taken.length, 0, 'no record names it: the ring waits');
    m.shadow.syncFor(free, undefined);
    assert.equal(m.taken.length, 1, 'where it was published is not known: taken');

    /** @param {object} object @param {Set<number>} pointers */
    const takes = (object, pointers)=>{
        append();
        const before = m.taken.length;
        m.shadow.syncFor(object, pointers);
        const took = m.taken.length > before;
        m.shadow.sync();
        return took;
    };
    assert.equal(takes(free, new Set([texture])), false);
    assert.equal(takes(free, new Set([texture, other])), true,
        'a record names one of its pointers');
    assert.equal(takes({ counter: { held: 1 } }, new Set([texture])), true, 'bound now');
    assert.equal(takes({ counter: { held: 0 }, container: {} }, new Set([texture])), true,
        'a level, counted with its container');
    assert.equal(takes({ counter: {} }, new Set([texture])), true, 'a count that does not say');
    m.put32(at + SHADOW.FLAGS, FLAG_STALE);
    assert.equal(takes(free, new Set([texture])), true, 'a state block applied in the ring');
    m.put32(at + SHADOW.FLAGS, 0);
    assert.equal(takes(free, new Set([texture])), false);
    assert.deepEqual(m.divergences, []);
});

test('a buffer the guest holds locked is sent only when the ring has calls that may read it', ()=>{
    // Sent at every entry, the held range was read again at each of
    // thousands of host calls a frame.
    const m = machine({ commands: true });
    const vb = Object.assign(fakeBuffer(0x8000, 0x100), { usage: 0x200 });
    const block = m.shadow.attachBuffer(vb);
    const at = m.shadow.address();
    // As the lock routine leaves a lock with neither flag: the range, the
    // flags, the block in its ring and its count.
    m.put32(block + BUFFER.LOCKED, 1);
    m.put32(block + BUFFER.FROM, 0);
    m.put32(block + BUFFER.TO, 16);
    m.put32(block + BUFFER.LOCK_FLAGS, LOCK_IN_PLACE);
    m.put32(at + SHADOW.LOCK_RING, block);
    m.put32(at + SHADOW.LOCK_CALLS, 1);
    m.shadow.sync();
    m.shadow.sync();
    assert.deepEqual(vb.calls, [], 'nothing in the ring: nothing to send');
    const ring = m.u32(at + SHADOW.COMMANDS);
    record(7, [1, 2]).forEach((word, i)=>m.put32(ring + i * 4, word));
    m.put32(at + SHADOW.COMMAND_HEAD, 16);
    // The counts equal, as after an unlock the routines made: nothing is held.
    m.put32(at + SHADOW.UNLOCK_CALLS, 1);
    m.shadow.sync();
    assert.deepEqual(vb.calls, [], 'no lock held: none looked at');
    record(7, [1, 2]).forEach((word, i)=>m.put32(ring + 16 + i * 4, word));
    m.put32(at + SHADOW.COMMAND_HEAD, 32);
    m.put32(at + SHADOW.LOCK_RING + 4, block);
    m.put32(at + SHADOW.LOCK_CALLS, 2);
    m.shadow.sync();
    assert.deepEqual(vb.calls, ['lock 0+16 0x0', 'unlock'], 'sent before the calls in the ring');
    assert.equal(m.taken.length, 2);
});

test('a static buffer held on its first lock is sent before the ring\'s calls that may read it',
    ()=>{
        // Wine's d3d9 test_draw_mapped_buffer: an index buffer locked once,
        // written and drawn from without an unlock, draws what it holds.
        const m = machine({ commands: true });
        const ib = fakeBuffer(0x8000, 0x100);
        const block = m.shadow.attachBuffer(ib);
        const at = m.shadow.address();
        m.put32(block + BUFFER.LOCKED, 1);
        m.put32(block + BUFFER.FROM, 0);
        m.put32(block + BUFFER.TO, 12);
        m.put32(block + BUFFER.LOCK_FLAGS, 0);
        m.put32(at + SHADOW.LOCK_RING, block);
        m.put32(at + SHADOW.LOCK_CALLS, 1);
        const ring = m.u32(at + SHADOW.COMMANDS);
        record(7, [1, 2]).forEach((word, i)=>m.put32(ring + i * 4, word));
        m.put32(at + SHADOW.COMMAND_HEAD, 16);
        m.shadow.sync();
        assert.deepEqual(ib.calls, ['lock 0+12 0x0', 'unlock'], 'sent before the draw');
    });

test('a held lock is found through the lock routine\'s ring, and past its capacity by a look at'
    + ' every buffer', ()=>{
    const m = machine({ commands: true });
    const vb = Object.assign(fakeBuffer(0x8000, 0x100), { usage: 0x200 });
    const block = m.shadow.attachBuffer(vb);
    const at = m.shadow.address();
    const ring = m.u32(at + SHADOW.COMMANDS);
    let head = 0;
    const draw = ()=>{
        record(7, [1, 2]).forEach((word, i)=>m.put32(ring + head + i * 4, word));
        head += 16;
        m.put32(at + SHADOW.COMMAND_HEAD, head);
    };
    m.put32(block + BUFFER.LOCKED, 1);
    m.put32(block + BUFFER.FROM, 0);
    m.put32(block + BUFFER.TO, 16);
    m.put32(block + BUFFER.LOCK_FLAGS, LOCK_IN_PLACE);
    // More locks than the ring holds since the host last looked: its slots
    // name other blocks now, and only a look at every buffer finds this one.
    const locks = SHADOW.LOCK_RING_CAPACITY + 3;
    for (let n = 0; n < SHADOW.LOCK_RING_CAPACITY; n++)
    {
        m.put32(at + SHADOW.LOCK_RING + n * 4, 0x7770000 + n * 64);
    }
    m.put32(at + SHADOW.LOCK_CALLS, locks);
    m.put32(at + SHADOW.UNLOCK_CALLS, locks - 1);
    draw();
    m.shadow.sync();
    assert.deepEqual(vb.calls, ['lock 0+16 0x0', 'unlock']);
    assert.equal(m.u32(block + BUFFER.LOCK_FLAGS), 0, 'replayed in place, and said so');
    // No lock since, and the buffer dynamic: what it was written with since
    // is the draws' to read at the draw, and the unlock's.
    m.put32(block + BUFFER.TO, 32);
    draw();
    m.shadow.sync();
    assert.deepEqual(vb.calls.slice(2), []);
    assert.deepEqual(m.shadow.diagnostics().held, { replayed: 1, left: 1 });
});

test('a buffer released while it may be held locked is never locked by the host again', ()=>{
    // A dynamic buffer counts as held from its first lock. A program that
    // releases it at a change of its settings, then locks past the lock
    // routine's ring, had the host lock the released buffer at the look at
    // every held one: the played device had dropped it, and stopped.
    const m = machine({ commands: true });
    const vb = Object.assign(fakeBuffer(0x8000, 0x100), { usage: 0x200 });
    const block = m.shadow.attachBuffer(vb);
    const at = m.shadow.address();
    const ring = m.u32(at + SHADOW.COMMANDS);
    m.put32(block + BUFFER.LOCKED, 1);
    m.put32(block + BUFFER.FROM, 0);
    m.put32(block + BUFFER.TO, 16);
    vb.refCount = 0;
    const locks = SHADOW.LOCK_RING_CAPACITY + 3;
    for (let n = 0; n < SHADOW.LOCK_RING_CAPACITY; n++)
    {
        m.put32(at + SHADOW.LOCK_RING + n * 4, 0x7770000 + n * 64);
    }
    m.put32(at + SHADOW.LOCK_CALLS, locks);
    m.put32(at + SHADOW.UNLOCK_CALLS, locks - 1);
    record(7, [1, 2]).forEach((word, i)=>m.put32(ring + i * 4, word));
    m.put32(at + SHADOW.COMMAND_HEAD, 16);
    m.shadow.sync();
    assert.deepEqual(vb.calls, []);
    assert.equal(m.taken.length, 1, 'the ring is taken all the same');
});

test('the ring starts over once the host has read up to a head near its end', ()=>{
    const m = machine({ commands: true });
    const at = m.shadow.address();
    const ring = m.u32(at + SHADOW.COMMANDS);
    const bytes = m.u32(at + SHADOW.COMMAND_BYTES);
    // One record that fills the ring to a little short of its end.
    const length = bytes - 1024;
    m.put32(ring, 5);
    m.put32(ring + COMMAND.BYTES, length);
    m.put32(at + SHADOW.COMMAND_HEAD, length);
    m.shadow.sync();
    assert.equal(m.taken.length, 1);
    assert.equal(m.u32(at + SHADOW.COMMAND_HEAD), 0, 'the head back at the start');
    assert.equal(m.u32(ring + COMMAND.BYTES), 0, 'and what was read zeroed, so no length is stale');

    const next = record(6, [1]);
    next.forEach((word, i)=>m.put32(ring + i * 4, word));
    m.put32(at + SHADOW.COMMAND_HEAD, next[1]);
    m.shadow.sync();
    assert.deepEqual(m.taken[1], next);
});

test('the buffers the guest let go of are settled before the ring\'s calls are made', ()=>{
    // A draw in the ring reads what the program wrote into a buffer it
    // unlocked before the draw: the bytes reach the buffer first.
    const m = machine({ commands: true });
    const at = m.shadow.address();
    const ring = m.u32(at + SHADOW.COMMANDS);
    const vb = fakeBuffer(0x8000, 0x100);
    const { Lock } = vb;
    /**
     * @param {number} offset @param {number} size
     * @param {{ pBits?: number } | null} out @param {number} [flags]
     */
    vb.Lock = (offset, size, out, flags)=>{
        m.order.push('lock');
        return Lock(offset, size, out, flags);
    };
    const block = m.shadow.attachBuffer(vb);
    m.put32(block + BUFFER.FROM, 0);
    m.put32(block + BUFFER.TO, 64);
    m.put32(at + SHADOW.RING, block);
    m.put32(at + SHADOW.RING_HEAD, 1);
    record(3, [0, 2]).forEach((word, i)=>m.put32(ring + i * 4, word));
    m.put32(at + SHADOW.COMMAND_HEAD, 16);
    m.shadow.sync();
    assert.deepEqual(m.order, ['lock', 'take 4']);
});


/**
 * One entry with a buffer let go of, one still held and a call in the ring;
 * what the buffers and the ring were given, in order.
 *
 * @param {import('./shadow.js').ShadowPhases} [phases]
 */
function entryWithEverything(phases){
    const m = machine({ commands: true, phases });
    const at = m.shadow.address();
    const ring = m.u32(at + SHADOW.COMMANDS);
    const unlocked = fakeBuffer(0x8000, 0x100);
    const held = Object.assign(fakeBuffer(0x9000, 0x100), { usage: 0x200 });
    const first = m.shadow.attachBuffer(unlocked);
    const second = m.shadow.attachBuffer(held);
    m.put32(first + BUFFER.FROM, 0);
    m.put32(first + BUFFER.TO, 64);
    m.put32(at + SHADOW.RING, first);
    m.put32(at + SHADOW.RING_HEAD, 1);
    m.put32(second + BUFFER.LOCKED, 1);
    m.put32(second + BUFFER.FROM, 0);
    m.put32(second + BUFFER.TO, 16);
    m.put32(second + BUFFER.LOCK_FLAGS, LOCK_IN_PLACE);
    // Two locks taken by the routines, one let go of: one is held.
    m.put32(at + SHADOW.LOCK_RING, first);
    m.put32(at + SHADOW.LOCK_RING + 4, second);
    m.put32(at + SHADOW.LOCK_CALLS, 2);
    m.put32(at + SHADOW.UNLOCK_CALLS, 1);
    record(3, [0, 2]).forEach((word, i)=>m.put32(ring + i * 4, word));
    m.put32(at + SHADOW.COMMAND_HEAD, 16);
    m.shadow.sync();
    return { unlocked: unlocked.calls, held: held.calls, taken: m.taken, order: m.order };
}

test('a timed entry opens its parts as phases inside ring-sync, as an untimed one acts', ()=>{
    // The work an entry does before the device method is the cost a profile
    // found only with a browser's trace: each part is a phase of its own
    // when the host call is one being timed. Timed or not, the guest's
    // buffers and the ring are given the same things in the same order.
    /** @type {string[]} */
    const opened = [];
    const timed = entryWithEverything({
        begin: name=>(opened.push(`begin ${name}`), 32),
        end: (name, weight)=>opened.push(`end ${name} x${weight}`),
    });
    assert.deepEqual(opened, [
        'begin ring-sync',
        'begin ring-unlocked', 'end ring-unlocked x32',
        'begin ring-take',
        'begin ring-held', 'end ring-held x32',
        'end ring-take x32',
        'end ring-sync x32',
    ]);

    opened.length = 0;
    const untimed = entryWithEverything({
        begin: name=>(opened.push(`begin ${name}`), 0),
        end: name=>opened.push(`end ${name}`),
    });
    assert.deepEqual(opened, ['begin ring-sync'], 'an untimed call asks once and opens nothing');
    assert.deepEqual(untimed, timed);
    assert.deepEqual(entryWithEverything(), timed, 'nor does a shadow with no phases differ');
    assert.ok(timed.held.length > 0 && timed.unlocked.length > 0 && timed.taken.length === 1,
        'the entry had all three parts to do');
});

test('a timed entry with nothing let go of and no ring opens ring-sync alone', ()=>{
    /** @type {string[]} */
    const opened = [];
    const m = machine({ phases: {
        begin: name=>(opened.push(`begin ${name}`), 32),
        end: name=>opened.push(`end ${name}`),
    } });
    assert.notEqual(m.shadow.address(), 0, 'the block made, so the entry has one to look at');
    m.shadow.sync();
    assert.deepEqual(opened, ['begin ring-sync', 'end ring-sync']);
});

/** @param {number} levels */
const fakeTexture = levels=>({ levels });

test('a texture block says how many levels it has, where its count is, and holds a pointer'
    + ' for each', ()=>{
    const m = machine();
    const texture = fakeTexture(3);
    const block = m.shadow.attachTexture(texture, 0x7000);

    assert.notEqual(block, 0);
    assert.equal(m.shadow.attachTexture(texture, 0x7000), block, 'once');
    assert.equal(m.u32(block + TEXTURE.LEVEL_COUNT), 3);
    assert.equal(m.u32(block + TEXTURE.COUNT), 0x7000);
    for (let level = 0; level < TEXTURE.LEVEL_SLOTS; level++)
    {
        assert.equal(m.u32(block + TEXTURE.LEVELS + level * 4), 0,
            'no level answers until the host has published one');
    }

    m.shadow.noteLevel(texture, 1, 0x7100);
    assert.equal(m.u32(block + TEXTURE.LEVELS + 4), 0x7100);
    assert.equal(m.u32(block + TEXTURE.LEVELS), 0, 'and only that level');
    // A level past the table leaves the table alone rather than writing past it.
    m.shadow.noteLevel(texture, TEXTURE.LEVEL_SLOTS, 0x7200);
    assert.equal(m.u32(block + TEXTURE.SIZE), 0);

    // A texture whose count the host keeps has no word for the routine.
    assert.equal(m.u32(m.shadow.attachTexture(fakeTexture(1)) + TEXTURE.COUNT), 0);
});

test('a Direct3D 9 device\'s render states, stage states and transforms are mirrored for its'
    + ' getters', ()=>{
    // The same block as Direct3D 8's, over a device of the other version:
    // what its getters in the guest read is what the device holds.
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(createDirect3D9(deviceRooms()).CreateDevice({
        swapEffect: D3DSWAPEFFECT9.DISCARD, backBufferCount: 1, backBufferWidth: 64,
        backBufferHeight: 64, backBufferFormat: D3DFMT9.X8R8G8B8,
    }, out), 0);
    const device = out.device;
    assert.equal(device.SetTextureStageState(1, D3DTSS9.COLOROP, 2), 0);
    assert.equal(device.SetTransform(256, Float32Array.from({ length: 16 }, (unused, i)=>i)), 0);
    const memory = new Uint8Array(0x220000);
    const view = new DataView(memory.buffer);
    let free = 0x1008;
    const shadow = createShadow({
        allocate: bytes=>{
            const at = free;
            free += bytes;
            return at;
        },
        guest: portOver(memory),
        device,
        name: 'IDirect3DDevice9',
    });
    const at = shadow.address();
    assert.equal(view.getUint32(at + SHADOW.RENDER_STATES + D3DRS9.CULLMODE * 4, true), 3,
        'the render states of the device are mirrored');
    assert.ok(view.getUint32(at + SHADOW.RENDER_STATE_VALID, true) & 1 << D3DRS9.CULLMODE);
    assert.equal(view.getUint32(at + SHADOW.STAGE_STATES
        + (SHADOW.STAGE_STATE_STRIDE + D3DTSS9.COLOROP) * 4, true), 2);
    assert.equal(view.getFloat32(at + SHADOW.TRANSFORMS + transformSlot(256) * 64 + 12 * 4,
        true), 12);
});

test('a device let go of plays its ring to the end, then gives its memory back, once', ()=>{
    for (const inside of [false, true])
    {
        /** @type {ReturnType<typeof machine>} */
        const m = machine({ commands: true, taking: ()=>{
            if (inside)
            {
                m.shadow.close();
                assert.deepEqual(m.freed, [], 'not while the records are read');
            }
        } });
        const at = m.shadow.address();
        const ring = m.u32(at + SHADOW.COMMANDS);
        [1, 16, 7, 0].forEach((word, i)=>m.put32(ring + i * 4, word));
        m.put32(at + SHADOW.COMMAND_HEAD, 16);
        if (inside)
        {
            m.shadow.sync();
        }
        else
        {
            m.shadow.close();
        }
        assert.equal(m.taken.length, 1, 'the waiting record is made, once');
        assert.deepEqual(m.freed, m.spans);
        m.shadow.close();
        m.shadow.sync();
        assert.deepEqual([m.freed.length, m.shadow.address()], [m.spans.length, 0],
            'nothing is placed or freed again');
    }
});

test('a late answer refreshes the guest before reporting the refused call', async()=>{
    /** @type {any[]} */
    const order = [];
    const shadow = { sync: ()=>order.push('sync'), settled: ()=>order.push('settled') };
    const methods = syncedMethods({
        Present: async(device, args)=>{
            order.push([device, ...args]);
            return -1;
        },
    }, ()=>shadow, (name, value, args)=>order.push([name, value, ...args]));
    const answer = methods.Present(3, [5, 6]);
    assert.deepEqual(order, ['sync', [3, 5, 6]]);
    assert.equal(await answer, -1);
    assert.deepEqual(order, ['sync', [3, 5, 6], 'settled', ['Present', -1, 5, 6]]);
});

test('the devices play in creation order and count only rings ready to play', ()=>{
    /** @type {Map<number, { drain: (least: number) => boolean }>} */
    const live = new Map();
    const rings = createDeviceRings(pointer=>live.get(pointer) ?? null);
    /** @type {number[]} */
    const order = [];
    for (const size of [32, 8, 24])
    {
        live.set(size, { drain(least){
            order.push(size);
            return size >= least;
        } });
        rings.add(size);
    }
    assert.equal(rings.drain(24), 2);
    assert.deepEqual(order, [32, 8, 24]);
    order.length = 0;
    live.delete(8);
    live.set(32, { drain: ()=>!!order.push(64) });
    rings.add(32);
    assert.equal(rings.drain(24), 2);
    assert.deepEqual(order, [24, 64]);
});

test('after a host call the device writes the command checks straight into the guest', async()=>{
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(createDirect3D9(deviceRooms()).CreateDevice({
        swapEffect: D3DSWAPEFFECT9.DISCARD, backBufferCount: 1, backBufferWidth: 64,
        backBufferHeight: 64, backBufferFormat: D3DFMT9.X8R8G8B8,
    }, out), 0);
    const device = out.device;
    const memory = new Uint8Array(0x220000);
    const guest = portOver(memory);
    const shadow = createShadow({ allocate: ()=>0x2000, guest, device });
    const at = shadow.address();
    assert.equal(device.SetScissorRect({ left: 3, top: 5, right: 12, bottom: 30 }), 0);
    const made = await bytesPerCall(shadow.settled);
    assert.equal(guest.u32(at + SHADOW.SCISSOR), 3);
    assert.equal(guest.u32(at + SHADOW.SCISSOR + 12), 30);
    assert.equal(guest.u32(at + SHADOW.TARGET_WIDTH), 64);
    assert.ok(made < 12, `${made} bytes a call`);
});

test('a ring started over keeps the record a routine on another executor took space for meanwhile',
    ()=>{
        // The host has read every record up to a head past the point where it
        // starts the ring over; between its read and the start over, a routine
        // on another executor takes the next eight bytes and writes a record.
        const memory = new Uint8Array(0x20000);
        const words = new DataView(memory.buffer);
        const block = 0x1000;
        const ring = 0x2000;
        const head = COMMAND_RING_BYTES - 1024;
        /** @param {number} at @param {number} slot */
        const write = (at, slot)=>{
            words.setUint32(ring + at + COMMAND.SLOT, slot, true);
            words.setUint32(ring + at + COMMAND.BYTES, 8, true);
        };
        for (let at = 0; at < head; at += 8)
        {
            write(at, 1);
        }
        words.setUint32(block + SHADOW.COMMAND_HEAD, head, true);
        let raced = false;
        /** @type {number[]} */
        const slots = [];
        const reader = createCommandReader({
            block, ring,
            guest: portOver(memory, { compareExchangeU32: (address, expected, value)=>{
                if (!raced)
                {
                    raced = true;
                    write(head, 2);
                    words.setUint32(block + SHADOW.COMMAND_HEAD, head + 8, true);
                }
                const held = words.getUint32(address, true);
                if (held === expected)
                {
                    words.setUint32(address, value, true);
                }
                return held;
            } }),
            take: records=>{
                const taken = new Uint32Array(captureRecords(records).buffer);
                for (let i = 0; i < taken.length; i += 2)
                {
                    slots.push(taken[i]);
                }
                return taken.length / 2;
            },
            refuse: detail=>assert.fail(detail),
        });
        reader.take();
        reader.take();
        assert.equal(raced, true, 'the host started the ring over');
        assert.equal(slots.length, head / 8 + 1, 'every record, the raced one with them');
        assert.equal(slots[slots.length - 1], 2);
        // And once nothing took space past it, the ring starts over.
        reader.take();
        assert.equal(words.getUint32(block + SHADOW.COMMAND_HEAD, true), 0);
    });

test('with the RAM shared, a take reads the ring where it lies: no copy or window of the memory, '
    + 'and the records handed on are the RAM\'s own bytes', ()=>{
    // A window of the memory per word and per take (a view each, and a view
    // of words over it) was the largest share of the engine's garbage in a
    // menu of Doom 3.
    const memory = new Uint8Array(new SharedArrayBuffer(0x20000));
    const words = new DataView(memory.buffer);
    const block = 0x1000;
    const ring = 0x2000;
    let reads = 0;
    /** @type {{ span: any, view: any, place: number }[]} */
    const handed = [];
    /** What the played side and the wire take of the records. */
    const copy = new Uint8Array(32);
    const reader = createCommandReader({
        block, ring,
        shared: ()=>memory, placedRun: address=>address,
        guest: portOver(memory, {
            readU32: address=>{
                reads++;
                return words.getUint32(address, true);
            },
            window: (address, length)=>{
                reads++;
                return memory.subarray(address, address + length);
            },
            loadU32: address=>{
                reads++;
                return words.getUint32(address, true);
            },
        }),
        take: records=>{
            assert.ok(records instanceof GuestSpan && records.within !== null);
            handed.push({ span: records, view: records.within, place: records.place });
            const turn = handed.length - 1;
            assert.equal(commandWord(recordWords(records), wordBase(records) + 6), turn);
            putBytes(copy, 0, records);
            assert.equal(copy[24], turn);
            putBytes(copy, 0, records.subarray(8, 16));
            assert.equal(copy[0], turn);
            return records.length / 8;
        },
        refuse: detail=>assert.fail(detail),
    });
    let head = 0;
    for (let turn = 0; turn < 50; turn++)
    {
        for (let n = 0; n < 4; n++, head += 8)
        {
            words.setUint32(ring + head + COMMAND.SLOT, turn, true);
            words.setUint32(ring + head + COMMAND.BYTES, 8, true);
        }
        words.setUint32(block + SHADOW.COMMAND_HEAD, head, true);
        reader.take();
        reader.take();
    }
    assert.equal(reads, 0, 'nothing read through the memory\'s copy, window or word reads');
    assert.equal(handed.length, 50, 'one hand-over a take that found records');
    assert.equal(handed[0].view.buffer, memory.buffer, 'the RAM\'s own bytes');
    assert.ok(handed.every(({ span, view })=>span === handed[0].span && view === handed[0].view),
        'one record and one view for every take');
    assert.equal(handed[49].view.byteOffset + handed[49].place, ring + 49 * 32,
        'where the records lie');
    assert.equal(reader.queued(), 0);
    assert.equal(reader.holds(word=>word === 7), false, 'nothing waits');
    assert.equal(reads, 0, 'queued and holds read in place too');
});

// In a space the block and the ring lie where the frame table puts them (`placedRun`), not
// at their guest addresses; a reader told nothing of where they lie reads them through the
// memory, never at the guest address as if it were their place.
for (const placed of [true, false])
{
    test(`with the RAM shared, a take reads the block and the ring ${placed
        ? 'where the frame table puts them'
        : 'through the memory, told nothing of where they lie'}`,
    ()=>{
        const memory = new Uint8Array(new SharedArrayBuffer(0x40000));
        const words = new DataView(memory.buffer);
        const [block, ring, moved] = [0x1000, 0x2000, 0x20000];
        /** @type {Uint8Array[]} */
        const handed = [];
        const reader = createCommandReader({
            block, ring, shared: ()=>memory,
            ...placed ? { placedRun: (/** @type {number} */ address)=>address + moved } : {},
            // The memory's own reads go where the frames lie, as the memory layer's do.
            guest: portOver(memory, {
                readU32: address=>words.getUint32(address + moved, true),
                loadU32: address=>words.getUint32(address + moved, true),
                window: (address, length)=>memory.subarray(address + moved,
                    address + moved + length),
                writeU32: (address, value)=>words.setUint32(address + moved, value, true),
            }),
            take: records=>{
                handed.push(captureRecords(records));
                return records.length / 8;
            },
            refuse: detail=>assert.fail(detail),
        });
        words.setUint32(moved + ring + COMMAND.SLOT, 7, true);
        words.setUint32(moved + ring + COMMAND.BYTES, 8, true);
        words.setUint32(moved + block + SHADOW.COMMAND_HEAD, 8, true);
        // What lies at the guest addresses themselves is another's.
        words.setUint32(block + SHADOW.COMMAND_HEAD, 0x7fff0, true);
        reader.take();
        assert.equal(handed.length, 1, 'the record taken');
        assert.equal(new DataView(handed[0].buffer).getUint32(COMMAND.SLOT, true), 7);
    });
}

test('a take in place and a take through the memory hand on the same records, start the ring '
    + 'over alike and count alike, over seeded runs', ()=>{
    for (let seed = 1; seed <= 20; seed++)
    {
        /** @type {{ records: number[][], heads: number[], taken: number, queued: number[] }[]} */
        const seen = [];
        for (const inPlace of [false, true])
        {
            const memory = new Uint8Array(new SharedArrayBuffer(0x20000));
            const words = new DataView(memory.buffer);
            const block = 0x1000;
            const ring = 0x2000;
            let state = seed;
            const next = ()=>(state = (Math.imul(state, 1103515245) + 12345) >>> 0);
            /** @type {number[][]} */
            const records = [];
            const reader = createCommandReader({
                block, ring,
                ...inPlace ? { shared: ()=>memory, placedRun: address=>address } : {},
                guest: portOver(memory),
                take: bytes=>{
                    records.push([...new Uint32Array(captureRecords(bytes).buffer)]);
                    return bytes.length >>> 3;
                },
                refuse: detail=>assert.fail(detail),
            });
            /** @type {number[]} */
            const heads = [];
            /** @type {number[]} */
            const queued = [];
            // Rounds enough to pass the point the ring starts over at, again and again.
            for (let round = 0; round < 400; round++)
            {
                let head = words.getUint32(block + SHADOW.COMMAND_HEAD, true);
                const count = next() % 30;
                for (let n = 0; n < count && head + 16 <= COMMAND_RING_BYTES; n++)
                {
                    const length = next() % 2 === 0 ? 8 : 16;
                    words.setUint32(ring + head + COMMAND.SLOT, next() & 0xffff, true);
                    words.setUint32(ring + head + COMMAND.BYTES, length, true);
                    head += length;
                }
                words.setUint32(block + SHADOW.COMMAND_HEAD, head, true);
                queued.push(reader.queued());
                reader.take();
                heads.push(words.getUint32(block + SHADOW.COMMAND_HEAD, true));
            }
            assert.ok(heads.includes(0), `seed ${seed}: started over`);
            seen.push({ records, heads, taken: reader.taken(), queued });
        }
        assert.deepEqual(seen[1], seen[0], `seed ${seed}: in place as through the memory`);
    }
});

test('the host holds the device while it replays what a routine left, and lets it go after', ()=>{
    // A routine on another executor that finds it held leaves for the host
    // rather than merge a range, or write the unlock ring, under the replay.
    const m = machine({ exchange: ()=>{} });
    const at = m.shadow.address();
    const vb = fakeBuffer(0x8000, 0x100);
    const block = m.shadow.attachBuffer(vb);
    /** @type {number[]} */
    const seen = [];
    const lock = vb.Lock.bind(vb);
    /** @param {number} offset @param {number} size @param {any} out @param {number} [flags] */
    vb.Lock = (offset, size, out, flags)=>{
        seen.push(m.u32(at + SHADOW.HELD));
        return lock(offset, size, out, flags);
    };
    m.put32(block + BUFFER.FROM, 16);
    m.put32(block + BUFFER.TO, 48);
    m.put32(at + SHADOW.RING, block);
    m.put32(at + SHADOW.RING_HEAD, 1);
    m.shadow.sync();
    assert.deepEqual(seen, [HELD_HOST], 'held through the replay');
    assert.equal(m.u32(at + SHADOW.HELD), 0, 'and free after');
    // Its operations nest: one inside another takes it once and lets it go once.
    m.shadow.settled();
    m.shadow.slowPath(true);
    m.shadow.fresh();
    assert.equal(m.u32(at + SHADOW.HELD), 0);
});

test('a routine holding the device is waited for, and one that never lets go is taken from',
    ()=>{
        let tries = 0;
        /** @type {(() => void) | null} */
        let finish = null;
        const m = machine({ exchange: ()=>{
            tries++;
            if (tries === 3)
            {
                finish?.();
            }
        } });
        const at = m.shadow.address();
        // A routine on another executor holds it; it lets go a few looks later.
        m.put32(at + SHADOW.HELD, HELD_GUEST);
        finish = ()=>m.put32(at + SHADOW.HELD, 0);
        m.shadow.sync();
        assert.ok(tries >= 3, 'the host waited for it');
        assert.deepEqual(m.divergences, []);
        assert.equal(m.u32(at + SHADOW.HELD), 0);
        // One whose thread faulted inside never does: taken, and said.
        m.put32(at + SHADOW.HELD, HELD_GUEST);
        finish = null;
        const from = performance.now();
        m.shadow.sync();
        assert.ok(performance.now() - from >= 150, 'after a wait');
        assert.equal(m.divergences.length, 1);
        assert.match(m.divergences[0], /held the device/);
        assert.equal(m.u32(at + SHADOW.HELD), 0, 'and let go after');
    });

test('a page request can release the guest lock without granting nested host calls', ()=>{
    let served = 0;
    const m = machine({ commands: true, pumpMemory(){
        served++;
        assert.equal(m.u32(at), HELD_GUEST);
        assert.throws(()=>m.shadow.sync(), /re-entered/);
        assert.equal(m.shadow.drain(1), false);
        m.put32(at, 0);
        return 1;
    } });
    const at = m.shadow.address() + SHADOW.HELD;
    m.put32(at, HELD_GUEST);
    m.shadow.sync();
    assert.equal(served, 1);
    assert.deepEqual(m.divergences, []);
    assert.equal(m.u32(at), 0);
    m.shadow.sync();
    assert.equal(served, 1, 'no service on an uncontended take');
});

test('cancellation and failed service leave the guest lock and the next take intact', ()=>{
    let cancelled = false;
    const m = machine({ pumpMemory(){
        if (!cancelled)
        {
            throw new Error('lost page');
        }
        return -1;
    } });
    const at = m.shadow.address() + SHADOW.HELD;
    m.put32(at, HELD_GUEST);
    assert.throws(()=>m.shadow.sync(), /lost page/);
    cancelled = true;
    assert.throws(()=>m.shadow.sync(), /cancelled/);
    assert.equal(m.u32(at), HELD_GUEST);
    m.put32(at, 0);
    m.shadow.sync();
    assert.equal(m.u32(at), 0);
});

test('a ring played between turns waits for no routine holding the device: a later turn plays it',
    ()=>{
        // The routine may be stopped on a held page its executor asks the engine's
        // thread about, which a wait here would not answer until the hold is broken.
        let tries = 0;
        const m = machine({ commands: true, exchange: ()=>void tries++ });
        const at = m.shadow.address();
        const ring = m.u32(at + SHADOW.COMMANDS);
        record(7, [1, 2]).forEach((word, i)=>m.put32(ring + i * 4, word));
        m.put32(at + SHADOW.COMMAND_HEAD, 16);
        m.put32(at + SHADOW.HELD, HELD_GUEST);
        tries = 0;
        assert.equal(m.shadow.drain(16), false, 'not played');
        assert.equal(tries, 1, 'one look at the lock, not a wait on it');
        assert.deepEqual(m.divergences, []);
        assert.deepEqual(m.taken, []);
        assert.equal(m.u32(at + SHADOW.HELD), HELD_GUEST, 'the routine\'s still');
        m.put32(at + SHADOW.HELD, 0);
        assert.equal(m.shadow.drain(16), true);
        assert.deepEqual(m.taken, [record(7, [1, 2])]);
        assert.equal(m.u32(at + SHADOW.HELD), 0);
    });

test('a mirror the host writes from the device comes after the calls the ring holds', ()=>{
    // A routine on another executor recorded a call and wrote its mirror
    // while the host made a call of its own: the host's mirror of the device
    // is written once the ring's calls are made, not over the guest's.
    const m = machine({ commands: true });
    const at = m.shadow.address();
    const ring = m.u32(at + SHADOW.COMMANDS);
    m.put32(ring, 7);
    m.put32(ring + COMMAND.BYTES, 16);
    m.put32(ring + COMMAND.ARGS, 1);
    m.put32(ring + COMMAND.ARGS + 4, 2);
    m.put32(at + SHADOW.COMMAND_HEAD, 16);
    m.shadow.settled();
    assert.deepEqual(m.taken, [[7, 16, 1, 2]], 'the ring made first');
    m.shadow.remirror({ renderStates: [] });
    assert.equal(m.taken.length, 1, 'and only once');
});

test('a host mirror writes what it read as it was read, with no second copy', ()=>{
    // The port's copy hands the write the source's window, the bytes where they
    // lie: a mirror that copied them would hand the write another array, and
    // every matrix, viewport and scissor mirrored would cost a copy.
    /** @type {Uint8Array[]} */
    const reads = [];
    /** @type {Uint8Array[]} */
    const writes = [];
    const m = portOver(new Uint8Array(0x4000), {
        // Every word 1: a viewport of some size at the origin.
        readU32: ()=>1,
        writeU32: ()=>{},
        window: (_at, length)=>{
            const bytes = new Uint8Array(length).fill(7);
            reads.push(bytes);
            return bytes;
        },
        writeBytes: (_at, bytes)=>{
            writes.push(bytes);
        },
    });
    assert.equal(HOST_MIRRORS.transform(m, 0x1000, [256, 0x2000]), true, 'the world matrix');
    assert.equal(HOST_MIRRORS.viewport9(m, 0x1000, [0x3000]), true, 'a viewport');
    assert.equal(reads.length, 2);
    assert.deepEqual(writes.map(bytes=>bytes.length), [64, 24]);
    writes.forEach((bytes, i)=>assert.equal(bytes, reads[i], 'written as read'));
});

test('what the takes read is zeroed in pieces by the fill, no buffer of zeros, and all of it'
    + ' before the ring starts over', ()=>{
    const memory = new Uint8Array(0x40000);
    const words = new DataView(memory.buffer);
    const block = 0x1000;
    const ring = 0x2000;
    const bytes = 0x30000;
    const piece = 0x10000;
    /** @type {[number, number, number][]} */
    const fills = [];
    let ringWrites = 0;
    const reader = createCommandReader({
        block, ring, bytes,
        guest: portOver(memory, {
            writeBytes: (address, given)=>{
                ringWrites += address >= ring ? 1 : 0;
                memory.set(given, address);
            },
            fillBytes: (address, value, length)=>{
                fills.push([address, value, length]);
                memory.fill(value, address, address + length);
            },
        }),
        take: records=>records.length / 8,
        refuse: detail=>assert.fail(detail),
    });
    const head = bytes - 1024;
    for (let turn = 0; turn < 3; turn++)
    {
        for (let at = 0; at < head; at += 8)
        {
            words.setUint32(ring + at + COMMAND.SLOT, 1, true);
            words.setUint32(ring + at + COMMAND.BYTES, 8, true);
        }
        // A take short of a piece clears nothing, one past it all that was read, the last the rest.
        for (const [to, cleared] of /** @type {[number, number[][]][]} */ ([[4096, []],
            [piece + 4096, [[ring, 0, piece + 4096]]],
            [piece + 8192, []],
            [head, [[ring + piece + 4096, 0, head - piece - 4096]]]]))
        {
            words.setUint32(block + SHADOW.COMMAND_HEAD, to, true);
            reader.take();
            assert.deepEqual(fills.splice(0), cleared);
        }
        assert.ok(memory.subarray(ring, ring + bytes).every(byte=>byte === 0), 'zeroed');
        assert.equal(words.getUint32(block + SHADOW.COMMAND_HEAD, true), 0, 'started over');
    }
    assert.equal(ringWrites, 0, 'no bytes written into the ring');
});

test('a take reads the block and the ring where the frame table puts them in the shared RAM', ()=>{
    // Their addresses' frame lies a frame up in the RAM (`placedRun`).
    const memory = new Uint8Array(new SharedArrayBuffer(0x30000));
    const words = new DataView(memory.buffer);
    const block = 0x1000;
    const ring = 0x2000;
    const up = 0x10000;
    /** @type {number[]} */
    const slots = [];
    const reader = createCommandReader({
        block, ring,
        shared: ()=>memory,
        placedRun: address=>address + up,
        guest: portOver(memory),
        take: records=>{
            const taken = new Uint32Array(captureRecords(records).buffer);
            for (let i = 0; i < taken.length; i += 2)
            {
                slots.push(taken[i]);
            }
            return taken.length / 2;
        },
        refuse: detail=>assert.fail(detail),
    });
    for (let n = 0; n < 4; n++)
    {
        words.setUint32(up + ring + n * 8 + COMMAND.SLOT, 7 + n, true);
        words.setUint32(up + ring + n * 8 + COMMAND.BYTES, 8, true);
    }
    words.setUint32(up + block + SHADOW.COMMAND_HEAD, 32, true);
    reader.take();
    assert.deepEqual(slots, [7, 8, 9, 10], 'the records where they lie');
});

// The ring's pages are allocated after the block's, which puts them above it only where the
// allocator hands out rising addresses: a block above its ring is read at the block's place
// too, not as if it lay past the ring's.
test('with the RAM shared, a block that lies above its ring is read at the block\'s own place',
    ()=>{
        const memory = new Uint8Array(new SharedArrayBuffer(0x80000));
        const words = new DataView(memory.buffer);
        const [ring, block] = [0x2000, 0x40000];
        // Each placed elsewhere in the RAM, as the frame table may put them.
        const places = new Map([[block, 0x60000], [ring, 0x10000]]);
        /** @type {number[]} */
        const slots = [];
        const reader = createCommandReader({
            block, ring,
            shared: ()=>memory,
            placedRun: address=>/** @type {number} */ (places.get(address)),
            guest: portOver(memory),
            take: records=>{
                const taken = new Uint32Array(captureRecords(records).buffer);
                for (let i = 0; i < taken.length; i += 2)
                {
                    slots.push(taken[i]);
                }
                return taken.length / 2;
            },
            refuse: detail=>assert.fail(detail),
        });
        for (let at = 0; at < 24; at += 8)
        {
            words.setUint32(0x10000 + at + COMMAND.SLOT, 5 + at, true);
            words.setUint32(0x10000 + at + COMMAND.BYTES, 8, true);
        }
        words.setUint32(0x60000 + SHADOW.COMMAND_HEAD, 24, true);
        assert.equal(reader.queued(), 3);
        reader.take();
        assert.deepEqual(slots, [5, 13, 21]);
        assert.equal(words.getUint32(0x60000 + SHADOW.COMMAND_HEAD, true), 24);
    });

test('one split command batch resolves objects and updates from the original guest ranges', ()=>{
    const memory = new Uint8Array(0x7000);
    const guest = portOver(memory, { window(at, length){
        assert.ok((at & 4095) + length <= 4096);
        return memory.subarray(at, at + length);
    } });
    guest.view = ()=>assert.fail('staged a complete ring');
    guest.contiguous = ()=>null;
    const block = 0x300;
    const ring = 0x1ffc;
    const slot = D3D10_COMMANDS.commandSlot('UpdateSubresource');
    const device = {
        /** @param {object} target @param {number} level @param {null} box
         * @param {any} window @param {number} pitch */
        UpdateSubresource(target, level, box, window, pitch){
            assert.equal(target, device);
            const source = viewOf(window);
            assert.ok(source instanceof GuestSpan);
            assert.equal(source.length, pitch);
            assert.deepEqual(captureRecords(source),
                memory.subarray(source.address, source.address + source.length));
            calls.push([source.address, pitch]);
        },
    };
    /** @type {number[][]} */
    const calls = [];
    let at = ring;
    for (const size of [0x2008, 24])
    {
        guest.set32s(at, [slot, 24 + size, 99, size, size, size]);
        for (let i = 0; i < size; i++)
        {
            memory[at + 24 + i] = 31 + i;
        }
        at += 24 + size;
    }
    guest.set32(block + SHADOW.COMMAND_HEAD, at - ring);
    let batches = 0;
    const reader = createCommandReader({
        block, ring, bytes: 0x4000, guest, refuse: detail=>assert.fail(detail),
        take: records=>{
            batches++;
            assert.ok(records instanceof GuestSpan);
            const objects = D3D10_COMMANDS.commandObjects(records, p=>p === 99 ? device : null);
            return D3D10_COMMANDS.runCommands(device, records, objects, name=>assert.fail(name));
        },
    });
    reader.take();
    assert.equal(batches, 1);
    assert.deepEqual(calls, [[ring + 24, 0x2008], [ring + 48 + 0x2008, 24]]);
});

test('a command reader whose frames may move follows them before and during a take', ()=>{
    const memory = new Uint8Array(new SharedArrayBuffer(0x60000));
    const words = new DataView(memory.buffer);
    const block = 0x1000;
    const ring = 0x2000;
    let offset = 0;
    /** @param {number} address */
    const placedRun = address=>address + offset;
    const guest = portOver(memory, {
        readU32: address=>words.getUint32(placedRun(address), true),
        loadU32: address=>words.getUint32(placedRun(address), true),
        window: (address, length)=>memory.subarray(placedRun(address), placedRun(address) + length),
    });
    const reader = createCommandReader({
        block, ring, guest, shared: ()=>memory,
        placedRun: ()=>-1,
        take: records=>{
            assert.ok(records instanceof GuestSpan);
            assert.equal(records.guest.u32(records.address), 77);
            return 1;
        },
        refuse: detail=>assert.fail(detail),
    });
    offset = 0x10000;
    words.setUint32(offset + block + SHADOW.COMMAND_HEAD, 8, true);
    words.setUint32(offset + ring + COMMAND.BYTES, 8, true);
    words.setUint32(offset + ring + COMMAND.SLOT, 77, true);
    assert.equal(reader.waiting(), 8);
    assert.equal(reader.queued(), 1);
    assert.ok(reader.holds(word=>word === 77));
    reader.take(()=>{
        memory.copyWithin(0x20000, offset, offset + 0x10000);
        memory.fill(0, offset, offset + 0x10000);
        offset = 0x20000;
    });
    assert.equal(reader.taken(), 1);
    assert.equal(reader.waiting(), 0);
});

test('command validation, stride pairs and token bits live in the device block', ()=>{
    const m = machine();
    let token = 1;
    let shader = 1;
    let deleted = 0;
    Object.assign(m.device, {
        /** @param {import('./shadow.js').RingWriter} write */
        ringState(write){
            write.draw(1, 64, 16, 4, 1, 0);
            write.validate(0, shader, value=>value !== deleted);
            write.strides(token ? [[0x112, 16], [0x142, 24]] : []);
            write.blocks(visit=>{
                if (token)
                {
                    visit(1, false);
                    visit(7, true);
                    visit(255, true);
                    visit(256, true);
                }
            });
        },
    });
    const at = m.shadow.address();
    const values = ()=>Array.from({ length: SHADOW.VALIDATED_SLOTS },
        (unused, i)=>m.u32(at + SHADOW.VALIDATED + i * 4));
    assert.deepEqual(values(), [1, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal(m.u32(at + SHADOW.FVF_STRIDES + 12), 24);
    assert.equal(m.u32(at + SHADOW.STATE_BLOCKS), 0x82);
    assert.equal(m.u32(at + SHADOW.STATE_BLOCK_DRAWS), 0x80);
    assert.equal(m.u32(at + SHADOW.STATE_BLOCK_DRAWS + 28), 0x80000000);
    // A previous guest entry must survive a host refresh of a different one.
    m.put32(at + SHADOW.VALIDATED + 4, 2);
    for (shader = 3; shader <= 9; shader++)
    {
        m.shadow.settled();
    }
    assert.deepEqual(values(), [2, 3, 4, 5, 6, 7, 8, 9]);
    token = 0;
    shader = 3;
    deleted = 7;
    m.shadow.settled();
    assert.deepEqual(values(), [2, 3, 4, 5, 6, 8, 9, 0]);
    assert.equal(m.u32(at + SHADOW.FVF_STRIDES + 12), 0);
    assert.equal(m.u32(at + SHADOW.STATE_BLOCKS), 0);
    assert.equal(m.u32(at + SHADOW.STATE_BLOCK_DRAWS + 28), 0);
    assert.equal(m.u32(at + SHADOW.HELD), 0);
});

test('a fresh mirror resets the high validity bits and keeps raw viewport depth words', ()=>{
    const m = machine();
    m.device.states.set(255, 0x1234);
    Object.assign(m.device, {
        /** @param {any} out */
        GetViewport(out){
            out.viewport = { X: 8, Y: 16, Width: 640, Height: 480, MinZ: NaN, MaxZ: 1 };
            out.depthWords = [0x7f800123, 0x3f800000];
            return 0;
        },
    });
    const block = m.shadow.address();
    assert.equal(m.u32(block + SHADOW.VIEWPORT + 16), 0x7f800123);
    assert.equal(m.u32(block + SHADOW.VIEWPORT + 20), 0x3f800000);
    assert.equal(m.u32(block + SHADOW.RENDER_STATE_VALID + 28), 0x80000000);
    assert.equal(m.u32(block + SHADOW.RENDER_STATES + 255 * 4), 0x1234);
    m.device.states.delete(255);
    m.shadow.remirror();
    assert.equal(m.u32(block + SHADOW.RENDER_STATE_VALID + 28), 0);
    assert.equal(m.u32(block + SHADOW.RENDER_STATES + 255 * 4), 0);
});

test('a command reader holds its ring from its start to its end, and one refused looks again as'
    + ' the ring starts over', ()=>{
    const memory = new Uint8Array(new SharedArrayBuffer(0x20000));
    const words = new DataView(memory.buffer);
    const [block, ring, bytes] = [0x1000, 0x4000, 0x4000];
    /** What is held now, by its address. @type {Map<number, number>} */
    const held = new Map();
    /** @type {Set<number>} */
    const refused = new Set([ring]);
    /** @type {boolean[]} */
    const inPlace = [];
    const reader = createCommandReader({ block, ring, bytes, longest: bytes / 2,
        guest: portOver(memory),
        shared: ()=>memory,
        placedRun: (address, length)=>{
            if (refused.has(address))
            {
                return -1;
            }
            held.set(address, (held.get(address) ?? 0) + length);
            return address;
        },
        unpinRun: (address, length)=>{
            held.set(address, (held.get(address) ?? 0) - length);
        },
        take: records=>{
            inPlace.push(records instanceof GuestSpan && records.within !== null);
            return 1;
        },
        refuse: detail=>assert.fail(detail) });
    const holds = ()=>[...held].filter(([, length])=>length !== 0);
    assert.deepEqual(holds(), [], 'the block alone is of no use');
    /** One record from `at` that fills the ring to its end, so that it starts over. */
    const fill = ()=>{
        words.setUint32(ring + COMMAND.BYTES, bytes, true);
        words.setUint32(block + SHADOW.COMMAND_HEAD, bytes, true);
        reader.take();
        assert.equal(words.getUint32(block + SHADOW.COMMAND_HEAD, true), 0, 'started over');
    };
    fill();
    refused.clear();
    fill();
    assert.deepEqual(holds(), [[block, SHADOW.SIZE], [ring, bytes]]);
    fill();
    assert.deepEqual(inPlace, [false, false, true]);
    assert.notEqual(reader.blockInPlace(), null);
    reader.close();
    assert.deepEqual(holds(), []);
    assert.equal(reader.blockInPlace(), null);
    fill();
    assert.deepEqual([inPlace.at(-1), holds()], [false, []], 'over, it holds nothing again');
});

test('a span is read by its place only where it lies whole in the shared RAM', ()=>{
    const ram = new Uint8Array(new SharedArrayBuffer(0x4000));
    new Int32Array(ram.buffer)[0x1010 / 4] = 77;
    // The frame table puts the page at 0x40001000 at 0x1000.
    const placedRun = (/** @type {number} */ address)=>address - 0x40000000;
    const memory = { shared: ()=>ram, placedRun };
    const found = wordsInPlace(memory, 0x40001000, 0x1000);
    assert.equal(found?.words[found.at + 0x10 / 4], 77);
    assert.equal(wordsInPlace({ ...memory, placedRun: ()=>-1 }, 0x40001000, 8), null,
        'its frames lie apart');
    assert.equal(wordsInPlace({ shared: ()=>ram }, 0x1000, 8), null, 'nothing tells where');
    assert.equal(wordsInPlace({ ...memory, shared: ()=>null }, 0x40001000, 8), null, 'no RAM');
    assert.equal(wordsInPlace(memory, 0x40003ffc, 8), null, 'past its end');
    assert.equal(wordsInPlace(memory, 0x40001002, 8), null, 'between two words');
});

/**
 * A routine as the host may find it (`commandCode`): one step between any two of its words.
 * Answers false where the ring is full, the call then the host's.
 *
 * @param {DataView} words @param {number} block @param {number} ring
 * @param {number} id @param {number} length  in bytes, its header included
 * @param {boolean} [turned]  the limit seen before the head, as a processor that reorders
 *     loads may show them: the first time alone, as its own exchange orders those after
 * @returns {Generator<undefined, boolean, undefined>}
 */
function* routineSteps(words, block, ring, id, length, turned = false){
    /** @type {number} */
    let head;
    for (let first = turned; ; first = false)
    {
        const before = words.getUint32(block + SHADOW.COMMAND_BYTES, true);
        if (first)
        {
            yield;
        }
        head = words.getUint32(block + SHADOW.COMMAND_HEAD, true);
        yield;
        if (head + length > (first ? before
            : words.getUint32(block + SHADOW.COMMAND_BYTES, true)))
        {
            return false;
        }
        yield;
        if (words.getUint32(block + SHADOW.COMMAND_HEAD, true) === head)
        {
            words.setUint32(block + SHADOW.COMMAND_HEAD, head + length, true);
            break;
        }
    }
    yield;
    const at = ring + head;
    assert.equal(words.getUint32(at + COMMAND.BYTES, true), 0, 'a record over one not read');
    words.setUint32(at + COMMAND.SLOT, id, true);
    yield;
    for (let word = COMMAND.ARGS; word < length; word += 4)
    {
        words.setUint32(at + word, id + word, true);
    }
    yield;
    words.setUint32(at + COMMAND.BYTES, length, true);
    return true;
}

/** @param {number} seed */
const random = seed=>(/** @type {number} */ most)=>{
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
    return ((seed ^ seed >>> 13) >>> 0) % most;
};

test('the ring goes round while the host reads it: every call once, in the order made, whoever'
    + ' steps in at which word', t=>{
    /** Steps in beside the host's own reads and writes of shared memory. @type {() => void} */
    let beside = ()=>{};
    for (const name of /** @type {const} */ (['load', 'store', 'compareExchange']))
    {
        // Not a mock's: it keeps every call, and there are millions here.
        const table = /** @type {Record<string, any>} */ (/** @type {unknown} */ (Atomics));
        const own = table[name];
        table[name] = (/** @type {any[]} */ ...args)=>{
            beside();
            const answer = own(...args);
            beside();
            return answer;
        };
        t.after(()=>{
            table[name] = own;
        });
    }
    const block = 0x100;
    const ring = 0x1000;
    const bytes = 4096;
    const longest = COMMAND.ARGS + 4 * 340;
    const totals = { calls: 0, full: 0, laps: 0, unfinished: 0, ahead: 0, stopped: 0, late: 0 };
    for (let seed = 1; seed <= 400; seed++)
    {
        const next = random(seed);
        const shared = seed % 2 === 0;
        const memory = shared ? new Uint8Array(new SharedArrayBuffer(0x3000))
            : new Uint8Array(0x3000);
        const words = new DataView(memory.buffer);
        words.setUint32(block + SHADOW.COMMANDS, ring, true);
        words.setUint32(block + SHADOW.COMMAND_BYTES, bytes, true);
        /** What the program called, and what the host made of it. @type {number[]} */
        const called = [];
        /** @type {number[]} */
        const made = [];
        let id = 0;
        /** @type {Generator<undefined, boolean, undefined> | null} */
        let routine = null;
        let idOf = 0;
        let wantsHost = false;
        // How often the program gets on beside the host: hardly, evenly, or far ahead of it.
        const pace = [1, 4, 40][seed % 3];
        // The processor taken from the program amid a record, for that many looks.
        let stopped = 0;
        const program = (/** @type {number} */ steps)=>{
            if (stopped > 0)
            {
                stopped--;
                return;
            }
            for (let step = 0; step < steps && !wantsHost; step++)
            {
                if (routine === null)
                {
                    idOf = ++id;
                    called.push(idOf);
                    // The longest a third of the ring, most of them short.
                    const long = next(6) === 0;
                    routine = routineSteps(words, block, ring, idOf,
                        COMMAND.ARGS + 4 * (1 + next(long ? 340 : 12)), next(2) === 0);
                }
                const { done, value } = routine.next();
                if (done)
                {
                    routine = null;
                    wantsHost = value === false;
                }
                else if (next(60) === 0)
                {
                    stopped = next(120);
                    return;
                }
            }
        };
        const between = ()=>{
            if (id < 300 || routine !== null)
            {
                program(next(pace + 1));
            }
        };
        beside = shared ? between : ()=>{};
        // Whether what the takes hand on is read where it lies as late as may be: as Direct3D
        // 10's updates are on the graphics thread, a write by the host waiting for the read.
        const lends = seed % 5 < 2;
        /** @type {{ at: number, length: number }[]} */
        const lent = [];
        const readLent = (upTo = Infinity)=>{
            while (lent.length > 0 && lent[0].at < upTo)
            {
                const { at, length } = /** @type {{ at: number, length: number }} */ (lent.shift());
                totals.late++;
                madeOf(memory.subarray(at, at + length));
            }
        };
        /** Makes the calls of whole records. @param {Uint8Array} taken */
        const madeOf = taken=>{
            const view = new DataView(taken.buffer, taken.byteOffset, taken.byteLength);
            for (let at = 0; at < taken.length;)
            {
                const length = view.getUint32(at + COMMAND.BYTES, true);
                const slot = view.getUint32(at + COMMAND.SLOT, true);
                assert.ok(length >= COMMAND.ARGS, `seed ${seed}: read once its room was given on`);
                for (let word = COMMAND.ARGS; word < length; word += 4)
                {
                    assert.equal(view.getUint32(at + word, true), slot + word, `seed ${seed}`);
                }
                made.push(slot);
                at += length;
            }
        };
        const plain = portOver(memory);
        plain.fill = (own=>(address, value, length)=>{
            // The oldest first, as far as the last this writes over: a lap's lie in order.
            if (lent.some(one=>one.at < address + length && address < one.at + one.length))
            {
                readLent(address + length);
            }
            own(address, value, length);
        })(plain.fill);
        const guest = { ...plain };
        for (const name of /** @type {const} */ (['u32', 'load32', 'fill', 'compareExchange32',
            'set32']))
        {
            const own = /** @type {any} */ (plain)[name];
            /** @type {any} */ (guest)[name] = (/** @type {any[]} */ ...args)=>{
                // In shared memory the limit goes down with the head, in one exchange: a program
                // that never pauses found a full ring in any moment between the two.
                assert.ok(!shared || name !== 'compareExchange32'
                    || args[0] !== block + SHADOW.COMMAND_BYTES || args[2] >= args[1],
                `seed ${seed}: the limit lowered by itself`);
                between();
                const answer = own(...args);
                between();
                return answer;
            };
        }
        const reader = createCommandReader({ block, ring, bytes, longest, guest,
            writtenBeside: seed % 8 < 6,
            ...shared ? { shared: ()=>memory, placedRun: (/** @type {number} */ at)=>at } : {},
            take: records=>{
                const taken = captureRecords(records);
                const view = new DataView(taken.buffer, taken.byteOffset, taken.byteLength);
                let count = 0;
                for (let at = 0; at < taken.length; count++)
                {
                    at += view.getUint32(at + COMMAND.BYTES, true);
                    between();
                }
                if (lends)
                {
                    lent.push({ at: /** @type {any} */ (records).address, length: taken.length });
                }
                else
                {
                    madeOf(taken);
                }
                return count;
            },
            refuse: detail=>assert.fail(`seed ${seed}: ${detail}`) });
        for (let turn = 0; turn < 40000 && made.length < 300; turn++)
        {
            between();
            const head = words.getUint32(block + SHADOW.COMMAND_HEAD, true);
            totals.unfinished += routine !== null && reader.waiting() > 0 ? 1 : 0;
            reader.take();
            totals.laps += words.getUint32(block + SHADOW.COMMAND_HEAD, true) < head ? 1 : 0;
            totals.stopped += reader.waiting() > words.getUint32(block + SHADOW.COMMAND_HEAD, true)
                && routine !== null ? 1 : 0;
            totals.ahead += words.getUint32(block + SHADOW.COMMAND_BYTES, true) < bytes ? 1 : 0;
            if (wantsHost)
            {
                // The host plays the ring, then makes the call it was left.
                reader.take();
                assert.equal(reader.waiting(), 0, `seed ${seed}: all before a call of the host's`);
                assert.equal(reader.queued(), 0);
                readLent();
                made.push(idOf);
                totals.full++;
                wantsHost = false;
            }
        }
        readLent();
        assert.deepEqual(made, called.slice(0, made.length), `seed ${seed}`);
        assert.ok(made.length >= 300, `seed ${seed}: ${made.length} made`);
        totals.calls += made.length;
    }
    assert.ok(totals.laps > 1000 && totals.unfinished > 1000 && totals.full > 100
        && totals.ahead > 100 && totals.stopped > 100
        && totals.late > 1000,
    JSON.stringify(totals));
});

test('a command ring\'s limit and head are one number of eight bytes, whatever the process\'s'
    + ' width, and its block lies where they can be exchanged as one', ()=>{
    // The block is of words of 32 bits in either width: these are its only offsets.
    assert.equal(SHADOW.COMMAND_BYTES % 8, 0);
    assert.equal(SHADOW.COMMAND_HEAD, SHADOW.COMMAND_BYTES + 4);
    const guest = portOver(new Uint8Array(0x3000));
    placeCommandRing(0x1008, 0x2000, guest, 1024);
    for (const block of [0x1001, 0x1002, 0x1004])
    {
        assert.throws(()=>placeCommandRing(block, 0x2000, guest, 1024), /multiple of 8/);
    }
});

test('a routine shown the limit of before beside the head put back writes over nothing unread, and'
    + ' one stopped in a record is waited for', ()=>{
    const [block, ring, bytes, longest] = [0x100, 0x1000, 4096, 1400];
    let wentRound = 0;
    for (const shared of [false, true])
    {
        for (let at = 1; at <= 8; at++)
        {
            const memory = new Uint8Array(new SharedArrayBuffer(0x3000));
            const words = new DataView(memory.buffer);
            words.setUint32(block + SHADOW.COMMAND_BYTES, bytes, true);
            for (let id = 1; id <= 40; id++)
            {
                [...routineSteps(words, block, ring, id * 0x10000, 100)];
            }
            const late = routineSteps(words, block, ring, 41 * 0x10000, longest, true);
            late.next();
            /** @type {number[]} */
            const made = [];
            let plays = 0;
            /** @type {boolean | undefined} */
            let fits;
            const reader = createCommandReader({ block, ring, bytes, longest,
                writtenBeside: true, guest: portOver(memory),
                ...shared ? { shared: ()=>memory, placedRun: (/** @type {number} */ to)=>to } : {},
                take: records=>{
                    if (++plays === at)
                    {
                        // On from the limit it saw, as far as its words but the length.
                        for (let step = 0; step < 5 && fits === undefined; step++)
                        {
                            const { done, value } = late.next();
                            fits = done ? value : undefined;
                        }
                    }
                    const taken = captureRecords(records);
                    const view = new DataView(taken.buffer, taken.byteOffset, taken.byteLength);
                    let count = 0;
                    for (let from = 0; from < taken.length; count++)
                    {
                        const length = view.getUint32(from + COMMAND.BYTES, true);
                        const slot = view.getUint32(from + COMMAND.SLOT, true);
                        for (let word = COMMAND.ARGS; word < length; word += 4)
                        {
                            assert.equal(view.getUint32(from + word, true), slot + word, `${at}`);
                        }
                        made.push(slot / 0x10000);
                        from += length;
                    }
                    return count;
                },
                refuse: detail=>assert.fail(detail) });
            reader.take();
            const all = Array.from({ length: 40 }, (_, index)=>index + 1);
            assert.deepEqual(made, all, `the routine on at play ${at}`);
            if (plays >= at && fits === undefined)
            {
                wentRound++;
                assert.ok(reader.waiting() > 0, 'its record is not finished');
                reader.take();
                assert.deepEqual(made, all, 'and is not passed');
                assert.equal(late.next().value, true);
                reader.take();
                assert.deepEqual([made.at(-1), reader.waiting()], [41, 0]);
            }
        }
    }
    assert.ok(wentRound >= 4, `${wentRound} of the routines wrote after the head went back`);
});

test('with a lap to be read and the next begun, both are told of and both are read', ()=>{
    const memory = new Uint8Array(0x3000);
    const words = new DataView(memory.buffer);
    const block = 0x100;
    const ring = 0x1000;
    const bytes = 1024;
    words.setUint32(block + SHADOW.COMMAND_BYTES, bytes, true);
    /** @type {number[]} */
    const made = [];
    let writing = false;
    /** @param {number} id @param {number} length */
    const call = (id, length)=>{
        [...routineSteps(words, block, ring, id, length)];
    };
    const reader = createCommandReader({ block, ring, bytes, longest: 400, guest: portOver(memory),
        take: records=>{
            const taken = captureRecords(records);
            const view = new DataView(taken.buffer, taken.byteOffset, taken.byteLength);
            let count = 0;
            for (let at = 0; at < taken.length; at += view.getUint32(at + COMMAND.BYTES, true))
            {
                made.push(view.getUint32(at + COMMAND.SLOT, true));
                count++;
            }
            if (writing)
            {
                // Written while these are made: they wait past what the take has read.
                writing = false;
                call(3, 100);
            }
            return count;
        },
        refuse: detail=>assert.fail(detail) });
    call(1, 400);
    call(2, 400);
    writing = true;
    reader.take();
    assert.equal(words.getUint32(block + SHADOW.COMMAND_HEAD, true), 0, 'sent back to the start');
    call(4, 300);
    assert.deepEqual([made, reader.waiting(), reader.queued()], [[1, 2], 400, 2]);
    assert.equal(reader.holds(word=>word === 3), true, 'in the lap before');
    assert.equal(reader.holds(word=>word === 4), true, 'and in this one');
    assert.equal(reader.holds(word=>word === 1), false);
    call(5, 600);
    assert.equal(words.getUint32(block + SHADOW.COMMAND_HEAD, true), 300, 'no room for it');
    reader.take();
    assert.deepEqual([made, reader.waiting()], [[1, 2, 3, 4], 0]);
    assert.equal(words.getUint32(block + SHADOW.COMMAND_BYTES, true), bytes, 'the whole ring');
});
