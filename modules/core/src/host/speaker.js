/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { deadlineOf } from '@bottlify/cellar';
import { timerAt } from '@bottlify/cellar/advanced';
import { connectSound } from '../layers/audio/output/directory.js';

/**
 * The page's speaker: the audio context and the worklet that play what the
 * engine mixes.
 *
 * A browser starts sound only off the back of a person's gesture, and how
 * strictly it means that differs: a desktop browser lets a page that was
 * clicked once start it any time after, a phone's WebKit only inside the
 * touch's own handler -- not after an await, not from an effect a click led
 * to. So the speaker is opened synchronously, inside the gesture, before
 * anything about the run is known; the worklet loads and the engine is built
 * afterwards, around a context that is already running.
 *
 * What a phone does to sound after that is handled here too, since every
 * page would otherwise have to learn it:
 *
 * - its ring/silent switch mutes Web Audio unless the page's audio session
 *   says it plays (`navigator.audioSession.type = 'playback'`), as a game
 *   does;
 * - a call, an alarm or the app going to the background leaves the context
 *   `interrupted` (or suspended), and a context that stops drains nothing --
 *   the engine, told something drains its ring, would then wait on a play
 *   cursor nobody moves. So a context that stopped without being asked to is
 *   resumed when it says so, and again at the person's next gesture, which is
 *   what a phone needs before it lets sound start again.
 */

/** Events that count as a person's gesture for starting sound again. */
const GESTURES = Object.freeze(['pointerup', 'touchend', 'click', 'keydown']);

/** How long `ready` waits for the context to run, by default. */
const READY_MS = 1000;

/**
 * @typedef {Object} SpeakerScope  What the speaker takes from the page, so a
 *     test can hand it stand-ins.
 * @property {new (options: any) => any} AudioContext
 * @property {new (context: any, name: string, options: any) => any} AudioWorkletNode
 * @property {any} [navigator]
 * @property {any} [document]
 */

/**
 * @typedef {Object} Speaker
 * @property {any} context  The AudioContext.
 * @property {() => string} state  The context's state.
 * @property {(timeoutMs?: number) => Promise<{ running: boolean, reason?: string }>} ready
 *     Settles once the worklet is loaded and the context runs, or says why not
 *     within the time given; a context still stopped then is left open and
 *     started at the next gesture.
 * @property {() => void} resume  Starts it again; call inside a gesture.
 * @property {() => void} suspend  Stops it on purpose (a paused run): nothing but
 *     `resume` starts it again.
 * @property {() => { drained: boolean, sampleRate: number }} audioOptions
 *     The `audio` options `createApp` takes for this speaker: something drains
 *     the ring, at the device's own rate.
 * @property {(app: any) => void} connect  Plays the built app: the worklet node, fed
 *     from the app's track table (and every process's beside it).
 * @property {(level: number) => void} volume  0 is silent; the program is not told.
 * @property {() => Promise<void>} close
 */

/**
 * Opens the speaker. Call it inside the gesture that starts the run (a
 * click's or a touch's own handler), before any await.
 *
 * @param {{ worklet?: string | URL, latencyHint?: string, scope?: SpeakerScope,
 *     onProcessorError?: (event: { recovered: boolean, reason: string }) => void }} [options]
 *     `worklet`: where the engine's `worklet.js` is served; beside this file
 *     in the package by default.
 * @returns {Speaker}
 */
export function openSpeaker(options = {}){
    const scope = /** @type {SpeakerScope} */ (options.scope ?? globalThis);
    const worklet = String(options.worklet ?? new URL('./worklet.js', import.meta.url));

    const session = scope.navigator?.audioSession;
    if (session && 'type' in session)
    {
        try
        {
            session.type = 'playback';
        }
        catch {
            // A session type this browser refuses: the switch then mutes, as before.
        }
    }

    const context = new scope.AudioContext({ latencyHint: options.latencyHint ?? 'interactive' });
    let wanted = true;
    let closed = false;
    const wake = ()=>{
        if (wanted && !closed && context.state !== 'running' && context.state !== 'closed')
        {
            // The state says whether it took, not the promise: a context the
            // browser keeps stopped leaves `resume` pending for good.
            Promise.resolve(context.resume()).catch(()=>{});
        }
    };

    // A silent sample started inside the gesture: an older phone's WebKit
    // starts its output for a source played in one and for nothing else.
    try
    {
        const source = context.createBufferSource();
        source.buffer = context.createBuffer(1, 1, context.sampleRate);
        source.connect(context.destination);
        source.start(0);
    }
    catch {
        // Nothing to unlock with; `resume` is the rest of it.
    }
    wake();
    context.addEventListener?.('statechange', wake);
    const page = scope.document;
    for (const type of GESTURES)
    {
        page?.addEventListener?.(type, wake, { capture: true, passive: true });
    }

    let loading = false;
    let loaded = false;
    let failure = '';
    let processorFailure = '';
    let retry = false;
    let channelCount = 0;
    /** @type {any} */
    let node = null;
    /** @type {any} */
    let gain = null;
    let level = 1;
    /** @typedef {{ close: () => void, stopped: () => void }} Controls */
    /** @typedef {{ connectPort: (port: MessagePort) => Controls }} PrivateOutput */
    /** @type {(Controls & { output?: ReturnType<typeof connectSound>['output'] }) | undefined} */
    let device;
    /** @type {PrivateOutput | undefined} */
    let privateOutput;
    /** @type {Promise<void> | undefined} */
    let closing;

    const disconnect = ()=>{
        node?.disconnect();
        gain?.disconnect?.();
        gain = null;
    };

    // A close can lose the race to an external close. Keep listening for
    // confirmation from either the context or the worklet in that case.
    const stopped = ()=>{
        context.removeEventListener?.('statechange', checkStopped);
        node?.removeEventListener?.('processorerror', failed);
        if (!closed)
        {
            disconnect();
        }
        node = null;
        privateOutput = undefined;
        device?.stopped();
        device = undefined;
    };
    const checkStopped = ()=>{
        if (context.state === 'closed')
        {
            stopped();
        }
    };

    /** @typedef {{ running: boolean, reason?: string }} Ready */
    /** @typedef {{ settle: (result: Ready) => void, timer?: ReturnType<typeof timerAt> }} Waiter */
    /** @type {Waiter[]} */
    const waiting = [];
    /** @returns {Ready | null} */
    const status = ()=>{
        if (closed || context.state === 'closed')
        {
            return { running: false, reason: 'the audio context closed' };
        }
        if (failure || processorFailure)
        {
            return { running: false, reason: failure || processorFailure };
        }
        return loaded && context.state === 'running' ? { running: true } : null;
    };
    const check = ()=>{
        if (!waiting.length)
        {
            return;
        }
        const result = status();
        if (result)
        {
            context.removeEventListener?.('statechange', check);
            for (const waiter of waiting)
            {
                waiter.timer?.clear();
                waiter.settle(result);
            }
            waiting.length = 0;
        }
    };
    const load = async()=>{
        loading = true;
        try
        {
            await context.audioWorklet.addModule(worklet);
            loaded = true;
        }
        catch (e){
            failure = `the audio worklet did not load: ${/** @type {any} */ (e)?.message ?? e}`;
        }
        check();
    };

    /** @param {Parameters<typeof connectSound>[0] | PrivateOutput} memory @param {number} channels */
    const start = (memory, channels)=>{
        channelCount = channels;
        privateOutput = 'connectPort' in memory ? memory : undefined;
        device = 'connectPort' in memory ? undefined : connectSound(memory);
        try
        {
            node = new scope.AudioWorkletNode(context, 'bottlify-output', {
                outputChannelCount: [channels],
                processorOptions: { output: device?.output, channels },
            });
            if (privateOutput)
            {
                const { port1, port2 } = new MessageChannel();
                try
                {
                    node.port.postMessage({ port: port1 }, [port1]);
                    device = privateOutput.connectPort(port2);
                }
                catch (e){
                    port1.close();
                    port2.close();
                    throw e;
                }
            }
            // Muting must leave the guest's play cursors advancing.
            gain = context.createGain();
            gain.gain.value = level;
            node.connect(gain);
            gain.connect(context.destination);
            node.addEventListener?.('processorerror', failed, { once: true });
            context.addEventListener?.('statechange', checkStopped);
            checkStopped();
        }
        catch (e){
            context.removeEventListener?.('statechange', checkStopped);
            node?.removeEventListener?.('processorerror', failed);
            device?.close();
            privateOutput = undefined;
            device = undefined;
            disconnect();
            node = null;
            throw e;
        }
    };

    // One replacement per explicit connection. A faulty processor must
    // neither restart indefinitely nor leave ready() reporting playback.
    const failed = ()=>{
        const memory = privateOutput ?? device?.output?.memory;
        stopped();
        if (closed || context.state === 'closed')
        {
            return;
        }
        processorFailure = 'the audio processor stopped';
        if (memory && retry)
        {
            retry = false;
            try
            {
                start(memory, channelCount);
                processorFailure = '';
            }
            catch (e){
                processorFailure += `: ${/** @type {any} */ (e)?.message ?? e}`;
            }
        }
        check();
        const recovered = !processorFailure;
        const reason = processorFailure || 'the failed audio processor was replaced';
        if (options.onProcessorError)
        {
            options.onProcessorError({ recovered, reason });
        }
        else
        {
            console.warn(reason);
        }
    };

    return {
        context,
        state: ()=>context.state,
        ready(timeoutMs = READY_MS){
            const deadline = deadlineOf(timeoutMs);
            const now = status();
            if (now)
            {
                return Promise.resolve(now);
            }
            return new Promise(settle=>{
                /** @type {Waiter} */
                const waiter = { settle };
                if (deadline !== Infinity)
                {
                    waiter.timer = timerAt(deadline, ()=>{
                        waiting.splice(waiting.indexOf(waiter), 1);
                        if (!waiting.length)
                        {
                            context.removeEventListener?.('statechange', check);
                        }
                        settle({ running: false, reason: loaded
                            ? `the audio context stayed ${context.state}`
                            : 'the audio worklet did not load in time' });
                    });
                }
                if (!waiting.length)
                {
                    context.addEventListener?.('statechange', check);
                }
                waiting.push(waiter);
                if (!loading)
                {
                    void load();
                }
            });
        },
        resume(){
            wanted = true;
            wake();
        },
        suspend(){
            wanted = false;
            Promise.resolve(context.suspend?.()).catch(()=>{});
        },
        audioOptions(){
            return { drained: true, sampleRate: context.sampleRate };
        },
        connect(app){
            if (closed || context.state === 'closed')
            {
                throw new Error('this speaker is closed');
            }
            if (node)
            {
                throw new Error('this speaker already plays a run');
            }
            const { channels } = app.audio.format();
            start(app.soundOutput(), channels);
            retry = true;
            processorFailure = '';
        },
        volume(value){
            level = Math.max(0, value);
            if (gain)
            {
                gain.gain.value = level;
            }
        },
        close(){
            if (closing)
            {
                return closing;
            }
            closed = true;
            check();
            device?.close();
            context.removeEventListener?.('statechange', wake);
            for (const type of GESTURES)
            {
                page?.removeEventListener?.(type, wake, { capture: true });
            }
            disconnect();
            // Disconnect and suspend can both leave a block in flight.
            closing = Promise.resolve(context.close()).then(stopped, checkStopped);
            return closing;
        },
    };
}
