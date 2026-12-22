/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The one place a thread switch happens.
 *
 * There is exactly one of these on purpose. Two switch primitives drift apart:
 * one of them learns about some piece of state and the other does not, and then
 * a thread resumes correctly along one path and wrongly along another, depending
 * on which route the scheduler happened to take. Every path that moves the CPU
 * from one thread to another goes through `switchTo` -- if a new path appears,
 * it calls this rather than repeating it.
 *
 * The TEB base is not a separate step a caller could forget: restoring a thread
 * takes its TEB address, so a resume that leaves FS pointing at another thread's
 * TEB cannot be written (§12.5).
 *
 * Redirecting a thread -- putting it back somewhere other than where it stopped,
 * which is how a blocked wait and a guest callback both resume -- is part of the
 * switch for the same reason. Rewriting a saved context outside this function
 * would work only for a thread that had been switched away from, and silently do
 * nothing for the thread already on the CPU.
 */

import { noteRing } from '../../../system/note-ring.js';

/**
 * @param {Object} options
 * @param {any} options.cpu  The cpu layer's API.
 * @param {any} [options.memory]  Guest memory (`readU8`, `readU16`, `readU32`, `writeU32`),
 *     for a call parked in its stub; without it such a call resumes past the stub.
 */
export function createSwitcher({ cpu, memory = null }){
    let switches = 0;
    let selfSwitches = 0;
    /** The last resumes applied at a switch: which thread went where, on what stack. */
    const applied = noteRing(16);
    /** No stack pointer given with a resume (`applied`). */
    const NO_STACK = -1;
    /** Where the thread being resumed goes on: one record, read by the cpu layer at once. */
    const where = { eip: 0, esp: /** @type {number | null} */ (null),
        returnValue: /** @type {any} */ (0), registers: /** @type {any} */ (null) };

    /**
     * A call parked before its stub's `ret` ran returns through that `ret`:
     * the return address put back where the park loop's stood, and the thread
     * at the `ret` itself. The thread retires the `ret` as a call answered at
     * once does, so what a thread retires does not depend on whether its call
     * waited -- which on several executors is the executors' timing. A stub
     * whose `ret` has run, or a resume elsewhere, goes where it says.
     *
     * Answers `where`, filled.
     *
     * @param {any} context @param {any} resume
     */
    const throughStub = (context, resume)=>{
        where.eip = resume.eip;
        where.esp = resume.esp ?? null;
        where.returnValue = resume.returnValue;
        where.registers = resume.registers ?? null;
        if (resume.inStub !== true || memory === null || typeof context?.eip !== 'number')
        {
            return where;
        }
        const at = context.eip >>> 0;
        const esp = context.reg32[4] >>> 0;
        const op = memory.readU8(at);
        const pops = op === 0xc3 ? 0 : op === 0xc2 ? memory.readU16(at + 1) : -1;
        // A return address is a quadword in long mode.
        const slot = cpu.bits() === 64 ? 8 : 4;
        if (pops < 0 || memory.readU32(esp) !== cpu.parkAddress()
            || (where.esp !== null && esp + slot + pops !== where.esp >>> 0))
        {
            return where;
        }
        memory.writeU32(esp, resume.eip >>> 0);
        if (slot === 8)
        {
            // Whole: where the thread goes on may be an image past 4 GiB.
            memory.writeU32(esp + 4, resume.eip >= 2 ** 32 ? Math.floor(resume.eip / 2 ** 32) : 0);
        }
        where.eip = at;
        where.esp = esp;
        return where;
    };

    return {
        /**
         * Moves the CPU from one thread to another, optionally putting the
         * incoming one back somewhere other than where it stopped.
         *
         * @param {any} outgoing  The thread currently on the CPU, or null at start-up.
         * @param {any} incoming  The thread to run.
         * @param {{ eip: number, esp?: number | null, returnValue?: number,
         *     inStub?: boolean, registers?: Record<string, number> | null } | null} [resume]
         *     Where it continues, if not where it stopped. `inStub`: a call parked
         *     in the stub that made it (`parkThread`).
         * @returns {boolean} whether the CPU actually moved
         */
        switchTo(outgoing, incoming, resume = null){
            if (!incoming)
            {
                throw new Error('switchTo requires a thread to run');
            }
            if (outgoing === incoming && !resume)
            {
                // Nothing to do, and doing it anyway would be wrong: saving and
                // restoring the same thread round-trips state for no reason and
                // would hide a bug in that round trip rather than exposing it.
                selfSwitches++;
                return false;
            }

            // The outgoing thread's own state is the truth, even when it is the
            // thread coming back: what it saved last time it was switched away
            // is older than what it has done since.
            if (outgoing)
            {
                outgoing.context = cpu.captureContext(outgoing.context);
            }
            if (resume)
            {
                cpu.resumeContextAt(incoming.context, throughStub(incoming.context, resume));
                applied.note('', incoming.name, where.eip, where.esp ?? NO_STACK);
            }
            cpu.restoreContext(incoming.context, incoming.tebAddress);
            switches++;
            return true;
        },

        diagnostics(){
            return { switches, selfSwitches, recentResumes: applied.read((_, name, eip, esp)=>
                `${name}<-0x${(eip >>> 0).toString(16)}${esp === NO_STACK ? ''
                    : `/0x${(esp >>> 0).toString(16)}`}`) };
        },
    };
}
