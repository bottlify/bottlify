/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The player's sound, in a browser: a small program that plays a tone for ever (by waveOut and
 * by DirectSound), the player page (`run/play/`) from the engine's build, and a real
 * press of its button under the browser's own rule that sound starts in one. The page's audio
 * thread has to take blocks of it, and what goes to the loudspeaker has to be no silence. The
 * page was mute for a week once: it opened its sound by itself, and the worklet had changed.
 *
 *     node tools/gates/sound-gate.mjs [--only NAME] [--seconds 40] [--headed]
 *
 * Exits 0 when each is heard, 1 when one is not.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directSoundTone, waveOutTone } from '../fixtures/tone-program.mjs';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { isMain, number, option } from '../lib/common.mjs';
import { servePlayer } from '../run/play.mjs';
import { packBottle } from './player-gate.mjs';

/** @type {Record<string, () => Uint8Array>} */
const TONES = {
    waveout: ()=>waveOutTone({ endless: true }),
    directsound: ()=>directSoundTone({ endless: true }),
};
/** The blocks a second of sound is, to within a half: 128 frames each at 44100 or 48000. */
const BLOCKS = 170;
/** The least peak of a tone: the programs' is a quarter of full scale. */
const LOUD = 0.05;

/** @typedef {{ blocks: number, ms: number, peak: number, state: string }} Heard */

/** Run before the page's first line: what goes to a loudspeaker goes by a listener as well. */
const LISTENS = `(()=>{
    const { connect } = AudioNode.prototype;
    AudioNode.prototype.connect = function(to, ...rest){
        if (to instanceof AudioDestinationNode)
        {
            const ear = this.context.createAnalyser();
            ear.fftSize = 32768;
            connect.call(this, ear);
            (globalThis.__ears ??= []).push(ear);
        }
        return connect.call(this, to, ...rest);
    };
    globalThis.__heard = ()=>(globalThis.__ears ?? []).reduce((most, ear)=>{
        const wave = new Float32Array(ear.fftSize);
        ear.getFloatTimeDomainData(wave);
        return wave.reduce((peak, one)=>Math.max(peak, Math.abs(one)), most);
    }, 0);
    globalThis.__sound = async()=>({ blocks: (await window.bottlify?.debug.tables())
        ?.find(({ name })=>name === 'audio')?.metrics?.deviceBlocks ?? 0,
        at: performance.now(), peak: globalThis.__heard(),
        state: globalThis.__ears?.[0]?.context.state ?? 'none opened' });
})()`;

/**
 * Why what was heard is no sound, or null. @param {Heard} heard
 */
export function silence({ blocks, ms, peak, state }){
    const due = BLOCKS * ms / 1000;
    return state !== 'running' ? `the audio context is ${state}`
        : blocks < due ? `the device took ${blocks} blocks in ${(ms / 1000).toFixed(1)} s, where`
            + ` some ${Math.round(due * 2)} are due`
            : peak < LOUD ? `what went to the loudspeaker is silence (a peak of ${peak.toFixed(3)})`
                : null;
}

/** @param {number} ms */
const pause = ms=>new Promise(done=>setTimeout(done, ms));

/**
 * @param {CdpEndpoint} cdp @param {string} url @param {number} seconds
 * @returns {Promise<Heard>}
 */
async function hear(cdp, url, seconds){
    const { targetId, sessionId } = await openPage(cdp, 'about:blank');
    try
    {
        await cdp.send('Page.enable', {}, sessionId);
        await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: LISTENS }, sessionId);
        await cdp.send('Page.navigate', { url }, sessionId);
        const deadline = Date.now() + seconds * 1000;
        /** Looks without a gesture, which would let the sound start by itself.
         * @param {string} expression */
        const ask = async expression=>{
            const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
                { expression, returnByValue: true, awaitPromise: true }, sessionId);
            if (exceptionDetails)
            {
                throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
            }
            return result.value;
        };
        /** @param {string} what @param {() => Promise<any>} look */
        const until = async(what, look)=>{
            for (;;)
            {
                const found = await look();
                if (found)
                {
                    return found;
                }
                if (Date.now() > deadline)
                {
                    throw new Error(`${what} not within ${seconds} s (${
                        await ask('document.getElementById(\'status\')?.textContent')})`);
                }
                await pause(200);
            }
        };
        const { x, y } = await until('the page\'s button', ()=>ask(`(()=>{
            const button = document.getElementById('start');
            const box = button && !button.hidden && button.getBoundingClientRect();
            return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`));
        for (const type of ['mousePressed', 'mouseReleased'])
        {
            await cdp.send('Input.dispatchMouseEvent',
                { type, x, y, button: 'left', clickCount: 1 }, sessionId);
        }
        await until('the program', ()=>ask('Boolean(window.bottlify)'));
        // Until the first is heard, or the time is out: what stands then is the answer.
        while (Date.now() < deadline && (await ask('globalThis.__heard()')) < LOUD)
        {
            await pause(200);
        }
        const from = await ask('globalThis.__sound()');
        await pause(2000);
        const to = await ask('globalThis.__sound()');
        return { blocks: to.blocks - from.blocks, ms: to.at - from.at, peak: to.peak,
            state: to.state };
    }
    finally
    {
        await cdp.send('Target.closeTarget', { targetId }).catch(()=>{});
    }
}

if (isMain(import.meta.url))
{
    const only = option(process.argv, '--only');
    const names = Object.keys(TONES).filter(name=>!only || name === only);
    if (names.length === 0)
    {
        throw new Error(`no program ${only}: ${Object.keys(TONES).join(', ')}`);
    }
    const folder = mkdtempSync(join(tmpdir(), 'sound-gate-'));
    /** @type {Awaited<ReturnType<typeof servePlayer>> | null} */
    let server = null;
    try
    {
        for (const name of names)
        {
            await packBottle(folder, name, TONES[name]());
        }
        server = await servePlayer({ bundles: join(folder, 'bundles') });
        for (const name of names)
        {
            // The browser's own rule, which every other tool switches off.
            const browser = await launchWithGpu({ headed: process.argv.includes('--headed'),
                extraFlags: ['--autoplay-policy=user-gesture-required'] });
            const cdp = new CdpEndpoint(browser.browserWs);
            try
            {
                await cdp.open();
                const heard = await hear(cdp, `http://127.0.0.1:${server.port}/?bottle=${name}`,
                    number(process.argv, '--seconds', 40));
                const why = silence(heard);
                console.log(`${why === null ? 'heard ' : 'SILENT'} ${name}: ${why ?? `${
                    heard.blocks} blocks in ${(heard.ms / 1000).toFixed(1)} s, a peak of ${
                    heard.peak.toFixed(2)}`}`);
                process.exitCode = why === null ? process.exitCode : 1;
            }
            finally
            {
                cdp.close();
                await shutdown(browser);
            }
        }
    }
    finally
    {
        await server?.close();
        rmSync(folder, { recursive: true, force: true });
    }
}
