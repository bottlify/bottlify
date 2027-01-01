/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A worker of the gate's: the processes in it share its link, as a child
 * started beside its parent does, and do what they are told across it.
 */

import { joined } from '@bottlify/cellar';
import { createRemoteNamedObjects } from './layers/win32/kernel32/named-objects.js';
import { remoteObjects } from './system-link.js';
import { GateProcess } from './system-objects.process.fixture.js';

/** @type {any} */
const handlers = {};
const here = await joined({ handlers });
const link = here.parent;
const remote = remoteObjects((target, method, args)=>link.ask(target, method, args),
    here.extra.names, here);
/** @type {Map<string, GateProcess>} */
const processes = new Map();
handlers.kernel = { wake: remote.deliver };
handlers.gate = {
    /** @param {string} process @param {number[]} threads */
    start(process, threads){
        processes.set(process, new GateProcess(process, threads, kernel=>
            createRemoteNamedObjects({ objects: remote, kernel, run: here }), here, remote));
    },
    /** @param {import('./system-objects.process.fixture.js').Step[]} steps */
    do: steps=>steps.map(step=>
        /** @type {GateProcess} */ (processes.get(step.process)).do(step)),
    /** @param {string} process */
    end(process){
        processes.get(process)?.end();
        processes.delete(process);
    },
    /** What each thread here sees, every word of the run's before this one heard. */
    look: ()=>[...processes.values()].flatMap(process=>process.look()),
};
link.tell('gate', 'ready', []);
for (;;)
{
    link.idle(60000);
}
