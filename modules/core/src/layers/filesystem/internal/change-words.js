/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which files of the run's volume changed, for the guest code of every process that keeps bytes
 * of one (`kernel32/file-rows.js`): a word for each of 256 kinds of file, by a hash of where the
 * file is kept, whatever name it is gone by. A process lends such words in its own memory, where
 * its guest code reads them, and each change raises them in every process that did: once it is
 * made, and before who made it is answered. So what was read under a word that stands still is
 * what the file holds, or held as the read began.
 */

import { CHANGE_KINDS, CHANGE_WORDS } from '../../../system/change-kinds.js';
import { fnv1aString } from '../../../system/hash.js';
import { foldName } from './paths.js';

/** The word a file is told by. @param {string} identity  where its drive keeps it (`stat`) */
export const changeKindOf = identity=>fnv1aString(foldName(identity)) & CHANGE_KINDS - 1;

/** How many files' kinds are kept: a program writes a few by turns. */
const KINDS_KEPT = 8;

/** `changeKindOf` with those of the last files asked of kept: to fold a name at each write of a
 * file makes a string. @returns {(identity: string) => number} */
export function createKinds(){
    /** @type {string[]} */
    const known = new Array(KINDS_KEPT).fill('');
    const kinds = new Int32Array(KINDS_KEPT).fill(changeKindOf(''));
    let next = 0;
    return identity=>{
        for (let at = 0; at < KINDS_KEPT; at++)
        {
            if (known[at] === identity)
            {
                return kinds[at];
            }
        }
        const at = next;
        next = (next + 1) % KINDS_KEPT;
        known[at] = identity;
        kinds[at] = changeKindOf(identity);
        return kinds[at];
    };
}

/** @typedef {ReturnType<typeof createChangeWords>} ChangeWords */

/** The words of a volume's processes, by process. */
export function createChangeWords(){
    /** @type {{ process: number, words: Int32Array }[]} */
    const lent = [];
    /** @param {number} process */
    const leave = process=>{
        for (let at = lent.length - 1; at >= 0; at--)
        {
            lent[at].process === process && lent.splice(at, 1);
        }
    };
    return {
        /** @param {number} process @param {Int32Array} words  `CHANGE_WORDS` of them */
        lend(process, words){
            leave(process);
            lent.push({ process, words });
        },
        /** Raises a process's words no more: before its memory is given back. */
        leave,
        /** The bytes of a file of a kind changed, or its length. @param {number} kind */
        changed(kind){
            for (let at = 0; at < lent.length; at++)
            {
                Atomics.add(lent[at].words, kind, 1);
            }
        },
        /** A name goes, or stands for another file from here on. */
        renamed(){
            for (let at = 0; at < lent.length; at++)
            {
                const { words } = lent[at];
                for (let word = 0; word < CHANGE_WORDS; word++)
                {
                    Atomics.add(words, word, 1);
                }
            }
        },
    };
}
