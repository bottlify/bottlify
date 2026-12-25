/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls of a process's roots kept in the program's order where they meet.
 *
 * Each root has rings of its own (`channel.js`), and the graphics worker reads one apart from
 * another. Once two roots may hold one resource (`internal/sharing.js`), what the program told
 * the one is played before what it told the other after: as the program goes from root to root
 * the one it leaves passes a number, and the one it comes to follows it (`KIND.PASSED`,
 * `KIND.FOLLOWS`), read on only once that number was reached.
 */

/**
 * The program's side of it.
 *
 * @typedef {{ passes: (number: number) => boolean, follows: (number: number) => void }} Ordered
 */
export function createOrder(){
    /** @type {Ordered | null} */
    let last = null;
    let kept = false;
    let count = 0;
    return {
        /** From now on: a process that shares nothing pays for no mark. */
        keep(){
            kept = true;
        },

        /** Before a record of a root's. @param {Ordered} root */
        next(root){
            const from = last;
            last = root;
            if (!kept || from === null || from === root)
            {
                return;
            }
            // One that ended, or is in the middle of a record, has nothing to follow.
            if (from.passes(count + 1))
            {
                root.follows(++count);
            }
        },

        /** A root has ended. @param {Ordered} root */
        left(root){
            if (last === root)
            {
                last = null;
            }
        },
    };
}

/** The worker's side of it: which numbers its roots have passed, and who waits for one. */
export function createPassed(){
    /** Passed and not followed yet: each number is followed once. @type {Set<number>} */
    const passed = new Set();
    /** @type {Map<number, () => void>} */
    const waiting = new Map();
    let broken = false;
    return {
        /** @param {number} number */
        passed(number){
            const resume = waiting.get(number);
            if (resume)
            {
                waiting.delete(number);
                resume();
                return;
            }
            passed.add(number);
        },

        /**
         * @param {number} number @param {() => void} resume  called once it is passed, where
         *     it is not yet
         * @returns {boolean} whether the root may read on now
         */
        follows(number, resume){
            if (broken || passed.delete(number))
            {
                return true;
            }
            waiting.set(number, resume);
            return false;
        },

        /** A root failed with marks unread: nobody waits for what will not come. */
        broke(){
            broken = true;
            const held = [...waiting.values()];
            waiting.clear();
            held.forEach(resume=>resume());
        },
    };
}
