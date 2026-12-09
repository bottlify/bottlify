/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Test support for big memories: a test of a memory the machine has no room
 * for says so and is skipped (`ifRoom`).
 */

/**
 * A test that makes a big memory - a memory64, long mode's 4 GiB
 * (`testing/long-machine.js`) - run as node:test's function: where the machine
 * gives no memory for it (another job holding the address space, a limit on
 * virtual memory), it is skipped saying it measured nothing, instead of failing
 * as if the translator were wrong. Only a refusal for want of memory is taken so: an
 * engine that cannot make memory64 at all fails the test, as it should. Asked
 * when the test runs, not ahead of it: a memory made to ask stays reserved
 * until collected, and the test's own would then be the one refused.
 *
 * @param {(t: import('node:test').TestContext) => void | Promise<void>} body
 * @returns {(t: import('node:test').TestContext) => void | Promise<void>}
 */
export function ifRoom(body){
    /** @param {import('node:test').TestContext} t @param {unknown} e */
    const refused = (t, e)=>{
        const message = String(/** @type {Error} */ (e)?.message ?? e);
        if (e instanceof RangeError && /could not allocate|out of memory/i.test(message))
        {
            t.skip(`not measured: this machine gave no memory for it (${message})`);
            return;
        }
        throw e;
    };
    return t=>{
        try
        {
            const done = body(t);
            return done instanceof Promise ? done.catch(e=>refused(t, e)) : done;
        }
        catch (e){
            return refused(t, e);
        }
    };
}
