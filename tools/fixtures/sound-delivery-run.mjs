/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One run of `modules/core/src/sound-delivery.itest.js`, in a worker of its own: the engine on
 * that worker's thread as on a page's engine thread, the audio worklet on a
 * worker beside it, and what the worklet played measured. Not on the test's
 * own thread: `node:test` tracks every promise there (async hooks), which on
 * the engine's thread cost a collection every 75 ms and stalls of 10 to 30 ms
 * nothing on a page has - the very gaps the test is there to find.
 *
 * Its `workerData`: `{ program, windows, stall?, across? }`, `stall` holding the
 * engine's thread `{ ms }` every `{ everyMs }`, `across` the program in a worker
 * of its own as where processes run at once (`concurrency` 2); it posts back
 * `{ exit, heard: { first, frames, hz, gaps, lateMs }, win32 }`: lateMs, the most the
 * machine woke the audio thread late (SOUND_DEBUG prints it beside the gaps).
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createApp } from '../../modules/core/src/index.js';
import { listen } from '../lib/audio-thread.mjs';
import { RATE, TONE_HZ, directSoundTone, waveOutTone, wasapiTone } from './tone-program.mjs';

/** A game's frame on the main thread, in rounds of the busy loop. */
const HEAVY_FRAME = 10_000_000;

/** The programs a run may play, by name. */
const PROGRAMS = { wasapi: ()=>wasapiTone(), 'wasapi-busy': ()=>wasapiTone({ busy: true }),
    'wasapi-heavy': ()=>wasapiTone({ busy: true,
        work: Number(process.env.SOUND_WORK ?? HEAVY_FRAME) }),
    waveout: waveOutTone, dsound: directSoundTone };

/**
 * What came out: where the tone starts and ends, how much of it sounded - its
 * span less the runs of silence inside it, which are the gaps and are judged
 * as gaps, not as length - its pitch by zero crossings over that sound, and
 * every run of silence inside it longer than a sine at this pitch ever sits
 * at zero.
 *
 * @param {Float32Array} heard
 */
function measure(heard){
    let first = -1;
    let last = -1;
    for (let at = 0; at < heard.length; at++)
    {
        if (Math.abs(heard[at]) > 0.01)
        {
            if (first < 0)
            {
                first = at;
            }
            last = at;
        }
    }
    /** @type {{ at: number, frames: number }[]} */
    const gaps = [];
    let crossings = 0;
    let quiet = 0;
    for (let at = first + 1; at <= last; at++)
    {
        if ((heard[at - 1] < 0) !== (heard[at] < 0))
        {
            crossings++;
        }
        if (heard[at] === 0)
        {
            quiet++;
        }
        else
        {
            if (quiet > 8)
            {
                gaps.push({ at: at - first - quiet, frames: quiet });
            }
            quiet = 0;
        }
    }
    // Where the tone skipped: a half period between two crossings that is not
    // the tone's, by more than a frame - sound dropped, not silence.
    /** @type {{ at: number, frames: number }[]} */
    const skips = [];
    let crossed = -1;
    for (let at = first + 1; at <= last; at++)
    {
        if ((heard[at - 1] < 0) !== (heard[at] < 0))
        {
            const half = RATE / TONE_HZ / 2;
            if (crossed >= 0 && Math.abs(at - crossed - half) > 1.5)
            {
                skips.push({ at: at - first, frames: at - crossed - half });
            }
            crossed = at;
        }
    }
    const frames = last - first + 1 - gaps.reduce((sum, gap)=>sum + gap.frames, 0);
    return { first, frames, hz: crossings / 2 / (frames / RATE), gaps, skips };
}

const program = PROGRAMS[/** @type {keyof typeof PROGRAMS} */ (workerData.program)];
// The engine on this thread, over shared memory as a page runs it,
// translating in a worker as a page does: node has no global Worker, and cork
// translated on the engine's thread here, 110 ms at once on a slow machine as the
// tone started - a gap the page never has.
const app = await createApp({ host: 'thread', executable: program(),
    imagePath: 'C:\\tone.exe', windows: workerData.windows,
    audio: { drained: true, sampleRate: RATE }, cork: { config: { worker: true } },
    ...workerData.across ? { concurrency: 2 } : {} });
const ear = await listen(app.soundOutput(), { rate: RATE, seconds: 12 });
// The engine's thread held now and then, as a busy frame holds a page's: the
// worklet plays on regardless, and what reaches it must already be there.
const { everyMs, ms } = workerData.stall ?? {};
const stalls = everyMs ? setInterval(()=>{
    const until = performance.now() + ms;
    while (performance.now() < until)
    {
        // Held.
    }
}, everyMs) : null;
const exit = await app.run({ timeoutMs: 20000 }).catch((/** @type {any} */ error)=>
    String(error?.message ?? error));
if (stalls)
{
    clearInterval(stalls);
}
await ear.done();
const layers = await app.diagnostics();
const win32 = layers.find((/** @type {any} */ table)=>table.name === 'win32')?.metrics;
const audio = layers.find((/** @type {any} */ table)=>table.name === 'audio')?.metrics;
parentPort?.postMessage({ exit, heard: { ...measure(ear.heard), lateMs: ear.lateMs() },
    win32: { streams: win32?.wasapiStreams ?? null, timers: win32?.multimediaTimers ?? null,
        audio: audio ?? null } });
await app.dispose();
