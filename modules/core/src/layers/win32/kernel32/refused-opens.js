/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The last opens a process was refused, for its report: a program that goes silent or blank where
 * a file of its own failed to open says nothing else. The oldest one's record is the next one's: a
 * program looks for thousands of files that are not there.
 */

/** @param {number} kept  how many it keeps */
export function createRefusedOpens(kept){
    /** @type {{ path: string, error: number, access: number, share: number,
     *     disposition: number }[]} */
    const records = [];
    let told = 0;
    return {
        /** @param {string} path @param {number} error
         * @param {{ access: number, share: number, disposition: number }} asked */
        refused(path, error, asked){
            const at = told++ % kept;
            const record = records[at] ??= // cold: once a place
                { path, error, access: 0, share: 0, disposition: 0 };
            record.path = path;
            record.error = error;
            record.access = asked.access;
            record.share = asked.share;
            record.disposition = asked.disposition;
        },
        /** Each as a line, the oldest first. */
        lines: ()=>records.map((_, k)=>{ // cold: once a report
            const { path, error, access, share, disposition } = /** @type {typeof records[0]} */ (
                records[told > kept ? (told + k) % kept : k]);
            return `${path}: error ${error}, access 0x${(access >>> 0).toString(16)}, share `
                + `${share >>> 0}, disposition ${disposition >>> 0}`;
        }),
    };
}
