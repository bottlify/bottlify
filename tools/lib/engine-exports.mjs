/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the engine's own libraries export by name, asked of a process as its loader makes them:
 * for the checks that hold those names against a list.
 */

import '../../modules/cork/src/testing/workspace.preload.js';
import { ALWAYS_LOADED, createApp } from '../../modules/core/src/app.js';
import { libraryPlaces } from '../../modules/core/src/process/library-layout.js';
import { widthProgram } from '../fixtures/width-program.mjs';

/**
 * Every library's names, by the library's.
 *
 * @param {32 | 64} bits @param {'win2000' | 'winxp' | 'win7' | 'win10'} [windows]
 * @returns {Promise<Map<string, Set<string>>>}
 */
export async function engineExports(bits, windows = 'win10'){
    /** @type {Map<string, Set<string>>} */
    const all = new Map();
    /** @param {any[]} records */
    const measure = async records=>{
        // The libraries every process has are made before any other, there as here.
        const first = ALWAYS_LOADED.map(name=>records.find(record=>
            record.name.toLowerCase() === `${name}.dll`));
        for (const record of new Set([...first, ...records]))
        {
            await record.bring?.();
            all.set(record.name, new Set(record.exportNames()));
        }
    };
    const app = await createApp(/** @type {any} */ ({
        executable: widthProgram(bits, { imports: { 'KERNEL32.dll': ['ExitProcess'] } },
            w=>w.exit()),
        windows, libraryPlaces: { ...libraryPlaces(bits), measure },
    }));
    await app.dispose();
    return all;
}
