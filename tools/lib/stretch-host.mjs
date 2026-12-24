/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A tree's bare cpu host made to play a recorded stretch of a run (the cpu layer's
 * `internal/stretch.js`, which this tree's own player reads whatever tree plays): shared by
 * the tools that count one and that check one.
 */

import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { openStretch, playStretch }
    from '../../modules/core/src/layers/cpu/internal/stretch.js';

/** @typedef {ReturnType<typeof openStretch>} Stretch */

/** A record read from its file, compressed or not. @param {string} file @returns {Stretch} */
export const readStretch = file=>openStretch(file.endsWith('.zst')
    ? zstdDecompressSync(readFileSync(file)) : readFileSync(file));

/**
 * @param {string} root  the tree
 * @param {string | Stretch} from  the record, or its file
 * @param {object} cork  over cork's settings for a play: the guest's clock, all on this thread
 */
export async function stretchHost(root, from, cork = {}){
    const engine = await import(`${root}/modules/cork/src/index.js`);
    const { createCorkHost } = await import(
        `${root}/modules/core/src/layers/cpu/internal/cork-host.js`);
    const { createRunAccount } = await import(`${root}/modules/core/src/layers/cache/account.js`);
    const { createMemory } = await import(`${root}/node_modules/@bottlify/cellar/src/index.js`);
    await engine.loadInterpreter();
    const record = typeof from === 'string' ? readStretch(from) : from;
    const { routines, ...config } = record.header.config;
    const run = await createMemory({ memory: { hot: Math.max(config.memorySize, 2 ** 30),
        window: 2 ** 32 } });
    const host = createCorkHost({ ...config, engine, run, memoryBudget: createRunAccount(run),
        cork: { clock: 'virtual', worker: false, sliceMs: Infinity, helpersAlso: routines,
            ...cork } });
    if (host.answerTsc === undefined)
    {
        throw new Error(`not measured: ${root} is from before stretches, its host cannot play one`);
    }
    return { host, header: record.header,
        /** @param {Parameters<typeof playStretch>[2]} how */
        play: how=>playStretch(host, record, how) };
}
