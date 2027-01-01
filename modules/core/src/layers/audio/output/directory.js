/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createSeqlockMemory, openSeqlock, openWords, seqlockBytes, wordsBytes }
    from '@bottlify/cellar';
import { reservedOf } from '../../../system/reserved.js';
import { deviceBytes } from './table.js';

// One publisher (the engine), one device. Each slot names an opening and a
// byte offset in the run, including the high word on memory64. A slot stays
// put while it plays so another process leaving cannot reset its resampler.
export const ENTRY = 3;
export const HIGH = 2 ** 32;
const READING = 0;
const SESSION = 1;
const OWNER = 2;
const COUNT = 3;

/** @typedef {ReturnType<typeof soundDirectory>['memory']} SoundDirectory */

/**
 * @param {import('@bottlify/cellar').MemoryHandle} run
 * @param {Uint8Array | null} [fixed]  A table the run was handed, of the same memory.
 */
export function soundDirectory(run, fixed = null){
    // Each output made here holds a whole arena for its life.
    const slots = Math.max(1, Math.floor(run.hot / reservedOf(run)));
    const words = slots * ENTRY;
    const bytes = seqlockBytes({ words });
    const room = bytes + Math.ceil(wordsBytes({ count: COUNT }) / 64) * 64;
    const at = run.place(room + deviceBytes(slots), { name: 'sound' });
    const list = openSeqlock(createSeqlockMemory({ memory: run.memory, at, words }));
    const memory = { ram: run.memory, list: list.memory, gate: at + bytes, room: at + room,
        fixed };
    const gate = openWords({ memory: run.memory, at: memory.gate, count: COUNT });
    gate.view.fill(0);
    const taken = new Uint8Array(slots);
    let next = 0;
    return {
        memory,
        /** @param {Uint8Array} table */
        publish(table){
            const slot = taken.indexOf(0);
            if (slot < 0)
            {
                throw new RangeError('more sound tables than arenas in the run');
            }
            taken[slot] = 1;
            next = (next + 1) | 0 || 1;
            const index = slot * ENTRY;
            list.begin();
            list.store(index, next);
            list.store(index + 1, table.byteOffset);
            list.store(index + 2, Math.floor(table.byteOffset / HIGH));
            list.end();
            return slot;
        },
        /**
         * A device announces a block before reading the list. Only a block
         * already in progress can still touch the old table. Give it back
         * after that block, even if a new one has started since.
         * @param {number} slot @param {() => void} release
         */
        withdraw(slot, release){
            list.write([0], slot * ENTRY);
            taken[slot] = 0;
            const reading = gate.load(READING);
            if (reading & 1)
            {
                void gate.waitAsync(READING, reading).then(release);
            }
            else
            {
                release();
            }
        },
    };
}

/** @param {SoundDirectory} memory */
function gateOf(memory){
    return openWords({ memory: memory.list.buffer, at: memory.gate, count: COUNT });
}

// A confirmed stop can interrupt begin or end on either side of the
// block counter. Release ownership last, after notifying any withdrawer.
/** @param {ReturnType<typeof gateOf>} gate @param {number} session */
function finishBlock(gate, session){
    if (gate.load(OWNER) !== session)
    {
        return;
    }
    if (gate.load(READING) & 1)
    {
        gate.add(READING, 1);
    }
    gate.wake(READING);
    gate.store(OWNER, 0);
}

/** @param {SoundDirectory} memory */
export function connectSound(memory){
    const gate = gateOf(memory);
    const seen = gate.load(SESSION);
    if ((seen & 1) || gate.cmpxchg(SESSION, seen, seen + 1) !== seen)
    {
        throw new Error('this run already has a sound device');
    }
    const session = (seen + 1) | 0;
    let done = false;
    const close = ()=>{
        if (!done)
        {
            gate.cmpxchg(SESSION, session, session + 1);
        }
    };
    return {
        output: { memory, session },
        close,
        // Only after the rendering thread has stopped using this device.
        stopped(){
            if (!done)
            {
                close();
                finishBlock(gate, session);
                done = true;
            }
        },
    };
}

/** @param {ReturnType<typeof connectSound>['output']} output */
export function deviceOf({ memory, session }){
    const gate = gateOf(memory);
    const list = openSeqlock(memory.list);
    return {
        memory, list,
        current: ()=>gate.load(SESSION) === session,
        begin(){
            if (gate.cmpxchg(OWNER, 0, session) !== 0)
            {
                return false;
            }
            gate.add(READING, 1);
            return true;
        },
        end: ()=>finishBlock(gate, session),
    };
}
