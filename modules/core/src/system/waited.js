/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom } from '@bottlify/cellar';

const WAIT = Object.freeze({ wait: true });

/**
 * Body `name` read by `read`, a cold one brought back first, its room asked of the programs'
 * frames and waited for; undefined where it is not here or no room came, for a reader that has
 * another way to it.
 *
 * @template T
 * @param {{ with: <U>(name: string, read: (body: Uint8Array) => U, options: { wait: true })
 *     => U | undefined }} reader @param {string} name @param {(body: Uint8Array) => T} read
 */
export function readWaited(reader, name, read){
    try
    {
        return reader.with(name, read, WAIT);
    }
    catch (e){
        if (e instanceof NoRoom)
        {
            return undefined;
        }
        throw e;
    }
}
