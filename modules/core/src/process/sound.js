/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { soundDirectory } from '../layers/audio/output/directory.js';

/**
 * sound - the sound output a run's processes play into: the run's own, whose
 * arena any of them places its voices' mirrors in, or a table of a process's
 * own.
 */

/**
 * @param {Record<string, any>} deps  the parts of the process it works on, by the names `app.js`
 *     gives them; asked for, since they are made or set later:
 *     `audioMemory`
 */
export function processSound(deps){
    const {
        events, options,
    } = deps;
    const {
        audioMemory,
    } = deps;

    /** @type {ReturnType<typeof soundDirectory> | undefined} */
    let directory;
    // A table already open when the speaker connects lives for the run.
    // It may even have been supplied from another memory by its caller.
    const output = ()=>directory ??= soundDirectory(options.run, audioMemory()?.table);
    /** @param {{ table: Uint8Array }} memory */
    const publishRun = memory=>directory?.publish(memory.table);

    /**
     * The options of the sound a process started beside `parent` plays
     * into: the run's output, its slots taken as free ones come and its
     * voices' mirrors placed in the output's arena, given back as they close
     * or, where its thread is said gone, by the run's repair. The run's output
     * is made now where it is not yet: a process in a worker is handed it as
     * memory. Null where there is none (no sound layer, no room), and the
     * process has no sound device.
     *
     * @param {any} parent
     */
    const sharedSound = parent=>{
        const memory = audioMemory() ?? parent.audio?.open?.() ?? null;
        return memory ? { ...options.audio, memory, beside: true } : null;
    };

    /** The tables `ownSound` has named to the page so far. */
    let soundTables = 0;
    /**
         * The sound of a process started beside another on this thread: a table
         * of its own, which the page is told of and mixes with the run's
         * (`sound-table`), and forgets once the process is gone
         * (`sound-table-closed`) -- two processes' sound as two films' playing
         * at once. On the run's table a process beside another was built as the
         * one in its place, and closed every track it found open there: the
         * parent's music went silent at its first child.
         */
    const ownSound = ()=>{
        const id = ++soundTables;
        let slot = -1;
        /** The process's own output, let go of with it. @type {(() => void) | null} */
        let release = null;
        return {
            options: { ...options.audio, memory: undefined, beside: undefined,
                // Made at its program's first sound device, and told then.
                opened: (/** @type {{ table: Uint8Array }} */ memory)=>{
                    slot = output().publish(memory.table);
                    events.emit('sound-table', { id, table: memory.table });
                } },
            /** @param {any} built */
            announce(built){
                release = ()=>built?.audio?.release?.();
            },
            giveBack(){
                const done = release;
                release = null;
                if (slot < 0)
                {
                    done?.();
                    return;
                }
                const held = slot;
                slot = -1;
                events.withdraw('sound-table', (/** @type {any} */ event)=>event.id === id);
                output().withdraw(held, done ?? (()=>{}));
                events.emit('sound-table-closed', { id });
            },
        };
    };

    return {
        sharedSound, ownSound, publishRun, soundOutput: ()=>output().memory,
    };
}
