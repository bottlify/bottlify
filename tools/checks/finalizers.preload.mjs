/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Says of each test file whether finalizers still run in its process as it ends. Node 22 and
 * 24 run none again once a FinalizationRegistry with a dead target is itself collected before
 * its clean-up turn, so a finalizer's test after that tests nothing, or fails.
 *
 *     FINALIZERS_SAID=said.txt node --import ./tools/checks/finalizers.preload.mjs --test <files>
 *
 * What protects a registry, each tried: the target and the registry gone in one
 * collection is harmless, and so is a turn between them, unregistering while the target
 * lives, or holding the registry one turn past its end. Unregistering after the target died
 * does not help, and neither does anything after the registry itself went.
 *
 * Each file appends a line as it starts and one as it ends: `runs` or `none`. A file with
 * only the first was not measured (it exited by itself).
 */

import { appendFileSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

const file = process.argv[1];
const into = process.env.FINALIZERS_SAID;
if (into && /\.i?test\.m?js$/.test(file ?? ''))
{
    // Taken before a file puts its own in their place.
    const Registry = FinalizationRegistry;
    const turn = globalThis.setImmediate;
    const say = (/** @type {string} */ what)=>appendFileSync(into, `${what} ${file}\n`);
    say('starts');
    process.once('beforeExit', async()=>{
        setFlagsFromString('--expose-gc');
        const collect = runInNewContext('gc');
        const seen = { ran: 0 };
        const registry = new Registry(()=>seen.ran++);
        // More turns than the registries a file leaves waiting, one of which runs a turn.
        for (let look = 0; look < 40 && seen.ran === 0; look++)
        {
            (()=>registry.register({}, 0))();
            await new Promise(resolve=>turn(resolve));
            collect();
            for (let wait = 0; wait < 50 && seen.ran === 0; wait++)
            {
                await new Promise(resolve=>turn(resolve));
            }
        }
        say(seen.ran > 0 ? 'runs' : 'none');
    });
}
