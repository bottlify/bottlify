/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A renderer holds a paused presentation sample until run, stop or flush. The graph
 * counts EC_COMPLETE once per renderer, including one with no samples.
 */

import {
    FORMAT_VIDEO_INFO, GUID_NULL, MEDIATYPE_AUDIO, MEDIATYPE_VIDEO, mediaType,
    serialReceiver, waitForFilter, wakeFilter,
} from './filter.js';
import {
    audioControls, audioFormat, basicAudio, loadAudioDevice, playSample, sampleBuffer,
} from './controls.js';
import { videoWindow, windowControls } from './video-window.js';
import { rendererWindows } from './overlay.js';
import { canvas, createPainter } from './painting.js';
import { basicVideo, connectVideo, currentImage, videoControls } from './video.js';
import { describe, passedOn } from '../common/com-interface.js';
import { partsOf } from '../../../system/signature.js';
import { IID_IREFERENCE_CLOCK, IREFERENCE_CLOCK_SLOTS, VTABLE } from './interfaces.js';

const S_OK = 0x00000000;
const S_FALSE = 0x00000001;
const VFW_E_SAMPLE_REJECTED_EOS = 0x8004022c | 0;
const VFW_S_STATE_INTERMEDIATE = 0x00040237;
const E_POINTER = 0x80004003 | 0;
const E_FAIL = 0x80004005 | 0;
const E_UNEXPECTED = 0x8000ffff | 0;
/** IQualProp: a video renderer's frame counts. */
const IID_IQUAL_PROP = '{1BD0ECB0-F8E2-11CE-AAC6-0020AF0B99A3}';
const IQUAL_PROP_SLOTS = [
    'HRESULT get_FramesDroppedInRenderer(int *pcFrames)',
    'HRESULT get_FramesDrawn(int *pcFramesDrawn)',
    'HRESULT get_AvgFrameRate(int *piAvgFrameRate)',
    'HRESULT get_Jitter(int *iJitter)',
    'HRESULT get_AvgSyncOffset(int *piAvg)',
    'HRESULT get_DevSyncOffset(int *piDev)',
];
const CLSID_SYSTEM_CLOCK = '{E436EBB1-524F-11CE-9F53-0020AF0BA770}';
const IID_IMEDIA_EVENT_SINK = '{56A868A2-0AD4-11CE-B03A-0020AF0BA770}';
const EC_COMPLETE = 0x01;
const EC_USERABORT = 0x02;
const IS_PREROLL = 9;
const GET_TIME = 5;
const CLOCK_TIME = 3;
const TICKS_PER_MS = 10_000;
const VFW_S_NO_STOP_TIME = 0x00040270;
/** A film always late is seen so often. */
const SEEN_EVERY_MS = 200;
const E_OUTOFMEMORY = 0x8007000e | 0;
/** IMediaEventSink::Notify's slot. */
const NOTIFY = 3;

const CLSID_VIDEO_RENDERER = '{70E102B0-5556-11CE-97C0-00AA0055595A}';
export const CLSID_DSOUND_RENDER = '{79376820-07D0-11CF-A24D-0020AFD79767}';
/** The Audio Renderer that plays through waveOut, which devenum lists as each wave device. */
const CLSID_AUDIO_RENDER = '{E30629D1-27E5-11CE-875D-00608CB78066}';
export const CLSID_NULL_RENDERER = '{C1F400A4-3F08-11D3-9F0B-006008039E37}';

const AUDIO_OFFER = mediaType({ major: MEDIATYPE_AUDIO, sub: GUID_NULL });

/**
 * @typedef {Object} RendererSpec
 * @property {string} clsid
 * @property {string} pin       The input pin's name, as Windows names it.
 * @property {string} [id]      Its id, where it is not the name.
 * @property {(type: import('./filter.js').MediaType,
 *     host: import('./filter.js').FilterHost) => boolean} accepts
 * @property {boolean} [video]  Counts its frames (IQualProp), as a video renderer.
 * @property {boolean} [audio]  Provides volume, balance and a reference clock.
 */

/** @type {RendererSpec['accepts']} */
const audioAccepted = (type, host)=>audioFormat(host, type) === S_OK;

/** @type {RendererSpec[]} */
const RENDERERS = [
    {
        clsid: CLSID_VIDEO_RENDERER, pin: 'Input', id: 'In', video: true,
        accepts: type=>type.major === MEDIATYPE_VIDEO && type.sub !== GUID_NULL
            && type.formatType === FORMAT_VIDEO_INFO,
    },
    ...[CLSID_DSOUND_RENDER, CLSID_AUDIO_RENDER].map(clsid=>({
        clsid, pin: 'Audio Input pin (rendered)', audio: true,
        accepts: audioAccepted,
    })),
    // qedit's: anything at all, nothing kept.
    { clsid: CLSID_NULL_RENDERER, pin: 'In', accepts: ()=>true },
];

/**
 * The renderers' classes over the filter base, by CLSID.
 *
 * @param {ReturnType<typeof import('./filter.js').createFilterBase>} base
 * @param {import('./filter.js').FilterHost} host
 * @param {ReturnType<typeof import('./passthru.js').createPassThru>} passThru
 * @param {import('./clock.js').ClockHost} [clock]
 * @returns {Map<string, () => import('../ole32/objects.js').ComClassDefinition>}
 */
export function createRenderers(base, host, passThru, clock){
    const { guest } = host;
    /**
     * @param {import('./filter.js').Filter} filter
     * @param {number} code @param {boolean} [streaming]
     */
    const notify = async(filter, code, streaming = false)=>{
        if (filter.graph === 0)
        {
            return;
        }
        const invoke = streaming ? base.callStreaming : base.call;
        const sink = await base.queryInterface(filter.graph, IID_IMEDIA_EVENT_SINK, streaming);
        if (sink === 0)
        {
            return;
        }
        try
        {
            const self = code === EC_COMPLETE ? host.publish(/** @type {any} */ (filter.object),
                '{56A86895-0AD4-11CE-B03A-0020AF0BA770}') : 0;
            await invoke(sink, NOTIFY, [code, S_OK, self]);
        }
        finally
        {
            await invoke(sink, VTABLE.Release);
        }
    };

    /** When its sample is shown, and what it is drawn with. `shownAt` is the last one's by the
     * timers' clock, and `due` what each timer calls.
     * @typedef {{ stamp: number[], start: number | null, end: number, shownAt: number,
     *     canvas: import('./painting.js').Canvas, due: (() => void) | null,
     *     showing: { cancel: () => void } | null }} Showing */
    /** @typedef {import('./controls.js').Playback & Showing & {
     *     needsFrame: boolean, primed: boolean, told: boolean, waiting: (() => void)[],
     *     window: Record<string, number>, completion: { cancel: () => void } | null,
     *     aborted: boolean, hwnd: number, destroyed: boolean, opening: Promise<void> | null,
     *     drawn: number, dropped: number, clock: number, video: ReturnType<typeof videoControls>
     * }} RendererState */

    /** @param {import('./filter.js').Filter} filter @returns {RendererState} */
    const stateOf = filter=>filter.state2;

    /** Lets every held Receive return. @param {RendererState} state */
    const releaseHeld = state=>{
        state.video.frame = 0;
        state.showing?.cancel();
        state.showing = null;
        wakeFilter(state.held);
    };
    /** Wakes every GetState waiting. @param {RendererState} state */
    const wake = state=>wakeFilter(state.waiting);

    /** @param {import('./filter.js').Filter} filter */
    const connected = filter=>filter.pins[0]?.peer !== 0;

    /** @param {import('./filter.js').Filter} filter */
    const ready = filter=>!connected(filter) || filter.state === base.STATE_STOPPED
        || (filter.state === base.STATE_RUNNING && !stateOf(filter).needsFrame)
        || stateOf(filter).primed;

    const windows = rendererWindows(host, async filter=>{
        const state = stateOf(filter);
        cancelEnd(state);
        state.aborted = true;
        state.generation++;
        releaseHeld(state);
        await notify(filter, EC_USERABORT);
    }, filter=>{
        const { canvas: own, video, hwnd } = stateOf(filter);
        return video.frame && own.info ? painter.repaint(own, video, hwnd) : null;
    });
    const painter = createPainter(host);

    /**
     * When a sample is shown, where it says, and its stop time, which belongs to its segment,
     * including while paused.
     * @param {RendererState} state @param {number} sample @param {any} thread
     */
    const timestamp = async(state, sample, thread)=>{
        const scratch = host.allocate(16);
        if (!scratch)
        {
            return E_OUTOFMEMORY;
        }
        const { stamp, generation } = state;
        try
        {
            stamp[0] = sample;
            stamp[1] = scratch;
            stamp[2] = scratch + 8;
            const hr = await host.callGuest(guest.method(sample, GET_TIME), stamp, thread);
            if (generation === state.generation)
            {
                state.start = hr === S_OK || hr === VFW_S_NO_STOP_TIME
                    ? Number(guest.i64(scratch)) : null;
                state.end = hr === S_OK ? Number(guest.i64(scratch + 8)) : 0;
            }
            return S_OK;
        }
        finally
        {
            stamp[0] = stamp[1] = stamp[2] = 0;
            host.free(scratch);
        }
    };

    /** The time of a filter's clock, null where it has none to say.
     * @param {import('./filter.js').Filter} filter @param {any} thread */
    const timeOf = async(filter, thread)=>{
        const scratch = host.allocate(8);
        if (!scratch)
        {
            return null;
        }
        const { stamp } = stateOf(filter);
        try
        {
            stamp[0] = filter.clock;
            stamp[1] = scratch;
            const hr = await host.callGuest(guest.method(filter.clock, CLOCK_TIME), stamp, thread);
            return (hr | 0) < 0 ? null : Number(guest.i64(scratch));
        }
        finally
        {
            stamp[0] = stamp[1] = 0;
            host.free(scratch);
        }
    };

    /**
     * A running film's frame waits for its time. One whose time has gone by is passed over, so
     * that a slow machine does not fall behind, but for one now and then: a film always late
     * is still seen.
     *
     * @param {import('./filter.js').Filter} filter @param {any} thread
     * @returns {Promise<boolean>} whether it is to be drawn
     */
    const whenDue = async(filter, thread)=>{
        const state = stateOf(filter);
        if (!clock || !filter.clock || state.start === null || filter.state !== base.STATE_RUNNING)
        {
            return true;
        }
        const now = await timeOf(filter, thread);
        if (now === null || filter.state !== base.STATE_RUNNING)
        {
            return true;
        }
        const due = filter.start + state.start;
        if (state.end > state.start && now >= filter.start + state.end
            && clock.now() - state.shownAt < SEEN_EVERY_MS)
        {
            return false;
        }
        if (due > now)
        {
            state.showing = clock.at(clock.now() + Math.ceil((due - now) / TICKS_PER_MS), 0,
                state.due ??= ()=>{
                    state.showing = null;
                    wakeFilter(state.held);
                });
            await waitForFilter(state.held, 0xffffffff);
        }
        return true;
    };

    /** @param {RendererState} state */
    const cancelEnd = state=>{
        state.completion?.cancel();
        state.completion = null;
    };

    /** EC_COMPLETE once the final sample has played. @param {import('./filter.js').Filter} filter */
    const tellEnd = async filter=>{
        const state = stateOf(filter);
        if (!filter.pins[0].ended || state.told || state.completion || state.aborted)
        {
            return S_OK;
        }
        if (clock && filter.clock && state.end > 0)
        {
            const scratch = host.allocate(8);
            if (!scratch)
            {
                return E_OUTOFMEMORY;
            }
            const generation = state.generation;
            try
            {
                const hr = await base.call(filter.clock, CLOCK_TIME, [scratch]);
                if (state.generation !== generation || filter.state !== base.STATE_RUNNING
                    || state.told || state.completion)
                {
                    return S_OK;
                }
                if ((hr | 0) < 0)
                {
                    return hr;
                }
                const delay = filter.start + state.end - Number(guest.i64(scratch));
                if (delay > 0)
                {
                    const timer = clock.at(clock.now() + Math.ceil(delay / TICKS_PER_MS),
                        0, ()=>{
                            if (state.completion === timer)
                            {
                                state.completion = null;
                                state.told = true;
                                void notify(filter, EC_COMPLETE, true);
                            }
                        });
                    state.completion = timer;
                    return S_OK;
                }
            }
            finally
            {
                host.free(scratch);
            }
        }
        state.told = true;
        await notify(filter, EC_COMPLETE);
        return S_OK;
    };

    /**
     * @param {import('./filter.js').Filter} filter @param {number} from @param {number} to
     */
    const changed = async(filter, from, to)=>{
        const state = stateOf(filter);
        if (to !== base.STATE_STOPPED && to !== from && state.video.header)
        {
            await windows.show(filter);
        }
        cancelEnd(state);
        if (state.audio.track)
        {
            state.audio.track.paused = to === base.STATE_PAUSED;
        }
        if (to === base.STATE_STOPPED)
        {
            state.end = 0;
            state.aborted = false;
            state.generation++;
            state.audio.track?.reset();
            filter.state = to;
            state.primed = false;
            state.told = false;
            releaseHeld(state);
            wake(state);
            return S_OK;
        }
        if (to === base.STATE_RUNNING)
        {
            releaseHeld(state);
            filter.state = to;
            wake(state);
            if (from !== to && !connected(filter))
            {
                // There is no input stream to send EndOfStream for this run.
                await notify(filter, EC_COMPLETE);
            }
            else
            {
                return tellEnd(filter);
            }
            return S_OK;
        }
        if (from === base.STATE_STOPPED)
        {
            state.primed = false;
            state.told = false;
        }
        // A running video sample has already returned to the producer.
        if (from === base.STATE_RUNNING && state.needsFrame)
        {
            state.primed = filter.pins[0].ended;
            if (state.showing)
            {
                // One waiting for its time is the frame the film stands at.
                state.showing.cancel();
                state.showing = null;
                wakeFilter(state.held);
            }
        }
        return !connected(filter) || state.primed ? S_OK : S_FALSE;
    };

    /**
     * GetState: paused with nothing yet, wait up to the time given for a
     * sample or the end of the stream.
     *
     * @param {import('./filter.js').Filter} filter @param {number} timeout
     */
    const stateAnswer = async(filter, timeout)=>{
        if (ready(filter))
        {
            return S_OK;
        }
        if (timeout > 0)
        {
            const state = stateOf(filter);
            await waitForFilter(state.waiting, timeout);
        }
        return ready(filter) ? S_OK : VFW_S_STATE_INTERMEDIATE;
    };

    /** @param {number} out @param {number} value */
    const answerLong = (out, value)=>{
        if (out === 0)
        {
            return E_POINTER;
        }
        guest.set32(out, value >>> 0);
        return S_OK;
    };

    const device = base.persistBag((_filter, [bag, log])=>loadAudioDevice(host, base, bag, log));

    /**
     * The graph recognizes a renderer by its pins. Seeking goes to the source.
     * @param {RendererSpec} spec @param {import('./filter.js').Filter} filter
     */
    const faces = (spec, filter)=>[
        ...spec.clsid === CLSID_DSOUND_RENDER ? [device] : [],
        ...spec.audio || spec.video ? [base.qualityControl] : [],
        ...passThru.seekingFaces(()=>filter.pins[0]?.peer ?? 0),
        ...spec.video ? [videoWindow(guest, host, ()=>stateOf(filter))] : [],
        ...spec.video ? [basicVideo(guest, host, ()=>stateOf(filter).video,
            (_, [size, image])=>currentImage(host, stateOf(filter).video,
                filter.state === base.STATE_PAUSED, size, image))] : [],
        ...spec.video ? [describe(IID_IQUAL_PROP, IQUAL_PROP_SLOTS, {
            get_FramesDroppedInRenderer: (_f, [out])=>answerLong(out, stateOf(filter).dropped),
            get_FramesDrawn: (_f, [out])=>answerLong(out, stateOf(filter).drawn),
            get_AvgFrameRate: (_f, [out])=>answerLong(out, 0),
            get_Jitter: (_f, [out])=>answerLong(out, 0),
            get_AvgSyncOffset: (_f, [out])=>answerLong(out, 0),
            get_DevSyncOffset: (_f, [out])=>answerLong(out, 0),
        })] : [],
        ...spec.audio ? [basicAudio(guest, ()=>stateOf(filter).audio, host)] : [],
        ...spec.audio ? [describe(IID_IREFERENCE_CLOCK, IREFERENCE_CLOCK_SLOTS,
            Object.fromEntries(IREFERENCE_CLOCK_SLOTS.map((sig, index)=>[partsOf(sig).name,
                async(/** @type {any} */ _f, /** @type {number[]} */ args)=>{
                    const state = stateOf(filter);
                    if (state.clock === 0)
                    {
                        state.clock = await host.createInstance(CLSID_SYSTEM_CLOCK,
                            IID_IREFERENCE_CLOCK);
                    }
                    return state.clock === 0 ? E_UNEXPECTED
                        : base.call(state.clock, 3 + index,
                            passedOn(sig, args, guest.pointerSize));
                }])))] : [],
    ];

    return new Map(RENDERERS.map(spec=>[spec.clsid, base.defineFilter({
        clsid: spec.clsid,
        state: ()=>/** @type {RendererState} */ ({ primed: false, told: false,
            needsFrame: !!spec.video, window: windowControls(),
            aborted: false, hwnd: 0, destroyed: false, opening: null,
            start: null, end: 0, canvas: canvas(), shownAt: -Infinity, showing: null, due: null,
            completion: null, stamp: [0, 0, 0],
            held: [], waiting: [], drawn: 0, dropped: 0, clock: 0, audio: audioControls(),
            address: 0, length: 0, video: videoControls(),
            generation: 0, pointer: [0, 0], self: [0] }),
        interfaces: filter=>faces(spec, filter),
        destroy: filter=>{
            const state = stateOf(filter);
            cancelEnd(state);
            windows.destroy(filter);
            painter.disconnect(state.canvas);
            releaseHeld(state);
            wake(state);
            if (state.clock !== 0)
            {
                void base.release(state.clock);
            }
        },
        changed,
        stateAnswer,
        pins: owner=>[{
            name: spec.pin,
            managesAllocator: spec.video,
            unavailable: spec.video ? E_FAIL : undefined,
            interfaces: spec.video ? [windows.overlay(owner)] : [],
            id: spec.id,
            direction: 'input',
            types: ()=>spec.audio ? [AUDIO_OFFER] : [],
            accepts: (_pin, type)=>type.major !== GUID_NULL && spec.accepts(type, host),
            connected: (pin, type)=>{
                if (!spec.video)
                {
                    return S_OK;
                }
                const state = stateOf(pin.filter);
                const hr = connectVideo(state.video, type);
                if (hr !== S_OK)
                {
                    return hr;
                }
                state.window.Width = state.video.width;
                state.window.Height = state.video.height;
                if (!painter.connect(state.canvas, state.video))
                {
                    return E_OUTOFMEMORY;
                }
                return host.windows ? windows.connect(pin.filter) : S_OK;
            },
            disconnected: pin=>{
                const state = stateOf(pin.filter);
                state.generation++;
                cancelEnd(state);
                state.end = 0;
                painter.disconnect(state.canvas);
                state.video.header = null;
                state.video.rgb = null;
                state.video.clientWidth = state.video.clientHeight = 0;
                state.video.width = state.video.height = 0;
                state.audio.track?.close();
                state.audio.track = null;
                state.audio.device = null;
                releaseHeld(state);
            },
            receive: serialReceiver(async(sample, thread)=>{
                const state = stateOf(owner);
                if (state.aborted)
                {
                    return E_UNEXPECTED;
                }
                if (owner.pins[0].ended)
                {
                    return spec.video ? E_UNEXPECTED : VFW_E_SAMPLE_REJECTED_EOS;
                }
                const generation = state.generation;
                try
                {
                    if (spec.video && state.video.header)
                    {
                        const hr = await sampleBuffer(host, sample, state, thread);
                        if (hr !== S_OK || generation !== state.generation)
                        {
                            return hr;
                        }
                        if (state.length < state.video.bytes)
                        {
                            // An empty AVI chunk repeats the last picture. A damaged
                            // picture loses just that frame. Refusal ends the stream.
                            if (state.length)
                            {
                                state.dropped++;
                            }
                            return S_OK;
                        }
                        state.video.frame = state.address;
                    }
                    if (clock && owner.clock && (spec.video || spec.audio))
                    {
                        const hr = await timestamp(state, sample, thread);
                        if (hr !== S_OK || generation !== state.generation)
                        {
                            return hr;
                        }
                    }
                    state.primed = true;
                    wake(state);
                    if (spec.audio)
                    {
                        // Preroll makes the stream ready but lies outside the segment.
                        state.self[0] = sample;
                        const preroll = await host.callGuest(guest.method(sample, IS_PREROLL),
                            state.self, thread);
                        if (preroll === S_OK || generation !== state.generation)
                        {
                            return S_OK;
                        }
                    }
                    if (spec.video)
                    {
                        const seen = await whenDue(owner, thread);
                        if (generation !== state.generation)
                        {
                            return S_OK;
                        }
                        if (!seen)
                        {
                            state.dropped++;
                            return S_OK;
                        }
                        await painter.draw(state.canvas, state.video, state.hwnd);
                        state.shownAt = clock?.now() ?? 0;
                        state.primed = true;
                        wake(state);
                        if (generation !== state.generation)
                        {
                            return S_OK;
                        }
                    }
                    state.drawn++;
                    if (owner.state === base.STATE_PAUSED)
                    {
                        await waitForFilter(state.held, 0xffffffff);
                    }
                    return spec.audio && generation === state.generation
                        ? await playSample(host, owner.pins[0], sample, state, thread) : S_OK;
                }
                finally
                {
                    state.address = state.length = state.video.frame = 0;
                    state.pointer[0] = state.pointer[1] = state.self[0] = 0;
                }
            }),
            endOfStream: async pin=>{
                const filter = pin.filter;
                const state = stateOf(filter);
                state.primed = true;
                wake(state);
                if (filter.state === base.STATE_RUNNING)
                {
                    return tellEnd(filter);
                }
                return S_OK;
            },
            flush: (pin, begin)=>{
                const state = stateOf(pin.filter);
                if (begin)
                {
                    cancelEnd(state);
                    state.end = 0;
                    // A held frame goes away. A preroll sample has already returned.
                    if (state.held.length)
                    {
                        state.primed = false;
                    }
                    state.generation++;
                    state.audio.track?.reset();
                    releaseHeld(state);
                }
                else
                {
                    state.told = false;
                }
                return S_OK;
            },
        }],
    })]));
}
