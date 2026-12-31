/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Mapping a file whose bytes are not here yet is no want of memory: MapViewOfFile answers
 * without waiting for pages nobody is asked for, and the bytes come at their first access. It
 * held the program's thread for a second a file, and with it the loop the bytes come through.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launched, tablesOfLaunched } from '../../../../../../tools/fixtures/launched.mjs';
import { createApp } from '../../../app.js';
import { JOURNAL, countedBundle, patterned, programOf, wordAt, wordsOf }
    from '../../../../../../tools/fixtures/file-programs.mjs';

const MIB = 1 << 20;
/** Past the last of them a file is not filled as it is mapped. */
const SIZES = [1, 4, 16, 17].map(size=>size * MIB);
const PATHS = /** @type {[string, Record<string, any>, boolean][]} */ ([
    ['one executor', {}, true],
    ['two executors', { cpu: { cores: 2, eager: true } }, true],
    ['a worker of its own', { across: true }, true],
    // Its blocks come through the program's own loop: read before the view stands, no mapping
    // of a file as it lies.
    ['a bundle that has to be waited for', {}, false],
]);

for (const [how, options, local] of PATHS)
{
    for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
    {
        test(`files not here yet are mapped with no wait for memory: ${how}, ${bits}-bit`,
            { timeout: 60_000 }, async t=>{
                const source = await countedBundle(Object.fromEntries(SIZES.map((size, i)=>
                    [`file${i}.bin`, patterned(size)])), { local });
                t.after(()=>source.cleanup());
                const steps = SIZES.flatMap((size, i)=>[
                    { call: 'CreateFileA', into: 'f',
                        with: [{ text: `C:\\file${i}.bin` }, 0x80000000 | 0, 7, 0, 3, 0, 0] },
                    { call: 'CreateFileMappingA', into: 's', with: [{ of: 'f' }, 0, 2, 0, 0, 0] },
                    { call: 'MapViewOfFile', into: `v${i}`, with: [{ of: 's' }, 4, 0, 0, 0] },
                    { peek: `v${i}`, at: size / 2 }, { peek: `v${i}`, at: size - 4 }]);
                const app = /** @type {any} */ (await createApp((options.across ? launched
                    : (/** @type {any} */ own)=>own)({ bundle: source.bundle, cpu: options.cpu,
                    executable: programOf(bits, steps),
                    ...bits === 64 ? { machine: 'amd64' } : {} })));
                const tables = options.across ? tablesOfLaunched(app) : null;
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 50_000 }), 0);
                assert.deepEqual(wordsOf(await app.files.read(JOURNAL)),
                    SIZES.flatMap(size=>[wordAt(size / 2), wordAt(size - 4)]));
                // As the program ended: asked for while it ran, the last one may not be in yet.
                const { fileMappings: mappings, roomWaits } = tables?.('cpu')
                    ?? (await app.debug.tables()).find((/** @type {any} */ table)=>
                        table.name === 'cpu').metrics;
                assert.ok(mappings.count >= (local ? SIZES.length : 0),
                    `${mappings.count} mappings`);
                // A process in a worker of its own tells its numbers alone, without the list.
                const { standing = [], ...waits } = roomWaits;
                assert.deepEqual(waits, { count: 0, ms: 0, most: 0, refused: 0 });
                assert.deepEqual(standing, []);
                t.diagnostic(`${mappings.count} mappings, ${mappings.ms.toFixed(1)} ms in all,`
                    + ` the longest ${mappings.most.toFixed(1)}, ${mappings.left} left`);
            });
    }
}
