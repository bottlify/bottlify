/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A script put into every thread of a page before its own runs: into each worker, held at its
 * start, those workers start too, and into the page. A thread it could not be put in is said.
 */

/**
 * @param {import('./cdp.mjs').CdpEndpoint} cdp @param {string} pageSessionId
 * @param {string} script
 * @returns {Promise<{ realms: Map<string, string>, unprobed: Map<string, string> }>}  by session:
 *     `realms`, the address of each thread there is now, `unprobed`, why one has it not
 */
export async function probeRealms(cdp, pageSessionId, script){
    /** @type {Map<string, string>} */
    const realms = new Map();
    /** @type {Map<string, string>} */
    const unprobed = new Map();
    const attach = (/** @type {string} */ sessionId)=>cdp.send('Target.setAutoAttach',
        { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
    cdp.on('Target.attachedToTarget', async params=>{
        const info = params.targetInfo ?? {};
        const worker = params.sessionId;
        if (info.type !== 'worker' || typeof worker !== 'string')
        {
            return;
        }
        realms.set(worker, String(info.url ?? ''));
        /** @type {string | null} */
        let failed = 'not installed';
        /** Puts the probe in: null, or why it did not go in. @returns {Promise<string | null>} */
        const install = async()=>{
            const answer = await cdp.send('Runtime.evaluate', { expression: script }, worker)
                .catch((/** @type {any} */ e)=>({ exceptionDetails: { text: e?.message ?? e } }));
            const thrown = answer?.exceptionDetails;
            return thrown ? String(thrown.exception?.description ?? thrown.text) : null;
        };
        try
        {
            await attach(worker);
            failed = await install();
        }
        catch {
            // A worker that went away meanwhile: nothing of it to count.
        }
        finally
        {
            await cdp.send('Runtime.runIfWaitingForDebugger', {}, worker).catch(()=>{});
        }
        // A worker paused before its realm is made answers nothing: tried again
        // once it runs, and one the probe never reached is said, not left out.
        for (let attempt = 0; attempt < 10 && failed !== null; attempt++)
        {
            await new Promise(done=>setTimeout(done, 100));
            failed = await install();
        }
        if (failed !== null)
        {
            unprobed.set(worker, `${String(info.url ?? '').split('/').pop()}: ${failed}`);
        }
    });
    cdp.on('Target.detachedFromTarget', params=>{
        realms.delete(String(params.sessionId));
    });
    // A cross-origin-isolated page answers "Internal error" while it moves to its
    // own process: asked again once it has settled, as `profileWorkers` does.
    for (let attempt = 0; ; attempt++)
    {
        try
        {
            await attach(pageSessionId);
            break;
        }
        catch (e){
            if (attempt >= 20)
            {
                throw e;
            }
            await new Promise(done=>setTimeout(done, 250));
        }
    }
    // The page too: without --worker the engine runs in it, before it is started.
    await cdp.send('Runtime.evaluate', { expression: script }, pageSessionId);
    realms.set(pageSessionId, 'page');
    return { realms, unprobed };
}

/** A thread as a report names it. @param {string} url @param {string} session */
export const realmName = (url, session)=>`${url.split('/').pop() || url} (${session.slice(0, 6)})`;
