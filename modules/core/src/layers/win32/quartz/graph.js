/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A DirectShow graph joins filters and drives them on one clock. A program
 * may supply its own parser, so a source can serve bytes without a decoder.
 * For decoded clips, tick leaves presentation to the caller outside win32.
 */

import {
    CLSID_FILTER_GRAPH, CLSID_FILTER_GRAPH_NO_THREAD, CLSID_FILTER_MAPPER, CLSID_FILTER_MAPPER2,
    IFILTER_MAPPER_SLOTS, IID_IFILTER_MAPPER,
    IBASIC_VIDEO_SLOTS, IFILTER_GRAPH_SLOTS, IFILTER_MAPPER2_SLOTS,
    IGRAPH_BUILDER_SLOTS, IID_IBASIC_VIDEO, IID_IFILTER_GRAPH,
    IID_IFILTER_MAPPER2, IID_IGRAPH_BUILDER, IID_IMEDIA_CONTROL, IID_IMEDIA_EVENT,
    IID_IMEDIA_EVENT_EX, IID_IMEDIA_POSITION, IID_IMEDIA_SEEKING, IID_IVIDEO_WINDOW,
    IMEDIA_CONTROL_SLOTS, IMEDIA_EVENT_EX_SLOTS, IMEDIA_POSITION_SLOTS,
    IMEDIA_SEEKING_SLOTS, IVIDEO_WINDOW_SLOTS, IID_IMEDIA_EVENT_SINK, IMEDIA_EVENT_SINK_SLOTS,
    IID_IBASE_FILTER, VTABLE,
    IID_IFILTER_GRAPH2, IFILTER_GRAPH2_SLOTS, IID_IBASIC_VIDEO2, IBASIC_VIDEO2_SLOTS,
    IID_IFILTER_MAPPER3, IFILTER_MAPPER3_SLOTS, IID_IGRAPH_CONFIG, IGRAPH_CONFIG_SLOTS,
    IID_IGRAPH_VERSION, IGRAPH_VERSION_SLOTS, IID_IMEDIA_FILTER, IMEDIA_FILTER_SLOTS,
    IID_IOBJECT_WITH_SITE, IOBJECT_WITH_SITE_SLOTS, IID_IVIDEO_FRAME_STEP, IVIDEO_FRAME_STEP_SLOTS,
} from './interfaces.js';
import { describe, handlersOf } from '../common/com-interface.js';
import { lowDword, lParamOf } from '../common/pointers.js';
import { createStreaming } from './stream.js';
import { createSystemClock } from './clock.js';
import { createMemoryAllocator } from './allocator.js';
import { IAM_FILTER_DATA_SLOTS, IID_IAM_FILTER_DATA, createFilterMapper } from './mapper.js';
import {
    WINDOWS_REGISTRATIONS, deviceRegistrations, registerWindowsFilters,
} from './registrations.js';
import { SYSTEM_CODECS } from '../msvfw32/codecs.js';
import { CLSID_SEEKING_PASS_THRU, createPassThru } from './passthru.js';
import {
    CLSID_SYSTEM_DEVICE_ENUM, CLSID_DEVICE_MONIKER, createDeviceEnumeration,
} from '../devenum/devenum.js';
import {
    CLSID_ASYNC_READER, CLSID_MEMORY_ALLOCATOR, CLSID_SYSTEM_CLOCK, IID_IREFERENCE_CLOCK,
} from './interfaces.js';
import { createFilterBase, IID_IENUM_FILTERS } from './filter.js';
import { createFileSource, IID_IFILE_SOURCE_FILTER } from './filesource.js';
import { dispatch } from './automation.js';
import { audioControls, basicAudio, levelAudio } from './controls.js';
import { createRenderers } from './renderers.js';
import { checkCapabilities, createParsers } from './splitters.js';
import { createTransforms } from './transforms.js';
import { createColorSpaceConverter } from './colorspace.js';
import { createAcmWrapper } from './acmwrapper.js';

/**
 * How far a name a program hands these is read: whole, as Windows reads it, up to
 * the 32 767 characters a path may have. A name cut shorter names another file.
 */
const WHOLE_NAME = 32767;

const S_OK = 0x00000000;
const S_FALSE = 0x00000001;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;
const E_NOINTERFACE = 0x80004002;
const E_FAIL = 0x80004005;
const E_POINTER = 0x80004003;
const E_ABORT = 0x80004004;
const E_INVALIDARG = 0x80070057;
const VFW_E_NOT_FOUND = 0x80040216;
const VFW_E_CANNOT_CONNECT = 0x80040217;
const VFW_E_CANNOT_RENDER = 0x80040218;
const VFW_E_WRONG_STATE = 0x80040227;
const VFW_E_CANNOT_LOAD_SOURCE_FILTER = 0x80040241;

/** Event codes. All three end a playback loop; only the reason differs. */
const EC_COMPLETE = 0x01;
const EC_USERABORT = 0x02;
const EC_ERRORABORT = 0x03;

/** OAFilterState, which GetState reports. */
const STATE_STOPPED = 0;
const STATE_PAUSED = 1;
const STATE_RUNNING = 2;

/** Give all filters 50 ms to enter Run before the first timestamp is due. */
const RUN_LEAD = 500000n;

/** SetNotifyFlags' one flag: notifications are registered but not posted. */
const AM_MEDIAEVENT_NONOTIFY = 0x01;

/**
 * What IBasicVideo reports for a stream nothing decoded.
 *
 * A program sizes its window from this before playback starts, so answering
 * with a failure would leave it computing a rectangle from an uninitialised
 * pair. These are the dimensions of the mode this era of program assumes when
 * it has nothing better.
 */
/** OLE Automation's booleans, which IVideoWindow's Visible and AutoShow are. */
const OATRUE = -1;
const OAFALSE = 0;

/** ShowWindow's commands, which WindowState holds. */
const SW_HIDE = 0;
const SW_SHOWNORMAL = 1;

const DEFAULT_VIDEO_WIDTH = 640;
const DEFAULT_VIDEO_HEIGHT = 480;

/** IMediaSeeking's positioning flags: the low two bits say how to read the position. */
const AM_SEEKING_POSITIONING_MASK = 0x03;
const AM_SEEKING_ABSOLUTE = 0x01;
const AM_SEEKING_RELATIVE = 0x02;
const AM_SEEKING_RETURN_TIME = 0x08;

/**
 * How many frames one tick may decode, and how many times it may advance the
 * sound.
 *
 * ponytail: a fixed catch-up budget rather than dropping frames to keep the
 * clock. A run that stalls for a second falls behind and the film plays slower
 * instead of skipping; correcting that needs a decoder that can seek, and this
 * one decodes forward only.
 */
const FRAMES_PER_TICK = 4;
const STEPS_PER_TICK = 16;

/**
 * How far the picture may be decoded past the sound that has been heard.
 *
 * A frame is shown the moment it is decoded, so this is also how far the
 * picture leads the sound; the sound is read this far past the picture. It is a
 * lead rather than nothing because sound handed over ahead is what keeps a
 * device fed through a turn that took a while, and a device left with nothing
 * is heard at once where a frame a fifth of a second early is not.
 */
const SOUND_LEAD_MS = 200;

/**
 * How long the sound may fail to move before the film stops following it.
 *
 * Nothing may be draining what the mixer writes -- a build with no device, a
 * context a browser has suspended -- and a film that follows a sound which has
 * stopped is a still picture. Once nothing has been heard for this long the
 * picture goes back to the host clock alone, and says so.
 */
const SOUND_STALL_MS = 500;

/** A REFERENCE_TIME is a hundred nanoseconds. */
const TICKS_PER_SECOND = 10_000_000;

/** IVideoWindow's long properties, each with a put_ and a get_ slot. */
const WINDOW_PROPERTIES = [
    'WindowStyle', 'WindowStyleEx', 'AutoShow', 'WindowState', 'BackgroundPalette',
    'Visible', 'Left', 'Width', 'Top', 'Height', 'Owner', 'MessageDrain',
    'BorderColor', 'FullScreenMode',
];

/** Those of them that are an OAHWND: a window's handle in a LONG_PTR. */
const WINDOW_HANDLES = new Set(['Owner', 'MessageDrain']);

/** @typedef {import('./clip.js').VideoClip} VideoClip */

/**
 * @typedef {Object} GraphEvent
 * @property {number} code    EC_COMPLETE, EC_USERABORT or EC_ERRORABORT.
 * @property {number} param1
 * @property {number} param2
 */

/**
 * @typedef {Object} NotifyTarget
 * @property {number} hwnd      Zero once nothing is registered.
 * @property {number} message   The private message the window expects.
 * @property {number | bigint} instance  Handed back as the message's lParam.
 * @property {number} flags
 */

/**
 * @typedef {Object} FilterGraphState
 * @property {number} state         One of the STATE_ constants.
 * @property {boolean} loaded       Whether a stream was actually rendered.
 * @property {number} failure       Why not, for the event Run raises.
 * @property {NotifyTarget} notify
 * @property {GraphEvent[]} events
 * @property {Record<string, number>} window
 * @property {import('./controls.js').AudioControls} audio
 * @property {{ width: number, height: number }} video
 * @property {{ source: [number, number, number, number] | null,
 *     destination: [number, number, number, number] | null }} placement
 *           IBasicVideo's rectangles, left, top, width, height; null for the default.
 * @property {VideoClip | null} clip   What RenderFile opened, when it opened one.
 * @property {number} film             Which clip this is, so that whoever plays
 *                                     the sound can tell one from the next.
 * @property {number} shown            Frames handed over so far: the film's position.
 * @property {boolean} pictureDone     Whether the picture has said `end`.
 * @property {boolean} soundDone       Whether the sound has said `end`.
 * @property {number} soundMs
 *           Milliseconds of this film's own sound handed over so far, which is
 *           where the sound has reached in the film -- as against where it has
 *           reached in the room, which is this less what is still owed.
 * @property {number} heardMs
 *           The furthest the sound has been heard, in milliseconds of the film.
 *           Monotonic: a position that went backwards would take the picture
 *           back with it.
 * @property {number | null} soundMovedAt
 *           Host milliseconds the sound was last seen making progress. Null
 *           while nothing is reporting it at all.
 * @property {number | null} startedAt
 *           Host milliseconds the present run began, moved forward by whatever
 *           a pause or a decode that could not keep up cost. Null until the
 *           first tick after Run, so that Run needs no clock of its own.
 * @property {boolean} finished        Whether EC_COMPLETE has been raised.
 * @property {number} renderers       Renderers expected to report each end of stream.
 * @property {number} completed       End notifications received for this segment.
 * @property {boolean} individual     The program wants each renderer's own EC_COMPLETE.
 * @property {number} eventHandle  The kernel event GetEventHandle hands out, made with the
 *           graph's first ask; zero until then.
 * @property {number} version   IGraphVersion's: one more each time a filter joins or leaves.
 * @property {bigint} runStart  Reference time corresponding to stream time zero.
 * @property {bigint} segment  Media position accepted on the most recent seek.
 * @property {bigint} seekTime  Stream time when the segment started.
 * @property {bigint | null} pausedTime  Stream time frozen by Pause, null before the first Run.
 * @property {boolean} autoClock
 * @property {number} syncSource  The reference clock IMediaFilter was given, one reference held.
 * @property {number} site        The site IObjectWithSite was given, one reference held.
 * @property {number} sourceAt  Where the decoded source joined the list.
 * @property {number[]} filters
 *           Filters the program added itself, one reference held on each: a
 *           renderer it wrote, which the graph starts and stops with itself.
 * @property {import('./stream.js').Source | null} source
 *           What AddSourceFilter opened, which feeds those filters rather than
 *           a window of the graph's own.
 * @property {(() => void) | null} [ended]
 *           Told once the film reached its end or was stopped by `stopWhen`:
 *           a film played without COM (`film`) has no event queue to read.
 * @property {(() => boolean) | null} [stopWhen]
 *           Asked at every tick of a film played without COM; true stops it
 *           there, as a break key stops a film MCI plays.
 */

/**
 * A film played without COM, by winmm's MCI video devices: the same clip, the
 * same clock and the same window a filter graph plays, driven by calls rather
 * than by interfaces.
 *
 * @typedef {Object} Film
 * @property {(name: string) => Promise<boolean>} open
 *           Opens the file through the decoder; false when it cannot be read
 *           or decoded.
 * @property {() => { width: number, height: number }} size
 * @property {(place: { owner?: number, left?: number, top?: number, width?: number,
 *     height?: number, visible?: boolean, fullScreen?: boolean }) => void} place
 *           Where the picture goes: the window it belongs to, the rectangle in
 *           that window's client area, whether it shows, whether it covers the
 *           screen.
 * @property {() => { owner: number, left: number, top: number, width: number,
 *     height: number, visible: boolean }} placement
 * @property {() => void} play   Runs from where it is; shows the picture.
 * @property {() => void} stop
 * @property {() => void} close  Stops it and lets the clip go.
 * @property {() => 'playing' | 'stopped'} mode
 * @property {() => { frames: number, shown: number }} position
 * @property {(listener: (() => void) | null) => void} whenEnded
 *           Told once the film reached its end or `stopWhen` stopped it.
 * @property {(check: (() => boolean) | null) => void} stopWhen
 *           Asked at every tick while it plays; true stops it.
 */

/**
 * Only a decoded clip can feed a video pin directly.
 * @param {QuartzHost} host @param {string} name
 */
function openMedia(host, name){
    return name === '' ? null : host.video?.open(name) ?? null;
}

/** @returns {FilterGraphState} */
function newGraphState(){
    return {
        state: STATE_STOPPED,
        loaded: false,
        failure: VFW_E_CANNOT_RENDER,
        notify: { hwnd: 0, message: 0, instance: 0, flags: 0 },
        events: [],
        window: {
            ...Object.fromEntries(WINDOW_PROPERTIES.map(name=>[name, 0])),
            // A video window starts hidden, sized to the stream, and shows
            // itself when the graph first pauses or runs; a program reads
            // these back before it has set anything.
            AutoShow: OATRUE,
            Visible: OAFALSE,
            WindowState: SW_HIDE,
            Width: DEFAULT_VIDEO_WIDTH,
            Height: DEFAULT_VIDEO_HEIGHT,
        },
        audio: audioControls(),
        video: { width: DEFAULT_VIDEO_WIDTH, height: DEFAULT_VIDEO_HEIGHT },
        placement: { source: null, destination: null },
        clip: null,
        film: 0,
        shown: 0,
        pictureDone: false,
        soundDone: false,
        soundMs: 0,
        heardMs: 0,
        soundMovedAt: null,
        startedAt: null,
        finished: false,
        renderers: 0, completed: 0, individual: false,
        filters: [],
        sourceAt: 0,
        source: null,
        version: 0,
        eventHandle: 0,
        syncSource: 0, autoClock: true, runStart: 0n, pausedTime: null,
        segment: 0n, seekTime: 0n,
        site: 0,
    };
}

/**
 * @typedef {Object} QuartzHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(message: { hwnd: number, message: number,
 *                        wParam: number, lParam: number }) => void} post
 *           Puts a message in the thread's queue, which is how a graph reaches
 *           the window a program gave it.
 * @property {{ open: (path: string) => VideoClip | Promise<VideoClip | null> | null }
 *           | undefined} [video]
 *           Where a file becomes a decoded clip, if a decoder is installed.
 * @property {((api: string, detail: string) => void) | undefined} [divergence]
 *           Where "this call succeeded and did not do all of what it promises"
 *           goes, once per distinct difference.
 * @property {{ create: () => number, set: (handle: number) => void,
 *     reset: (handle: number) => void, close: (handle: number) => void } | undefined} [events]
 *           Kernel events by handle: the one IMediaEvent::GetEventHandle hands
 *           out, manual-reset and signalled while the queue holds an event.
 *           Absent, GetEventHandle refuses as before.
 * @property {(import('../devenum/devenum.js').DevEnumHost
 *     & { store: import('../devenum/devenum.js').FilterStore }) | undefined} [devices]
 *           What the filter mappers and the device enumerator keep their
 *           registrations in and hand them out through. Absent, a registration
 *           is accepted and forgotten, and nothing is enumerated.
 * @property {import('./clock.js').ClockHost | undefined} [clock]
 *           The machine's clock and its timers, which CLSID_SystemClock is built
 *           on. Absent, the class is not registered, as on a machine without it.
 * @property {(import('./filter.js').FilterHost
 *     & { files: import('./filesource.js').FileSourceHost }) | undefined} [filters]
 *           What quartz's own filters are built on: the program's memory and
 *           objects, this process's classes, and the volume's files File Source
 *           reads. Absent, the filter classes are not registered.
 * @property {import('./stream.js').StreamHost | undefined} [stream]
 *           What joining a program's own filters to a graph needs: calling into
 *           its objects, handing out ours, and a thread to call it from. Absent,
 *           AddFilter and AddSourceFilter refuse as a machine with no such
 *           filters would.
 */

/**
 * Every class quartz.dll implements, ready to be registered.
 *
 * @param {QuartzHost} host
 * @param {ReturnType<typeof createFilterBase> | null} base
 */
function createQuartz(host, base){
    const { guest } = host;
    // The mappers' registrations and the device enumerator over them (`mapper.js`).
    const devices = host.devices
        ? createDeviceEnumeration(host.devices, host.devices.store) : null;
    const mapping = host.devices && devices
        ? createFilterMapper(host.devices, host.devices.store, devices) : null;
    /**
     * An out the caller may pass as NULL, written by `set`: E_POINTER for none.
     *
     * @param {(address: number, value: number) => void} set
     * @returns {(address: number, value: number) => number} an HRESULT
     */
    const answerOut = set=>(address, value)=>{
        if (address === 0)
        {
            return E_POINTER;
        }
        set(address, value);
        return S_OK;
    };
    const answerLong = answerOut(guest.set32);
    const answerPointer = answerOut(guest.setPtr);
    /** LONG_PTR: a handle or a parameter at the process's width, its sign carried. */
    const answerLongPtr = answerOut(guest.setIptr);
    /** REFTIME, which is a double in seconds. */
    const answerDouble = answerOut(guest.setF64);
    /** REFERENCE_TIME, which is a LONGLONG. */
    const answerTime = answerOut(guest.set64);

    /** @param {number} seconds @returns {number} the same in REFERENCE_TIME units */
    const reference = seconds=>Math.round(seconds * TICKS_PER_SECOND);

    /**
     * Several out-parameters at once, the shape most of the getters below have.
     * Every one is filled even if an earlier one could not be, because a caller
     * that passed four pointers reads all four; the answer is the first failure.
     *
     * @param {(address: number, value: number) => number} write
     * @param {[number, number][]} outputs  address and value, in argument order.
     */
    const writeEach = (write, outputs)=>outputs.reduce(
        (result, [address, value])=>{
            const written = write(address, value);
            return result === S_OK ? written : result;
        }, S_OK);

    /**
     * Reports a failure having zeroed the pointer it refused to fill: a program
     * checks the pointer at least as often as the HRESULT, and one left holding
     * whatever was on the stack is a pointer it will call through.
     *
     * @param {number} out @param {number} result
     */
    const refuse = (out, result)=>{
        if (out !== 0)
        {
            answerPointer(out, 0);
        }
        return result;
    };

    /**
     * Queues an event and tells the notify window there is one.
     *
     * The window is only ever told that something happened -- the event itself
     * is collected with GetEvent -- so wParam is zero and lParam carries the
     * instance data the program registered, which is what quartz posts.
     *
     * @param {FilterGraphState} graph
     * @param {number} code @param {number} param1 @param {number} param2
     */
    const raise = (graph, code, param1, param2)=>{
        const { hwnd, message, instance, flags } = graph.notify;
        // With notification turned off nothing is queued, and the handle is
        // raised only by the end of a stream: the program waits for the film to
        // finish without reading events (SetNotifyFlags' documentation).
        if ((flags & AM_MEDIAEVENT_NONOTIFY) !== 0)
        {
            if (code === EC_COMPLETE && graph.eventHandle !== 0)
            {
                host.events?.set(graph.eventHandle);
            }
            return;
        }
        graph.events.push({ code, param1, param2 });
        if (graph.eventHandle !== 0)
        {
            host.events?.set(graph.eventHandle);
        }
        if (hwnd !== 0)
        {
            host.post({ hwnd, message, wParam: 0, ...lParamOf(instance) });
        }
    };

    /**
     * The next event, the handle lowered once the queue is empty: it is up
     * exactly while there is something to collect.
     *
     * @param {FilterGraphState} graph @returns {GraphEvent | undefined}
     */
    const takeEvent = graph=>{
        const event = graph.events.shift();
        if (graph.events.length === 0 && graph.eventHandle !== 0)
        {
            host.events?.reset(graph.eventHandle);
        }
        return event;
    };

    const streaming = host.stream ? createStreaming(host.stream) : null;

    /** Graphs with a clip that are running, so `tick` knows what to advance. */
    /** @type {Set<FilterGraphState>} */
    const playing = new Set();

    /** @param {FilterGraphState} graph @returns {number} seconds, zero without a clip */
    const duration = graph=>{
        const clip = graph.source?.clip ?? graph.clip;
        return clip && clip.fps > 0 ? clip.frameCount / clip.fps : 0;
    };

    /** @param {FilterGraphState} graph @returns {number} seconds shown so far */
    const position = graph=>{
        const clip = graph.source?.clip ?? graph.clip;
        return clip && clip.fps > 0 ? (graph.source?.shown ?? graph.shown) / clip.fps : 0;
    };

    /**
     * The one event a playback loop is owed, raised once.
     *
     * DirectShow hands each event out exactly once and a program drains the
     * queue with `while (SUCCEEDED(GetEvent))`; raising completion again on the
     * next tick would refill the queue as fast as the program empties it and
     * the loop would never end.
     *
     * @param {FilterGraphState} graph
     */
    const complete = graph=>{
        if (graph.finished)
        {
            return;
        }
        graph.finished = true;
        playing.delete(graph);
        raise(graph, EC_COMPLETE, S_OK, 0);
        graph.ended?.();
    };

    /**
     * A video window with AutoShow set shows itself when the graph pauses or
     * runs, whatever its visibility was left at; stopping leaves it as it is.
     *
     * @param {FilterGraphState} graph
     */
    const autoShow = graph=>{
        if (graph.window.AutoShow !== OAFALSE)
        {
            graph.window.Visible = OATRUE;
            graph.window.WindowState = SW_SHOWNORMAL;
        }
    };

    /**
     * Running is where a graph that could not be built has to say so: building
     * it failed earlier, and a program that ignored that HRESULT is still owed
     * the event its playback loop waits for.
     *
     * @param {FilterGraphState} graph @param {bigint} [start]
     */
    const run = (graph, start = 0n)=>{
        if (streaming && graph.filters.length > 0)
        {
            return startFilters(graph, start);
        }
        graph.state = STATE_RUNNING;
        autoShow(graph);
        if (!graph.loaded)
        {
            raise(graph, EC_ERRORABORT, graph.failure, 0);
            return S_OK;
        }
        if (graph.clip)
        {
            // The clock starts at the first tick rather than here, so that Run
            // needs no clock of its own and a graph run before anything drives
            // it does not lose the time in between.
            graph.startedAt = null;
            playing.add(graph);
            return S_OK;
        }
        // A25 keeps the playback loop safe when no decoder could open the film.
        complete(graph);
        return S_OK;
    };

    /**
     * SetSyncSource(NULL) explicitly disables scheduling. Only a graph left
     * on automatic selection can pick a clock on the way out of Stopped.
     * @param {FilterGraphState} graph @param {any} thread @param {number} [given]
     */
    const selectClock = async(graph, thread, given)=>{
        if (!streaming)
        {
            return E_NOTIMPL;
        }
        let clock = given;
        if (clock === undefined)
        {
            clock = await streaming.connectedClock(thread, graph.filters);
            if (!clock && host.filters)
            {
                clock = await host.filters.createInstance(CLSID_SYSTEM_CLOCK, IID_IREFERENCE_CLOCK);
            }
            if (!clock)
            {
                return E_FAIL;
            }
        }
        else if (clock)
        {
            await streaming.call(thread, clock, VTABLE.AddRef);
        }
        const before = graph.syncSource;
        let release = clock;
        try
        {
            const result = await streaming.setClock(thread, graph.filters, clock, before);
            if ((result | 0) >= 0)
            {
                graph.syncSource = clock;
                graph.autoClock = given === undefined;
                release = before;
            }
            return result;
        }
        finally
        {
            if (release)
            {
                await streaming.call(thread, release, VTABLE.Release);
            }
        }
    };

    /**
     * @param {FilterGraphState} graph @param {number} slot @param {number} state
     * @param {any} [thread] @param {bigint} [start]
     */
    const moveFilters = async(graph, slot, state, thread = host.stream?.currentThread(),
        start = 0n)=>
    {
        playing.delete(graph);
        const filters = /** @type {NonNullable<typeof streaming>} */ (streaming);
        if (graph.state === STATE_STOPPED && state === STATE_PAUSED && !graph.loaded)
        {
            // A short stream can end before the last renderer has entered Run.
            const count = await filters.rendererCount(thread, graph.filters);
            if ((count | 0) < 0)
            {
                return count;
            }
            graph.renderers = count;
            graph.completed = 0;
        }
        if (slot === VTABLE.FilterPause && graph.autoClock && !graph.syncSource && host.filters)
        {
            const selected = await selectClock(graph, thread);
            if ((selected | 0) < 0)
            {
                return selected;
            }
        }
        let result = S_OK;
        if (state === STATE_STOPPED || !graph.syncSource)
        {
            graph.runStart = 0n;
            graph.pausedTime = null;
        }
        else if (start)
        {
            graph.runStart = start;
        }
        else if ((state === STATE_RUNNING) !== (graph.state === STATE_RUNNING))
        {
            const now = await filters.referenceTime(thread, graph.syncSource);
            if (typeof now === 'number')
            {
                result = now;
            }
            else if (state === STATE_RUNNING)
            {
                graph.runStart = graph.pausedTime === null ? now + RUN_LEAD
                    : now - graph.pausedTime;
            }
            else
            {
                graph.pausedTime = now - graph.runStart;
            }
        }
        if (result === S_OK)
        {
            result = state === STATE_STOPPED
                ? await filters.stop(thread, graph.filters, graph.state)
                : await filters.each(thread, graph.filters, slot, graph.runStart);
        }
        if ((result | 0) < 0 && state !== STATE_STOPPED)
        {
            // A failed transition may have left another filter holding its allocator.
            await filters.each(thread, graph.filters, VTABLE.FilterStop);
            graph.state = STATE_STOPPED;
            graph.pausedTime = null;
            graph.seekTime = 0n;
            graph.finished = false;
            return result;
        }
        graph.state = state;
        if (state === STATE_STOPPED)
        {
            graph.seekTime = 0n;
            graph.finished = false;
        }
        if (state === STATE_RUNNING && graph.source)
        {
            graph.source.startedAt = null;
            graph.startedAt = null;
            playing.add(graph);
        }
        return (result | 0) < 0 || result === S_FALSE ? result : S_OK;
    };

    /** @param {FilterGraphState} graph @param {bigint} start */
    const startFilters = async(graph, start)=>{
        // Pause can let the streaming thread run before we issue Run.
        const thread = host.stream?.currentThread();
        const paused = graph.state === STATE_STOPPED
            ? await moveFilters(graph, VTABLE.FilterPause, STATE_PAUSED, thread) : S_OK;
        if ((paused | 0) < 0)
        {
            return paused;
        }
        const running = await moveFilters(graph, VTABLE.FilterRun, STATE_RUNNING, thread, start);
        // A renderer may still be waiting for its first sample after Run returns.
        return running === S_OK ? paused : running;
    };

    /** @param {FilterGraphState} graph @param {number} result */
    const recordFailure = (graph, result)=>{
        graph.loaded = false;
        graph.failure = result;
        return result;
    };

    /**
     * Which film any of these graphs is on. Handed out rather than counted per
     * graph, so that whoever plays the sound of one can tell it apart from the
     * next without knowing which graph it came from.
     */
    let films = 0;

    /**
     * A new film for the graph's own window: everything counted for the last
     * one starts again, and the clip, when there is one, sizes the window.
     *
     * @param {FilterGraphState} graph @returns {(clip: VideoClip | null) => number}
     */
    const present = graph=>{
        graph.clip?.close();
        graph.loaded = true;
        graph.clip = null;
        graph.film = ++films;
        graph.shown = 0;
        graph.pictureDone = false;
        graph.soundDone = false;
        graph.soundMs = 0;
        graph.heardMs = 0;
        graph.soundMovedAt = null;
        graph.startedAt = null;
        graph.finished = false;
        return clip=>{
            graph.clip = clip;
            if (clip)
            {
                graph.video.width = clip.width;
                graph.video.height = clip.height;
                graph.window.Width = clip.width;
                graph.window.Height = clip.height;
            }
            return S_OK;
        };
    };

    /**
     * @param {FilterGraphState} graph @param {number} path
     * @param {import('../ole32/objects.js').ComObject} self
     */
    const render = (graph, path, self)=>{
        const took = present(graph);
        const stream = host.stream;
        if (stream && streaming && graph.filters.length && !graph.source)
        {
            // Capture the caller before opening the file can park its thread.
            const thread = stream.currentThread();
            const file = path ? guest.wstr(path, WHOLE_NAME * 2) : '';
            return Promise.resolve(openMedia(host, file)).catch(()=>null).then(async clip=>{
                const source = clip?.hasVideo ? streaming.createSource(clip, file, file, ()=>{
                    self.addRef();
                    return stream.publish(self, IID_IFILTER_GRAPH);
                }) : null;
                const connected = await streaming.renderTo(source, graph.filters, thread);
                if (source && connected)
                {
                    source.autoAudio = true;
                    graph.source = source;
                    graph.video.width = source.width;
                    graph.video.height = source.height;
                    graph.window.Width = source.width;
                    graph.window.Height = source.height;
                    return S_OK;
                }
                if (source)
                {
                    source.clip = null;
                    streaming.close(source);
                }
                return took(clip);
            });
        }

        // Opening reads a file, and reading one may mean waiting for it: a
        // bundle answers in blocks over the network. The bridge parks the
        // calling thread on a promise the same way it does for any other call
        // that cannot answer yet, and a real graph is no quicker -- building
        // one opens the file and reads its headers before it returns.
        const opened = openMedia(host, host.video && path
            ? guest.wstr(path, WHOLE_NAME * 2) : '');
        return typeof (/** @type {any} */ (opened))?.then === 'function'
            ? /** @type {Promise<VideoClip | null>} */ (opened).then(took, ()=>took(null))
            : took(/** @type {VideoClip | null} */ (opened));
    };

    /**
     * Stopping ends the presentation and lets the clip go.
     *
     * Rewinding is what a real graph does here, and this decoder only reads
     * forward: a program that stops and runs again gets what is left, which is
     * usually nothing. Said out loud rather than silently replayed from the
     * middle.
     *
     * @param {FilterGraphState} graph
     */
    const stopGraph = graph=>{
        if (streaming && graph.filters.length > 0)
        {
            return moveFilters(graph, VTABLE.FilterStop, STATE_STOPPED);
        }
        graph.state = STATE_STOPPED;
        playing.delete(graph);
        if (graph.clip && graph.shown > 0 && !graph.finished)
        {
            host.divergence?.('DirectShow',
                'IMediaControl::Stop cannot rewind: this decoder reads forward only,'
                + ' so running the same graph again resumes rather than restarting');
        }
        return S_OK;
    };

    /**
     * Advances every running clip as far as the clock says, and as far as its
     * own sound has been heard.
     *
     * Driven from outside because a filter graph has no thread here and win32
     * may not reach the layer that would show a frame. What comes back is the
     * newest frame decoded this tick -- a view into the decoder's memory, good
     * until the next call into it -- and whatever sound came with it.
     *
     * A film has one timeline and used to be advanced along it by two clocks:
     * the picture was decoded at the rate the host counted seconds, the sound
     * played at the rate a device consumed it, and whatever the difference was
     * accumulated for as long as the film ran. The host clock still moves the
     * film -- it is the one thing that cannot stop -- but the picture waits
     * whenever the sound it has already produced has not been heard yet, which
     * is what keeps the two together. Waiting rather than following outright:
     * a sound clock that stops because a device starved would otherwise stop
     * the film with it, and the film would play in slow motion.
     *
     * @param {number} nowMs  The host clock, which the film advances against.
     * @param {number | null} [soundOwedMs]
     *        Milliseconds of the running film's own sound handed over and not
     *        played yet. Null where nothing can say -- no mixer, nothing
     *        draining it, a film that has produced no sound yet -- and then
     *        nothing holds the picture back and the graph says so.
     * @param {import('./clip.js').FilmAudio} [play] synchronous mixer
     * @returns {{ hwnd: number, width: number, height: number,
     *             window: { left: number, top: number, width: number, height: number,
     *                       visible: boolean, fullScreen: boolean },
     *             bgra: Uint8Array | null, audio: Int16Array[],
     *             sampleRate: number, channels: number,
     *             positionMs: number, film: number } | null}
     */
    const tick = (nowMs, soundOwedMs = null, play = undefined)=>(
        playing.size === 0 ? null : playFilms(nowMs, soundOwedMs, play));

    /**
     * `tick` where a film plays. Apart from it, as its closures hold what it is given and that
     * costs a context at every call: asked at every turn, and most programs play no film.
     *
     * @param {number} nowMs @param {number | null} soundOwedMs
     * @param {import('./clip.js').FilmAudio} [play]
     */
    const playFilms = (nowMs, soundOwedMs, play)=>{
        /** @type {ReturnType<typeof tick>} */
        let shown = null;
        for (const graph of [...playing])
        {
            const source = graph.source;
            // A manually connected output pin carries video alone. RenderFile
            // also renders the audio track, even with a guest video renderer.
            if (source && (!source.autoAudio || !source.clip?.hasAudio))
            {
                streaming?.feed(source, nowMs);
                continue;
            }
            const clip = source?.clip ?? graph.clip;
            if (!clip)
            {
                playing.delete(graph);
                continue;
            }
            if (graph.stopWhen?.() === true)
            {
                stopGraph(graph);
                graph.ended?.();
                continue;
            }
            if (graph.startedAt === null)
            {
                graph.startedAt = nowMs - (source && clip.fps ? source.shown * 1000 / clip.fps : 0);
            }
            // Where the sound has reached in the room: everything handed over,
            // less what is still waiting to be played.
            if (soundOwedMs === null)
            {
                // Nothing is reporting the sound, so nothing about it has stood
                // still: the wait is armed again from whenever a first report
                // arrives. What has been handed over is emphatically not
                // credited as heard here -- that would place the picture
                // against sound nobody has played.
                graph.soundMovedAt = nowMs;
            }
            else
            {
                const heard = Math.max(0, graph.soundMs - soundOwedMs);
                if (graph.soundMovedAt === null || heard > graph.heardMs)
                {
                    graph.heardMs = heard;
                    graph.soundMovedAt = nowMs;
                }
            }
            // A sound that has not moved for this long is one nothing is
            // playing -- a device that stopped, or one that cannot keep up
            // while the machine decodes. The film must not wait on either: it
            // goes back to the host clock, because a film at half speed is a
            // worse fault than one whose sound is late.
            const moving = soundOwedMs !== null
                && nowMs - graph.soundMovedAt < SOUND_STALL_MS;
            if (!moving && clip.hasAudio)
            {
                host.divergence?.('DirectShow',
                    soundOwedMs === null
                        ? 'a film is running on the host clock alone because nothing is'
                            + ' reporting its sound: the picture may drift against it'
                        : 'a film is running on the host clock alone because its sound has'
                            + ' stopped moving: the picture may drift against it');
            }
            // The whole of the synchronisation: the picture is decoded to just
            // ahead of the sound a person is actually hearing -- far enough
            // ahead to keep a device fed through a turn that took a while, and
            // no further. The host clock is only the fallback.
            const want = moving
                ? Math.floor((graph.heardMs + SOUND_LEAD_MS) * clip.fps / 1000)
                : Math.floor((nowMs - graph.startedAt) * clip.fps / 1000);
            /** @type {Int16Array[]} */
            const audio = [];
            /** @type {Uint8Array | null} */
            let frame = null;
            // The sound first, on its own reading of the file: as far past
            // where the picture is going as the lead, whatever the picture has
            // reached in the file. A muxer may lay the sound seconds behind
            // its picture, and read in the file's order it was reached only by
            // decoding the picture that far ahead; the sound ran out, stalled,
            // and the film went over to the host clock and back - in jerks.
            const soundTo = want * 1000 / clip.fps + SOUND_LEAD_MS;
            let steps = 0;
            let sent = false;
            // Where several graphs compete only the last to produce a
            // picture or sound is shown. Keep their old selection order.
            const send = play && playing.size === 1
                ? (/** @type {Int16Array} */ samples)=>{
                    levelAudio(graph.audio, samples, clip.channels);
                    play(samples, graph.film, clip.sampleRate, clip.channels);
                    graph.soundMs += samples.length / clip.channels * 1000 / clip.sampleRate;
                    sent = true;
                } : undefined;
            while (clip.hasAudio && !graph.soundDone && graph.soundMs < soundTo
                && steps++ < STEPS_PER_TICK)
            {
                const what = clip.decodeAudio();
                const block = clip.readAudio(send);
                if (block)
                {
                    levelAudio(graph.audio, block, clip.channels);
                    audio.push(block);
                    graph.soundMs += block.length / clip.channels * 1000 / clip.sampleRate;
                }
                graph.soundDone = what === 'end';
                if (what === 'wait')
                {
                    break;
                }
            }
            // Then the picture, decoded only as it is due. Last, because a frame
            // is a view into the decoder good until the next call into it.
            let decoded = 0;
            if (source)
            {
                const done = graph.soundDone && (!moving || (soundOwedMs ?? 0) <= 20);
                streaming?.feed(source, nowMs, moving ? graph.heardMs : null, done);
                graph.shown = source.shown;
            }
            else
            {
                while (!graph.pictureDone && graph.shown < want && decoded < FRAMES_PER_TICK)
                {
                    const what = clip.decode();
                    if (what === 'wait')
                    {
                        break;
                    }
                    if (what === 'frame')
                    {
                        graph.shown++;
                        decoded++;
                        frame = clip.frame();
                        continue;
                    }
                    graph.pictureDone = true;
                }
            }
            if (!source && graph.pictureDone && (graph.soundDone || !clip.hasAudio))
            {
                complete(graph);
            }
            // Whatever the budget could not reach is time the film does not get
            // to have: the clock is moved up to what was actually shown, so a
            // stall slows playback rather than throwing frames away. A wait on
            // the sound is credited the same way -- time the clock kept while
            // the film was held would be spent on frames the moment it resumed,
            // and the wait would have bought nothing.
            if (!source && (moving || graph.shown < want))
            {
                graph.startedAt = nowMs - (graph.shown * 1000 / clip.fps);
            }
            if (frame || sent || audio.length > 0)
            {
                shown = {
                    hwnd: graph.window.Owner >>> 0,
                    width: clip.width,
                    height: clip.height,
                    // Where the program laid the video window out in its
                    // owner, and whether it is showing at all: the picture
                    // belongs there, not over the whole screen.
                    window: {
                        left: graph.window.Left | 0,
                        top: graph.window.Top | 0,
                        width: graph.window.Width | 0,
                        height: graph.window.Height | 0,
                        visible: graph.window.Visible !== OAFALSE,
                        // Full-screen mode covers the screen whatever the
                        // rectangle says, which is left as it was for after.
                        fullScreen: graph.window.FullScreenMode !== OAFALSE,
                    },
                    bgra: frame,
                    audio,
                    // Where this frame sits in the film, so that whoever plays
                    // the sound can say how far apart the two have got.
                    positionMs: graph.shown * 1000 / clip.fps,
                    // Which film it belongs to: the sound of the last one is
                    // not played over this one, and the clock the picture
                    // follows starts again at zero.
                    film: graph.film,
                    // The film's own rate, which is its own and not the
                    // device's: whoever plays it has to open a track for it
                    // rather than assume the mixer's.
                    sampleRate: clip.sampleRate,
                    channels: clip.channels,
                };
            }
        }
        return shown;
    };

    /** @type {Record<string, (graph: FilterGraphState, args: number[]) => number>} */
    const windowProperties = {};
    for (const name of WINDOW_PROPERTIES)
    {
        windowProperties[`put_${name}`] = (graph, [value])=>{
            graph.window[name] = lowDword(value) | 0;
            return S_OK;
        };
        const answer = WINDOW_HANDLES.has(name) ? answerLongPtr : answerLong;
        windowProperties[`get_${name}`] = (graph, [out])=>answer(out, graph.window[name]);
    }

    /**
     * A seek on a graph whose source feeds the program's renderer. Back to the
     * start is the one this decoder can do -- the file is opened again -- and
     * it is the one a looping film asks for; anywhere else is said out loud.
     *
     * @param {FilterGraphState} graph @param {number} seconds
     * @returns {number | Promise<number> | null} null for a graph with no such source
     */
    const seekSource = (graph, seconds)=>{
        const source = graph.source;
        if (!source || !streaming)
        {
            return null;
        }
        if (seconds > 0)
        {
            host.divergence?.('DirectShow',
                'a seek to anywhere but the start is accepted and does not move:'
                + ' this decoder reads forward only');
            return S_OK;
        }
        const restart = streaming.restart;
        /** @param {VideoClip | null} clip */
        const took = clip=>{
            if (source.autoAudio)
            {
                present(graph);
            }
            restart(source, clip);
            return S_OK;
        };
        const opened = host.video?.open(source.path) ?? null;
        return typeof (/** @type {any} */ (opened))?.then === 'function'
            ? /** @type {Promise<VideoClip | null>} */ (opened).then(took, ()=>took(null))
            : took(/** @type {VideoClip | null} */ (opened));
    };

    /** A REFTIME pushed as two words. @param {number} low @param {number} high */
    const doubleOf = (low, high)=>{
        const view = new DataView(new ArrayBuffer(8));
        view.setUint32(0, low >>> 0, true);
        view.setUint32(4, high >>> 0, true);
        return view.getFloat64(0, true);
    };

    /**
     * A parser can pull bytes even if no decoder can present the film.
     *
     * @param {FilterGraphState} graph @param {number} path @param {number} name
     * @param {number} out @param {import('../ole32/objects.js').ComObject} self
     */
    const addReader = async(graph, path, name, out, self)=>{
        guest.setPtr(out, 0);
        if (!host.filters || !base)
        {
            return recordFailure(graph, VFW_E_CANNOT_LOAD_SOURCE_FILTER);
        }
        const reader = await host.filters.createInstance(CLSID_ASYNC_READER,
            IID_IFILE_SOURCE_FILTER);
        if (!reader)
        {
            return VFW_E_CANNOT_LOAD_SOURCE_FILTER;
        }
        let filter = 0;
        try
        {
            const loaded = await base.call(reader, 3, [path, 0]);
            if ((loaded | 0) < 0)
            {
                return loaded;
            }
            filter = await base.queryInterface(reader, IID_IBASE_FILTER);
            if (!filter)
            {
                return VFW_E_CANNOT_LOAD_SOURCE_FILTER;
            }
            const joined = await graphBuilder.AddFilter(graph, [filter, name || path], self);
            if ((joined | 0) < 0)
            {
                return joined;
            }
            guest.setPtr(out, filter);
            filter = 0;
            return joined;
        }
        finally
        {
            try
            {
                if (filter)
                {
                    await base.release(filter);
                }
            }
            finally
            {
                await base.release(reader);
            }
        }
    };

    /**
     * AddSourceFilter hands back the filter the caller connects downstream.
     *
     * @param {FilterGraphState} graph @param {number} path @param {number} name
     * @param {number} out @param {import('../ole32/objects.js').ComObject} self
     */
    const addSource = (graph, path, name, out, self)=>{
        const stream = host.stream;
        if (!streaming || !stream)
        {
            return refuse(out, recordFailure(graph, VFW_E_CANNOT_LOAD_SOURCE_FILTER));
        }
        if (out === 0)
        {
            return E_POINTER;
        }
        const sources = streaming;
        if (!path)
        {
            return refuse(out, E_POINTER);
        }
        if (!host.video)
        {
            return addReader(graph, path, name, out, self);
        }
        const file = guest.wstr(path, WHOLE_NAME * 2);
        /** @param {VideoClip | null} clip */
        const took = clip=>{
            if (!clip || !clip.hasVideo)
            {
                clip?.close();
                return addReader(graph, path, name, out, self);
            }
            const label = name === 0 ? file : guest.wstr(name, WHOLE_NAME * 2);
            if (graph.source)
            {
                sources.close(graph.source);
            }
            const source = sources.createSource(clip, file, label, ()=>{
                self.addRef();
                return stream.publish(self, IID_IFILTER_GRAPH2);
            });
            graph.source = source;
            graph.sourceAt = graph.filters.length;
            graph.version++;
            graph.loaded = true;
            graph.video.width = clip.width;
            graph.video.height = clip.height;
            // The caller's reference; the graph keeps the one it was made with.
            source.filter.addRef();
            return answerPointer(out, stream.publish(source.filter, IID_IBASE_FILTER));
        };
        const opened = openMedia(host, file);
        return typeof (/** @type {any} */ (opened))?.then === 'function'
            ? /** @type {Promise<VideoClip | null>} */ (opened).then(took, ()=>took(null))
            : took(/** @type {VideoClip | null} */ (opened));
    };

    /**
     * ConnectDirect leaves negotiation to the output pin. Connect can also
     * use transforms the program has already added to the graph.
     *
     * @param {FilterGraphState} graph @param {number} out @param {number} into
     * @param {number} [type]  ConnectDirect supplies an AM_MEDIA_TYPE or NULL.
     * @param {import('../ole32/objects.js').ComObject} [self]
     */
    const connectPins = async(graph, out, into, type, self)=>{
        const source = graph.source;
        if (streaming && source && host.stream?.objectAt(out) === source.pin)
        {
            return streaming.connect(source, into);
        }
        const stream = host.stream;
        if (!stream || out === 0 || into === 0)
        {
            return out === 0 || into === 0 ? E_POINTER : VFW_E_CANNOT_CONNECT;
        }
        const thread = stream.currentThread();
        if (streaming && self)
        {
            return streaming.connectGraph(thread, graph.filters, out, into,
                mapping ? stream.publish(self, IID_IFILTER_GRAPH2) : 0,
                mapping ? stream.publish(self, IID_IFILTER_MAPPER2) : 0);
        }
        return (await stream.callGuest(guest.method(out, VTABLE.PinConnect),
            [out, into, type ?? 0], thread)) | 0;
    };

    /**
     * @type {Record<string, (graph: FilterGraphState, args: number[],
     *     self: import('../ole32/objects.js').ComObject) => number | Promise<number>>}
     */
    const graphBuilder = {
        /**
         * HRESULT AddFilter(IBaseFilter *pFilter, LPCWSTR pName)
         *
         * The program's own filter joins the graph: it is told which graph
         * with JoinFilterGraph, which is also where it asks for the graph's
         * IMediaEventSink, and the graph keeps a reference to it.
         */
        AddFilter: (graph, [filter, name], self)=>{
            const stream = host.stream;
            if (!streaming || !stream)
            {
                return E_NOTIMPL;
            }
            if (filter === 0)
            {
                return E_POINTER;
            }
            if (graph.source && stream.objectAt(filter) === graph.source.filter)
            {
                return S_OK;
            }
            return streaming.join(graph.filters, graph.source, filter,
                stream.publish(self, IID_IFILTER_GRAPH2), name, graph.syncSource)
                .then(result=>{
                    if ((result | 0) >= 0)
                    {
                        graph.filters.push(filter);
                        graph.version++;
                    }
                    return result;
                });
        },

        /** HRESULT RemoveFilter(IBaseFilter *pFilter) */
        RemoveFilter: (graph, [filter])=>{
            const at = graph.filters.indexOf(filter);
            if (at < 0 || !streaming)
            {
                return VFW_E_NOT_FOUND;
            }
            if (graph.source && at < graph.sourceAt)
            {
                graph.sourceAt--;
            }
            graph.filters.splice(at, 1);
            graph.version++;
            return streaming.remove(filter, graph.syncSource);
        },

        /** HRESULT ConnectDirect(IPin *ppinOut, IPin *ppinIn, const AM_MEDIA_TYPE *pmt) */
        ConnectDirect: (graph, [out, into, type])=>connectPins(graph, out, into, type),

        /** HRESULT EnumFilters(IEnumFilters **ppEnum) */
        EnumFilters: (graph, [out], self)=>{
            if (!out)
            {
                return E_POINTER;
            }
            const stream = host.stream;
            if (!base || !stream)
            {
                return refuse(out, E_NOTIMPL);
            }
            // The most recent filter comes first. The decoded source is driven
            // separately, but retains its place among the graph's filters.
            const list = {
                get version(){ return graph.version; },
                get length(){ return graph.filters.length + Number(!!graph.source); },
                at(/** @type {number} */ index){
                    let pos = this.length - 1 - index;
                    if (graph.source && pos >= graph.sourceAt)
                    {
                        if (pos === graph.sourceAt)
                        {
                            return graph.source.filter;
                        }
                        pos--;
                    }
                    return graph.filters[pos];
                },
            };
            /** @param {number | import('../ole32/objects.js').ComObject} filter */
            const give = async filter=>{
                if (typeof filter === 'number')
                {
                    await base.addRef(filter);
                    return filter;
                }
                await filter.addRef(IID_IBASE_FILTER);
                return stream.publish(filter, IID_IBASE_FILTER);
            };
            return answerPointer(out, base.enumerator(IID_IENUM_FILTERS, ()=>list, give,
                list, 0, self));
        },

        /** HRESULT FindFilterByName(LPCWSTR pName, IBaseFilter **ppFilter) */
        FindFilterByName: (graph, [name, out])=>streaming
            ? streaming.findByName(graph.filters, graph.source, name, out)
            : refuse(out, VFW_E_NOT_FOUND),

        /** HRESULT SetDefaultSyncSource(void) */
        SetDefaultSyncSource: graph=>selectClock(graph, host.stream?.currentThread()),

        /** HRESULT Connect(IPin *ppinOut, IPin *ppinIn) */
        Connect: (graph, [out, into], self)=>connectPins(graph, out, into, undefined, self),

        /**
         * HRESULT Disconnect(IPin *ppin)
         *
         * The pin's own IPin::Disconnect, one end at a time, as the
         * documentation has it: a program disconnects both ends.
         */
        Disconnect: async(graph, [pin])=>{
            const stream = host.stream;
            if (pin === 0)
            {
                return E_POINTER;
            }
            if (!stream)
            {
                return E_NOTIMPL;
            }
            // IPin::Disconnect, the vtable's sixth slot.
            return (await stream.callGuest(guest.method(pin, 5), [pin],
                stream.currentThread())) | 0;
        },

        /** HRESULT Render(IPin *ppinOut) */
        Render: (graph, [out])=>{
            // The source's pin rendered the way RenderFile renders a file: to
            // the graph's own window, which plays the clip the source holds.
            const source = graph.source;
            if (!source || source.peer !== 0 || host.stream?.objectAt(out) !== source.pin)
            {
                return recordFailure(graph, VFW_E_CANNOT_RENDER);
            }
            const clip = source.clip;
            source.clip = null;
            graph.source = null;
            graph.version++;
            streaming?.close(source);
            return present(graph)(clip);
        },

        /** HRESULT RenderFile(LPCWSTR lpcwstrFile, LPCWSTR lpcwstrPlayList) */
        RenderFile: (graph, [path], self)=>render(graph, path, self),

        /** HRESULT AddSourceFilter(LPCWSTR lpcwstrFileName, LPCWSTR lpcwstrFilterName, IBaseFilter **ppFilter) */
        AddSourceFilter: (graph, [path, name, out], self)=>addSource(graph, path, name, out, self),

        /** HRESULT Abort(void) */
        Abort: ()=>S_OK,

        /**
         * HRESULT ShouldOperationContinue(void)
         *
         * S_FALSE means stop. Nothing here has an operation in progress, so
         * there is nothing for a filter asking this to continue with.
         */
        ShouldOperationContinue: ()=>S_FALSE,
    };

    /** @type {Record<string, (graph: FilterGraphState, args: number[],
     *     self?: any) => number | Promise<number>>} */
    const mediaControl = {
        /** HRESULT Run(void) */
        Run: graph=>run(graph),

        /**
         * HRESULT Pause(void)
         *
         * Taken out of the playing set rather than flagged: what stops is the
         * clock, and the frames already decoded stay where they are.
         */
        Pause: graph=>{
            if (streaming && graph.filters.length > 0)
            {
                return moveFilters(graph, VTABLE.FilterPause, STATE_PAUSED);
            }
            graph.state = STATE_PAUSED;
            autoShow(graph);
            playing.delete(graph);
            return S_OK;
        },

        /** HRESULT Stop(void) */
        Stop: graph=>stopGraph(graph),

        /** HRESULT StopWhenReady(void) */
        StopWhenReady: graph=>stopGraph(graph),

        /**
         * HRESULT GetState(LONG msTimeout, OAFilterState *pfs)
         *
         * The program's filters are asked too: one still on its way (a
         * renderer paused with no sample yet) makes the answer
         * VFW_S_STATE_INTERMEDIATE, as the graph's own filters would.
         */
        GetState: (graph, [timeout, out])=>{
            const answer = answerLong(out, graph.state);
            if ((answer | 0) < 0 || !streaming || graph.filters.length === 0)
            {
                return answer;
            }
            return streaming.states(graph.filters, timeout, graph.state);
        },

        /** HRESULT RenderFile(BSTR strFilename) - a BSTR is wide, like the other one. */
        RenderFile: (graph, [path], self)=>render(graph, path, self),

        /** HRESULT AddSourceFilter(BSTR strFilename, IDispatch **ppUnk) */
        AddSourceFilter: (graph, [, out])=>
            refuse(out, recordFailure(graph, VFW_E_CANNOT_LOAD_SOURCE_FILTER)),

        /** HRESULT get_FilterCollection(IDispatch **ppUnk) */
        get_FilterCollection: (graph, [out])=>refuse(out, E_NOTIMPL),

        /** HRESULT get_RegFilterCollection(IDispatch **ppUnk) */
        get_RegFilterCollection: (graph, [out])=>refuse(out, E_NOTIMPL),
    };

    /** @type {Record<string, import('../common/com-interface.js').Method<FilterGraphState>>} */
    const mediaEvent = {
        ...dispatch(host.filters, IID_IMEDIA_EVENT),
        /**
         * HRESULT GetEventHandle(OAEVENT *hEvent)
         *
         * The other way to learn an event is waiting: a manual-reset event the
         * graph owns, signalled while its queue holds an event and lowered by
         * the GetEvent that empties it. The program waits on it and must not
         * close it; the graph closes it when it goes. One handle for the
         * graph's life, made with the first ask.
         */
        GetEventHandle: (graph, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            if (!host.events)
            {
                return refuse(out, E_NOTIMPL);
            }
            if (graph.eventHandle === 0)
            {
                graph.eventHandle = host.events.create();
                if (graph.events.length > 0)
                {
                    host.events.set(graph.eventHandle);
                }
            }
            return answerLongPtr(out, graph.eventHandle);
        },

        /**
         * HRESULT GetEvent(long *lEventCode, LONG_PTR *lParam1, LONG_PTR *lParam2,
         *                  long msTimeout)
         *
         * E_ABORT for an empty queue is what quartz answers once the timeout has
         * expired, and an event pump written against it treats that as "nothing
         * more for now" rather than as an error. Nothing here waits, so the
         * timeout is not consulted: every event this graph produces is already
         * queued by the time the program is told to come and look.
         */
        GetEvent: (graph, [codeOut, firstOut, secondOut])=>{
            if (codeOut === 0 || firstOut === 0 || secondOut === 0)
            {
                return E_POINTER;
            }
            const event = takeEvent(graph);
            if (!event)
            {
                return E_ABORT;
            }
            answerLong(codeOut, event.code);
            answerLongPtr(firstOut, event.param1);
            answerLongPtr(secondOut, event.param2);
            return S_OK;
        },

        /**
         * HRESULT WaitForCompletion(long msTimeout, long *pEvCode)
         *
         * The alternative to a pump: a program blocks here instead of watching
         * its message queue. Nothing waits, so this answers only from what is
         * already queued.
         */
        WaitForCompletion: (graph, [, out])=>{
            if (graph.state !== STATE_RUNNING)
            {
                return VFW_E_WRONG_STATE;
            }
            const event = takeEvent(graph);
            if (!event)
            {
                return E_ABORT;
            }
            return answerLong(out, event.code);
        },

        /** HRESULT FreeEventParams(long lEvCode, LONG_PTR lParam1, LONG_PTR lParam2) */
        FreeEventParams: ()=>S_OK,

        /** HRESULT CancelDefaultHandling(long lEvCode) */
        CancelDefaultHandling: (graph, [code])=>{
            if (code === EC_COMPLETE)
            {
                graph.individual = true;
            }
            return S_OK;
        },

        /** HRESULT RestoreDefaultHandling(long lEvCode) */
        RestoreDefaultHandling: (graph, [code])=>{
            if (code === EC_COMPLETE)
            {
                graph.individual = false;
                graph.completed = 0;
            }
            return S_OK;
        },

        /** HRESULT SetNotifyWindow(OAHWND hwnd, long lMsg, LONG_PTR lInstanceData) */
        SetNotifyWindow: (graph, [hwnd, message, instance])=>{
            graph.notify.hwnd = lowDword(hwnd);
            graph.notify.message = message >>> 0;
            graph.notify.instance = instance;
            return S_OK;
        },

        /** HRESULT SetNotifyFlags(long lNoNotifyFlags) */
        SetNotifyFlags: (graph, [flags])=>{
            if ((flags >>> 0) !== 0 && (flags >>> 0) !== AM_MEDIAEVENT_NONOTIFY)
            {
                return E_INVALIDARG;
            }
            graph.notify.flags = flags >>> 0;
            // Turning notification off drops what is queued, as quartz does:
            // a program that stops reading is not handed stale events later.
            if (graph.notify.flags !== 0)
            {
                graph.events = [];
                if (graph.eventHandle !== 0)
                {
                    host.events?.reset(graph.eventHandle);
                }
            }
            return S_OK;
        },

        /** HRESULT GetNotifyFlags(long *lplNoNotifyFlags) */
        GetNotifyFlags: (graph, [out])=>answerLong(out, graph.notify.flags),
    };

    /** @param {FilterGraphState} graph @param {number[]} outputs */
    const windowPosition = (graph, [left, top, width, height])=>writeEach(answerLong, [
        [left, graph.window.Left], [top, graph.window.Top],
        [width, graph.window.Width], [height, graph.window.Height],
    ]);

    /** @param {FilterGraphState} graph @param {number[]} outputs */
    const videoSize = (graph, [width, height])=>writeEach(answerLong, [
        [width, graph.video.width], [height, graph.video.height],
    ]);

    /** @type {Record<string, (graph: FilterGraphState, args: number[]) => number | Promise<number>>} */
    const videoWindow = {
        ...windowProperties,

        /**
         * HRESULT put_Caption(BSTR strCaption)
         *
         * Accepted and dropped. get_Caption is left unimplemented instead of
         * handing the string back: the caller would own and free whatever it
         * received, and there is no BSTR here to give it.
         */
        put_Caption: ()=>S_OK,

        /** HRESULT SetWindowPosition(long Left, long Top, long Width, long Height) */
        SetWindowPosition: (graph, [left, top, width, height])=>{
            Object.assign(graph.window, {
                Left: left | 0, Top: top | 0, Width: width | 0, Height: height | 0,
            });
            return S_OK;
        },

        /** HRESULT GetWindowPosition(long *pLeft, long *pTop, long *pWidth, long *pHeight) */
        GetWindowPosition: (graph, args)=>windowPosition(graph, args),

        /**
         * HRESULT GetRestorePosition(long *pLeft, long *pTop, long *pWidth, long *pHeight)
         *
         * Where the window would go if it left full screen. Nothing here ever
         * enters full screen, so that is where it already is.
         */
        GetRestorePosition: (graph, args)=>windowPosition(graph, args),

        /** HRESULT GetMinIdealImageSize(long *pWidth, long *pHeight) */
        GetMinIdealImageSize: (graph, args)=>videoSize(graph, args),

        /** HRESULT GetMaxIdealImageSize(long *pWidth, long *pHeight) */
        GetMaxIdealImageSize: (graph, args)=>videoSize(graph, args),

        /** HRESULT SetWindowForeground(long Focus) */
        SetWindowForeground: ()=>S_OK,

        /** HRESULT NotifyOwnerMessage(OAHWND hwnd, long uMsg, LONG_PTR wParam, LONG_PTR lParam) */
        NotifyOwnerMessage: ()=>S_OK,

        /** HRESULT HideCursor(long HideCursor) */
        HideCursor: ()=>S_OK,

        /** HRESULT IsCursorHidden(long *CursorHidden) */
        IsCursorHidden: (graph, [out])=>answerLong(out, 0),
    };

    /**
     * The rectangles IBasicVideo places: the part of the frame shown (the
     * source, which must lie inside the frame) and where in the window it is
     * shown (the destination, which only needs a size). Unset, each is its
     * default - the whole frame, and the window's client area, which a video
     * window keeps at the frame's size.
     *
     * @param {FilterGraphState} graph @param {'source' | 'destination'} which
     * @returns {[number, number, number, number]} left, top, width, height
     */
    const placed = (graph, which)=>graph.placement[which]
        ?? [0, 0, graph.video.width, graph.video.height];

    /**
     * Places a rectangle, as the documentation bounds it.
     *
     * @param {FilterGraphState} graph @param {'source' | 'destination'} which
     * @param {[number, number, number, number]} rect
     */
    const placeRect = (graph, which, [left, top, width, height])=>{
        if (width <= 0 || height <= 0)
        {
            return E_INVALIDARG;
        }
        if (which === 'source' && (left < 0 || top < 0 || left + width > graph.video.width
            || top + height > graph.video.height))
        {
            return E_INVALIDARG;
        }
        graph.placement[which] = [left, top, width, height];
        return S_OK;
    };

    /**
     * get_ and put_ for one side of a rectangle: a put keeps the other three.
     *
     * @param {'source' | 'destination'} which @param {string} prefix @returns {Record<string,
     *     (graph: FilterGraphState, args: number[]) => number>}
     */
    const sides = (which, prefix)=>{
        /** @param {number} index @param {FilterGraphState} graph @param {number} value */
        const put = (index, graph, value)=>{
            const rect = /** @type {[number, number, number, number]} */ (
                [...placed(graph, which)]);
            rect[index] = value | 0;
            return placeRect(graph, which, rect);
        };
        return Object.fromEntries(['Left', 'Top', 'Width', 'Height'].flatMap((side, index)=>[
            [`get_${prefix}${side}`, (/** @type {FilterGraphState} */ graph,
                /** @type {number[]} */ [out])=>answerLong(out, placed(graph, which)[index])],
            [`put_${prefix}${side}`, (/** @type {FilterGraphState} */ graph,
                /** @type {number[]} */ [value])=>put(index, graph, value)],
        ]));
    };

    /**
     * SetSourcePosition and the like: four longs in, or four addresses out.
     *
     * @param {'source' | 'destination'} which
     */
    const position4 = which=>({
        /** @param {FilterGraphState} graph @param {number[]} args */
        set: (graph, args)=>placeRect(graph, which,
            /** @type {[number, number, number, number]} */ (args.map(value=>value | 0))),
        /** @param {FilterGraphState} graph @param {number[]} args */
        get: (graph, args)=>{
            if (args.some(out=>out === 0))
            {
                return E_POINTER;
            }
            const rect = placed(graph, which);
            args.forEach((out, index)=>answerLong(out, rect[index]));
            return S_OK;
        },
    });

    /** @param {FilterGraphState} graph @param {'source' | 'destination'} which */
    const isDefault = (graph, which)=>{
        const rect = placed(graph, which);
        return rect[0] === 0 && rect[1] === 0 && rect[2] === graph.video.width
            && rect[3] === graph.video.height ? S_OK : S_FALSE;
    };

    /** @type {Record<string, import('../common/com-interface.js').Method<FilterGraphState>>} */
    const basicVideo = {
        ...dispatch(host.filters, IID_IBASIC_VIDEO),
        /** HRESULT get_AvgTimePerFrame(REFTIME *pAvgTimePerFrame) */
        get_AvgTimePerFrame: (graph, [out])=>answerDouble(out,
            1 / (graph.source?.clip?.fps || graph.clip?.fps || Infinity)),

        /** HRESULT get_VideoWidth(long *pVideoWidth) */
        get_VideoWidth: (graph, [out])=>answerLong(out, graph.video.width),

        /** HRESULT get_VideoHeight(long *pVideoHeight) */
        get_VideoHeight: (graph, [out])=>answerLong(out, graph.video.height),

        ...sides('source', 'Source'),
        ...sides('destination', 'Destination'),

        SetSourcePosition: position4('source').set,
        GetSourcePosition: position4('source').get,
        SetDefaultSourcePosition: graph=>{
            graph.placement.source = null;
            return S_OK;
        },
        SetDestinationPosition: position4('destination').set,
        GetDestinationPosition: position4('destination').get,
        SetDefaultDestinationPosition: graph=>{
            graph.placement.destination = null;
            return S_OK;
        },

        /** HRESULT GetVideoSize(long *pWidth, long *pHeight) */
        GetVideoSize: (graph, args)=>videoSize(graph, args),

        /** HRESULT IsUsingDefaultSource(void) */
        IsUsingDefaultSource: graph=>isDefault(graph, 'source'),

        /** HRESULT IsUsingDefaultDestination(void) */
        IsUsingDefaultDestination: graph=>isDefault(graph, 'destination'),
    };

    /**
     * The built-in player knows its length. A graph assembled by the program asks its filters.
     * @param {FilterGraphState} graph @param {number} slot @param {number} out
     * @param {boolean} [seconds]
     */
    const seekLimit = (graph, slot, out, seconds = false)=>{
        if (!out)
        {
            return E_POINTER;
        }
        if (streaming && !graph.loaded)
        {
            const thread = host.stream?.currentThread();
            return streaming.seek(thread, graph.filters, slot, [out], seconds);
        }
        const length = duration(graph);
        return seconds ? answerDouble(out, length) : answerTime(out, reference(length));
    };

    /** @param {FilterGraphState} graph @param {any} thread */
    const streamTime = async(graph, thread)=>{
        let time = graph.pausedTime ?? 0n;
        if (graph.state === STATE_RUNNING && graph.syncSource && streaming)
        {
            const start = graph.runStart;
            const now = await streaming.referenceTime(thread, graph.syncSource);
            if (typeof now === 'number')
            {
                return now;
            }
            time = now - start;
        }
        return time < 0n ? 0n : time;
    };

    /**
     * The clock runs through the startup lead and past the last sample.
     * Only the time in between belongs to the stream.
     * @param {FilterGraphState} graph @param {number} out @param {number} stop
     * @param {boolean} seconds
     */
    const streamPosition = async(graph, out, stop, seconds)=>{
        const thread = host.stream?.currentThread();
        if (graph.finished)
        {
            const hr = await seekLimit(graph, VTABLE.SeekingGetStopPosition, out, seconds);
            if (hr === S_OK && stop)
            {
                guest.set64(stop, guest.i64(out));
            }
            if (hr !== E_NOTIMPL || stop)
            {
                return hr;
            }
        }
        const elapsed = await streamTime(graph, thread);
        if (typeof elapsed === 'number')
        {
            return elapsed;
        }
        const time = graph.segment + elapsed - graph.seekTime;
        if (seconds)
        {
            return answerDouble(out, Number(time) / TICKS_PER_SECOND);
        }
        guest.set64(out, time);
        return stop && streaming ? streaming.seek(thread, graph.filters,
            VTABLE.SeekingGetStopPosition, [stop]) : S_OK;
    };

    /** @param {FilterGraphState} graph @param {number[]} args */
    const seekFilters = async(graph, args)=>{
        const [current, flags, stop, stopFlags] = args;
        const mode = flags & AM_SEEKING_POSITIONING_MASK;
        if ((mode && !current) || ((stopFlags & AM_SEEKING_POSITIONING_MASK) && !stop))
        {
            return E_POINTER;
        }
        if (mode > AM_SEEKING_RELATIVE)
        {
            return E_INVALIDARG;
        }
        const stream = host.stream;
        if (!stream || !streaming)
        {
            return E_NOTIMPL;
        }
        // A filter can write both actual times, even for an omitted position.
        const scratch = stream.allocate(16);
        if (!scratch)
        {
            return E_OUTOFMEMORY;
        }
        const thread = stream.currentThread();
        const running = graph.state === STATE_RUNNING;
        /** @type {number} */
        let hr;
        try
        {
            const startAt = current && (flags & AM_SEEKING_RETURN_TIME) ? current : scratch;
            const endAt = stop && (stopFlags & AM_SEEKING_RETURN_TIME) ? stop : scratch + 8;
            if (startAt === scratch)
            {
                guest.set64(startAt, mode ? guest.i64(current) : 0n);
            }
            if (endAt === scratch + 8)
            {
                guest.set64(endAt, stopFlags & AM_SEEKING_POSITIONING_MASK ? guest.i64(stop) : 0n);
            }
            if (running)
            {
                hr = await moveFilters(graph, VTABLE.FilterPause, STATE_PAUSED, thread);
                if ((hr | 0) < 0)
                {
                    return hr;
                }
            }
            hr = await streaming.seek(thread, graph.filters, VTABLE.SeekingSetPositions,
                [startAt, flags, endAt, stopFlags]);
            if (hr === S_OK && mode)
            {
                const elapsed = await streamTime(graph, thread);
                if (typeof elapsed === 'number')
                {
                    return elapsed;
                }
                const relative = mode === AM_SEEKING_RELATIVE && !(flags & AM_SEEKING_RETURN_TIME);
                const origin = relative ? graph.segment + elapsed - graph.seekTime : 0n;
                graph.segment = origin + guest.i64(startAt);
                graph.seekTime = elapsed;
                graph.finished = false;
                graph.completed = 0;
            }
        }
        finally
        {
            stream.free(scratch);
        }
        if (running)
        {
            const resumed = await moveFilters(graph, VTABLE.FilterRun, STATE_RUNNING, thread);
            if (hr === S_OK && (resumed | 0) < 0)
            {
                return resumed;
            }
        }
        return hr;
    };

    /**
     * @param {FilterGraphState} graph @param {number} out @param {number} [stop]
     * @param {boolean} [seconds]
     */
    const currentPosition = (graph, out, stop = 0, seconds = false)=>{
        if (!out)
        {
            return E_POINTER;
        }
        if (streaming && graph.filters.length && !graph.loaded)
        {
            return streamPosition(graph, out, stop, seconds);
        }
        const shown = position(graph);
        if (seconds)
        {
            return answerDouble(out, shown);
        }
        answerTime(out, reference(shown));
        return stop ? seekLimit(graph, VTABLE.SeekingGetStopPosition, stop) : S_OK;
    };

    /** @type {Record<string, (graph: FilterGraphState, args: number[]) => number | Promise<number>>} */
    const mediaPosition = {
        /** HRESULT get_Duration(REFTIME *plength) */
        get_Duration: (graph, [out])=>seekLimit(graph, VTABLE.SeekingGetDuration, out, true),

        /** HRESULT get_CurrentPosition(REFTIME *pllTime) */
        get_CurrentPosition: (graph, [out])=>currentPosition(graph, out, 0, true),

        /** HRESULT get_StopTime(REFTIME *pllTime) */
        get_StopTime: (graph, [out])=>seekLimit(graph, VTABLE.SeekingGetStopPosition, out, true),

        /** HRESULT get_PrerollTime(REFTIME *pllTime) */
        get_PrerollTime: (graph, [out])=>answerDouble(out, 0),

        /**
         * HRESULT put_CurrentPosition(REFTIME llTime)
         *
         * Accepted and not acted on: this decoder reads forward only. Refusing
         * would be worse -- a program seeking to zero before playing is asking
         * for what it is about to get anyway -- but it is not a seek.
         */
        put_CurrentPosition: (graph, [low, high])=>{
            const seeked = seekSource(graph, doubleOf(low, high));
            if (seeked !== null)
            {
                return seeked;
            }
            if (graph.clip)
            {
                host.divergence?.('DirectShow',
                    'IMediaPosition::put_CurrentPosition is accepted and does not seek:'
                    + ' this decoder reads forward only');
            }
            return S_OK;
        },

        /** HRESULT put_StopTime(REFTIME llTime) */
        put_StopTime: ()=>S_OK,

        /** HRESULT put_PrerollTime(REFTIME llTime) */
        put_PrerollTime: ()=>S_OK,

        /** HRESULT put_Rate(double dRate) - accepted; a clip plays at its own rate. */
        put_Rate: graph=>{
            if (graph.clip)
            {
                host.divergence?.('DirectShow',
                    'IMediaPosition::put_Rate is accepted and ignored:'
                    + ' a clip is decoded at the rate it was recorded at');
            }
            return S_OK;
        },

        /** HRESULT get_Rate(double *pdRate) */
        get_Rate: (graph, [out])=>answerDouble(out, 1),

        /** HRESULT CanSeekForward(LONG *pCanSeekForward) - OAFALSE is zero. */
        CanSeekForward: (graph, [out])=>answerLong(out, 0),

        /** HRESULT CanSeekBackward(LONG *pCanSeekBackward) */
        CanSeekBackward: (graph, [out])=>answerLong(out, 0),
    };

    /** The one time format a graph answers in: REFERENCE_TIME, a hundred nanoseconds. */
    const TIME_FORMAT_MEDIA_TIME = '{7B785574-8C82-11CF-BC0C-00AA00AC74F6}';
    /**
     * A time format a program names, GUID_NULL - the format in use - for none.
     *
     * @param {number} address @returns {string}
     */
    const formatAt = address=>{
        if (address === 0 || !host.stream)
        {
            return TIME_FORMAT_MEDIA_TIME;
        }
        const format = guest.guid(address);
        return format === '{00000000-0000-0000-0000-000000000000}'
            ? TIME_FORMAT_MEDIA_TIME : format;
    };
    /** @param {number} out */
    const writeFormat = out=>{
        if (out === 0)
        {
            return E_POINTER;
        }
        guest.setGuid(out, TIME_FORMAT_MEDIA_TIME);
        return S_OK;
    };

    /** @param {FilterGraphState} graph @param {number[]} args */
    const capabilities = (graph, args)=>{
        if (!args[0])
        {
            return E_POINTER;
        }
        return streaming && !graph.loaded ? streaming.seek(host.stream?.currentThread(),
            graph.filters, VTABLE.SeekingGetCapabilities, args) : answerLong(args[0], 0);
    };

    /** @type {Record<string, (graph: FilterGraphState, args: number[]) => number | Promise<number>>} */
    const mediaSeeking = {
        /** HRESULT IsFormatSupported(const GUID *pFormat) */
        IsFormatSupported: (graph, [format])=>(format === 0 ? E_POINTER
            : formatAt(format) === TIME_FORMAT_MEDIA_TIME ? S_OK : S_FALSE),
        /** HRESULT QueryPreferredFormat(GUID *pFormat) */
        QueryPreferredFormat: (graph, [out])=>writeFormat(out),
        /** HRESULT GetTimeFormat(GUID *pFormat) */
        GetTimeFormat: (graph, [out])=>writeFormat(out),
        /** HRESULT IsUsingTimeFormat(const GUID *pFormat) */
        IsUsingTimeFormat: (graph, [format])=>(format === 0 ? E_POINTER
            : formatAt(format) === TIME_FORMAT_MEDIA_TIME ? S_OK : S_FALSE),
        /** HRESULT SetTimeFormat(const GUID *pFormat) */
        SetTimeFormat: (graph, [format])=>(format === 0 ? E_POINTER
            : formatAt(format) === TIME_FORMAT_MEDIA_TIME ? S_OK : E_INVALIDARG),
        /**
         * HRESULT ConvertTimeFormat(LONGLONG *pTarget, const GUID *pTargetFormat,
         *                           LONGLONG Source, const GUID *pSourceFormat)
         *
         * Between the one format and itself, a time is itself.
         */
        ConvertTimeFormat: (graph, [target, targetFormat, low, high, sourceFormat])=>{
            if (target === 0)
            {
                return E_POINTER;
            }
            if (formatAt(targetFormat) !== TIME_FORMAT_MEDIA_TIME
                || formatAt(sourceFormat) !== TIME_FORMAT_MEDIA_TIME)
            {
                return E_INVALIDARG;
            }
            return answerTime(target, (high | 0) * 0x1_0000_0000 + (low >>> 0));
        },
        /** HRESULT GetCapabilities(DWORD *pCapabilities) */
        GetCapabilities: capabilities,

        /** HRESULT CheckCapabilities(DWORD *pCapabilities) */
        CheckCapabilities: async(graph, args)=>{
            const out = args[0];
            if (!out)
            {
                return E_POINTER;
            }
            const asked = guest.u32(out);
            const hr = await capabilities(graph, args);
            return hr === S_OK ? checkCapabilities(guest, out, asked, guest.u32(out)) : hr;
        },

        /** HRESULT GetDuration(LONGLONG *pDuration) */
        GetDuration: (graph, [out])=>seekLimit(graph, VTABLE.SeekingGetDuration, out),

        /** HRESULT GetStopPosition(LONGLONG *pStop) */
        GetStopPosition: (graph, [out])=>seekLimit(graph, VTABLE.SeekingGetStopPosition, out),

        /** HRESULT GetCurrentPosition(LONGLONG *pCurrent) */
        GetCurrentPosition: (graph, [out])=>currentPosition(graph, out),

        /** HRESULT GetPreroll(LONGLONG *pllPreroll) */
        GetPreroll: (graph, [out])=>answerTime(out, 0),

        /** HRESULT GetPositions(LONGLONG *pCurrent, LONGLONG *pStop) */
        GetPositions: (graph, [current, stop])=>{
            if (current)
            {
                return currentPosition(graph, current, stop);
            }
            return stop ? seekLimit(graph, VTABLE.SeekingGetStopPosition, stop) : S_OK;
        },

        /**
         * HRESULT SetPositions(LONGLONG *pCurrent, DWORD dwCurrentFlags,
         *                      LONGLONG *pStop, DWORD dwStopFlags)
         */
        SetPositions: (graph, args)=>{
            if (streaming && !graph.loaded)
            {
                return seekFilters(graph, args);
            }
            const [current, flags] = args;
            const stream = host.stream;
            if ((flags & AM_SEEKING_POSITIONING_MASK) !== AM_SEEKING_ABSOLUTE
                || current === 0 || !stream)
            {
                return S_OK;
            }
            return seekSource(graph, Number(guest.i64(current)) / TICKS_PER_SECOND) ?? S_OK;
        },

        /** HRESULT SetRate(double dRate) */
        SetRate: ()=>S_OK,

        /** HRESULT GetRate(double *pdRate) */
        GetRate: (graph, [out])=>answerDouble(out, 1),
    };

    /**
     * IMediaEventSink, which the program's own filters report through. What a
     * renderer reports that ends playback reaches the program as the graph's
     * own event; the rest -- a repaint, a change of display -- is what a graph
     * handles itself and does not pass on.
     *
     * @type {Record<string, (graph: FilterGraphState, args: number[]) => number>}
     */
    const eventSink = {
        Notify: (graph, [code, result, sender])=>{
            if (code === EC_COMPLETE && graph.individual)
            {
                raise(graph, code, result, sender);
                return S_OK;
            }
            if (code === EC_COMPLETE && graph.filters.length && !graph.loaded)
            {
                if (++graph.completed < graph.renderers)
                {
                    return S_OK;
                }
                graph.completed = 0;
                graph.finished = true;
            }
            if (code === EC_COMPLETE || code === EC_USERABORT || code === EC_ERRORABORT)
            {
                raise(graph, code, S_OK, 0);
            }
            return S_OK;
        },
    };

    /**
     * IFilterMapper2, which is where a filter DLL's DllRegisterServer announces
     * itself. These answers stand only without the device store; with it,
     * `mapper.js`'s mapper replaces them and a registration is kept.
     *
     * @type {Record<string, (state: null, args: number[]) => number>}
     */
    const filterMapper = {
        /** HRESULT CreateCategory(REFCLSID, DWORD dwMerit, LPCWSTR Description) */
        CreateCategory: ()=>S_OK,

        /** HRESULT UnregisterFilter(const CLSID *, const OLECHAR *, REFCLSID) */
        UnregisterFilter: ()=>S_OK,

        /**
         * HRESULT RegisterFilter(REFCLSID, LPCWSTR, IMoniker **ppMoniker,
         *                        const CLSID *, const OLECHAR *, const REGFILTER2 *)
         *
         * The moniker is the one thing that cannot be faked: a caller passing a
         * pointer for it owns and releases whatever comes back. Callers that
         * only want to register pass NULL, which is the case that succeeds.
         */
        RegisterFilter: (state, [, , moniker])=>{
            if (moniker === 0)
            {
                return S_OK;
            }
            return refuse(moniker, E_NOTIMPL);
        },
    };

    /** VFW_E_FRAME_STEP_UNSUPPORTED: no renderer in the graph steps a frame at a time. */
    const VFW_E_FRAME_STEP_UNSUPPORTED = 0x8004028e;

    /**
     * IMediaFilter on the graph: the graph's own state, as IMediaControl
     * drives it, its class as IPersist says, and the reference clock it runs
     * on, a reference held on the clock it is given.
     *
     * @type {Record<string, (graph: FilterGraphState, args: number[], self: any) => any>}
     */
    const mediaFilter = {
        GetClassID: (graph, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            guest.setGuid(out, CLSID_FILTER_GRAPH);
            return S_OK;
        },
        Stop: (graph, args)=>mediaControl.Stop(graph, args),
        Pause: (graph, args)=>mediaControl.Pause(graph, args),
        Run: (graph, [low, high])=>run(graph, BigInt(high | 0) << 32n | BigInt(low >>> 0)),
        GetState: (graph, [timeout, out])=>(out === 0 ? E_POINTER
            : mediaControl.GetState(graph, [timeout, out])),
        SetSyncSource: (graph, [clock])=>selectClock(graph, host.stream?.currentThread(), clock),
        GetSyncSource: async(graph, [out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            answerPointer(out, graph.syncSource);
            if (graph.syncSource && streaming)
            {
                await streaming.call(host.stream?.currentThread(), graph.syncSource, VTABLE.AddRef);
            }
            return graph.syncSource ? S_OK : S_FALSE;
        },
    };

    /** IGraphVersion: how many times a filter has joined or left. */
    const graphVersion = {
        /** @param {FilterGraphState} graph @param {number[]} args */
        QueryVersion: (graph, [out])=>(out === 0 ? E_POINTER
            : answerLong(out, graph.version)),
    };

    /** IObjectWithSite: the site is the program's object, asked through its own QueryInterface. */
    const objectWithSite = {
        /** @param {FilterGraphState} graph @param {number[]} args */
        SetSite: async(graph, [site])=>{
            if (!streaming)
            {
                return site ? E_NOTIMPL : S_OK;
            }
            const thread = host.stream?.currentThread();
            if (site)
            {
                await streaming.call(thread, site, VTABLE.AddRef);
            }
            const before = graph.site;
            graph.site = site;
            if (before)
            {
                await streaming.call(thread, before, VTABLE.Release);
            }
            return S_OK;
        },
        /** @param {FilterGraphState} graph @param {number[]} args */
        GetSite: (graph, [iid, out])=>{
            if (out === 0)
            {
                return E_POINTER;
            }
            if (!graph.site || !streaming)
            {
                return refuse(out, E_NOINTERFACE);
            }
            return streaming.call(host.stream?.currentThread(), graph.site, VTABLE.QueryInterface,
                [iid, out]);
        },
    };

    /** IVideoFrameStep: the graph renders through no filter that steps a frame at a time. */
    const frameStep = {
        Step: ()=>VFW_E_FRAME_STEP_UNSUPPORTED,
        CanStep: ()=>S_FALSE,
        CancelStep: ()=>S_OK,
    };

    /** IBasicVideo2's one addition: the picture's own aspect, its size. */
    const basicVideo2 = {
        ...basicVideo,
        /** @param {FilterGraphState} graph @param {number[]} args */
        GetPreferredAspectRatio: (graph, [x, y])=>{
            if (x === 0 || y === 0)
            {
                return E_POINTER;
            }
            answerLong(x, graph.video.width);
            answerLong(y, graph.video.height);
            return S_OK;
        },
    };

    /** @returns {import('../ole32/objects.js').ComClassDefinition} */
    const filterGraph = ()=>{
        const state = newGraphState();
        return {
            aggregatable: true,
            state,
            // The clock must stop presenting frames when the caller drops
            // the graph without first calling Stop.
            destroy: ()=>{
                playing.delete(state);
                if (state.eventHandle !== 0)
                {
                    host.events?.close(state.eventHandle);
                    state.eventHandle = 0;
                }
                state.clip?.close();
                state.clip = null;
                // Reached without the program's Release -- nothing here is
                // waited for -- so what is still owed goes on the streaming
                // thread, which is the best that can be done from outside.
                if (streaming)
                {
                    if (state.source)
                    {
                        streaming.close(state.source);
                        state.source = null;
                    }
                    if (state.state === STATE_RUNNING)
                    {
                        for (const filter of state.filters)
                        {
                            streaming.later(filter, VTABLE.FilterPause);
                        }
                    }
                    for (const filter of state.filters)
                    {
                        streaming.leave(filter, state.state !== STATE_STOPPED);
                    }
                    state.filters = [];
                    if (state.syncSource)
                    {
                        streaming.later(state.syncSource, VTABLE.Release);
                        state.syncSource = 0;
                    }
                    if (state.site)
                    {
                        streaming.later(state.site, VTABLE.Release);
                        state.site = 0;
                    }
                }
            },
            // The program's own filters are told the graph is gone inside the
            // Release that ends it, as quartz tells them: the program frees them
            // right after, and anything left for later would reach freed memory.
            lastRelease: ()=>{
                if (!streaming || !(state.filters.length || state.source || state.syncSource
                    || state.site))
                {
                    return;
                }
                playing.delete(state);
                const { source, filters, syncSource, site } = state;
                state.site = 0;
                state.syncSource = 0;
                state.source = null;
                state.filters = [];
                return streaming.teardown(source, filters, state.state, syncSource, site);
            },
            interfaces: [
                describe(IID_IFILTER_GRAPH, IFILTER_GRAPH_SLOTS,
                    handlersOf(IFILTER_GRAPH_SLOTS, graphBuilder)),
                describe(IID_IGRAPH_BUILDER, IGRAPH_BUILDER_SLOTS, graphBuilder),
                describe(IID_IMEDIA_CONTROL, IMEDIA_CONTROL_SLOTS, mediaControl),
                { ...describe(IID_IMEDIA_EVENT_EX, IMEDIA_EVENT_EX_SLOTS, mediaEvent),
                    also: [IID_IMEDIA_EVENT] },
                describe(IID_IVIDEO_WINDOW, IVIDEO_WINDOW_SLOTS, videoWindow),
                describe(IID_IBASIC_VIDEO, IBASIC_VIDEO_SLOTS, basicVideo),
                basicAudio(guest, (/** @type {FilterGraphState} */ graph)=>graph.audio,
                    host.filters),
                describe(IID_IMEDIA_POSITION, IMEDIA_POSITION_SLOTS, mediaPosition),
                describe(IID_IMEDIA_SEEKING, IMEDIA_SEEKING_SLOTS, mediaSeeking),
                describe(IID_IMEDIA_EVENT_SINK, IMEDIA_EVENT_SINK_SLOTS, eventSink),
                // The graph is also the system's filter mapper, as quartz's is,
                // and answers for the faces Windows' graph has.
                describe(IID_IFILTER_GRAPH2, IFILTER_GRAPH2_SLOTS, graphBuilder),
                describe(IID_IBASIC_VIDEO2, IBASIC_VIDEO2_SLOTS, basicVideo2),
                describe(IID_IFILTER_MAPPER, IFILTER_MAPPER_SLOTS, firstMapper),
                describe(IID_IFILTER_MAPPER2, IFILTER_MAPPER2_SLOTS,
                    handlersOf(IFILTER_MAPPER2_SLOTS, filterMapper)),
                describe(IID_IFILTER_MAPPER3, IFILTER_MAPPER3_SLOTS, filterMapper),
                describe(IID_IGRAPH_CONFIG, IGRAPH_CONFIG_SLOTS, {}),
                describe(IID_IGRAPH_VERSION, IGRAPH_VERSION_SLOTS, graphVersion),
                describe(IID_IMEDIA_FILTER, IMEDIA_FILTER_SLOTS, mediaFilter),
                describe(IID_IOBJECT_WITH_SITE, IOBJECT_WITH_SITE_SLOTS, objectWithSite),
                describe(IID_IVIDEO_FRAME_STEP, IVIDEO_FRAME_STEP_SLOTS, frameStep),
            ],
        };
    };

    /**
     * The filter mapper's class: both mappers, the third's device enumerator,
     * and IAMFilterData, as quartz's mapper answers for them.
     *
     * @returns {import('../ole32/objects.js').ComClassDefinition}
     */
    const filterMapper2 = ()=>({
        state: null,
        aggregatable: true,
        interfaces: [
            describe(IID_IFILTER_MAPPER2, IFILTER_MAPPER2_SLOTS,
                handlersOf(IFILTER_MAPPER2_SLOTS, filterMapper)),
            describe(IID_IFILTER_MAPPER3, IFILTER_MAPPER3_SLOTS, filterMapper),
            describe(IID_IFILTER_MAPPER, IFILTER_MAPPER_SLOTS, firstMapper),
            describe(IID_IAM_FILTER_DATA, IAM_FILTER_DATA_SLOTS, mapping?.filterData ?? {}),
        ],
    });

    /**
     * IFilterMapper, the first one: what a filter DLL built on the SDK's base
     * classes registers through when IFilterMapper2 is not there. As the
     * second, a registration is accepted and forgotten; an instance asked for
     * is given an id of its own, a new GUID, as quartz makes one.
     *
     * @type {Record<string, (state: null, args: number[]) => number>}
     */
    const firstMapper = {
        RegisterFilter: ()=>S_OK,
        /** HRESULT RegisterFilterInstance(CLSID clsid, LPCWSTR Name, CLSID *MRId) */
        RegisterFilterInstance: (state, args)=>{
            const out = args[5];
            if (out === 0)
            {
                return E_POINTER;
            }
            const id = globalThis.crypto.getRandomValues(new Uint8Array(16));
            // Version 4 in Data3's high nibble (its second byte, little-endian),
            // the RFC 4122 variant in Data4's first.
            id[7] = (id[7] & 0x0f) | 0x40;
            id[8] = (id[8] & 0x3f) | 0x80;
            guest.setBytes(out, id);
            return S_OK;
        },
        RegisterPin: ()=>S_OK,
        RegisterPinType: ()=>S_OK,
        UnregisterFilter: ()=>S_OK,
        UnregisterFilterInstance: ()=>S_OK,
        UnregisterPin: ()=>S_OK,
    };
    if (mapping)
    {
        Object.assign(filterMapper, mapping.mapper2);
        Object.assign(firstMapper, mapping.mapper1);
    }

    /** @returns {import('../ole32/objects.js').ComClassDefinition} */
    const filterMapper1 = ()=>({
        state: null,
        aggregatable: true,
        interfaces: [describe(IID_IFILTER_MAPPER, IFILTER_MAPPER_SLOTS, firstMapper)],
    });

    /**
     * A film without COM (`Film`), or null in a build with no decoder, where
     * a device that plays one has nothing to play it with.
     *
     * @returns {Film | null}
     */
    const film = ()=>{
        if (!host.video)
        {
            return null;
        }
        const graph = newGraphState();
        const video = host.video;
        return {
            open: async name=>{
                const took = present(graph);
                const clip = await Promise.resolve(video.open(name)).catch(()=>null);
                took(clip);
                return clip !== null;
            },
            size: ()=>({ ...graph.video }),
            place: place=>{
                const window = graph.window;
                window.Owner = place.owner ?? window.Owner;
                window.Left = place.left ?? window.Left;
                window.Top = place.top ?? window.Top;
                window.Width = place.width ?? window.Width;
                window.Height = place.height ?? window.Height;
                if (place.visible !== undefined)
                {
                    window.Visible = place.visible ? OATRUE : OAFALSE;
                    window.WindowState = place.visible ? SW_SHOWNORMAL : SW_HIDE;
                }
                if (place.fullScreen !== undefined)
                {
                    window.FullScreenMode = place.fullScreen ? OATRUE : OAFALSE;
                }
            },
            placement: ()=>({
                owner: graph.window.Owner >>> 0,
                left: graph.window.Left | 0,
                top: graph.window.Top | 0,
                width: graph.window.Width | 0,
                height: graph.window.Height | 0,
                visible: graph.window.Visible !== OAFALSE,
            }),
            // A film already at its end has nothing to play, and says so at
            // once: its end was told the first time, and a wait for it would
            // otherwise never return.
            play: ()=>{
                if (graph.finished)
                {
                    graph.ended?.();
                    return;
                }
                run(graph);
            },
            // Stopping or closing it ends a wait for it too, as stopping a film
            // from another thread ends MCI's wait for it.
            stop: ()=>{
                stopGraph(graph);
                graph.ended?.();
            },
            close: ()=>{
                const ended = graph.ended;
                stopGraph(graph);
                graph.clip?.close();
                graph.clip = null;
                graph.ended = null;
                graph.stopWhen = null;
                ended?.();
            },
            mode: ()=>(playing.has(graph) ? 'playing' : 'stopped'),
            position: ()=>({ frames: graph.clip?.frameCount ?? 0, shown: graph.shown }),
            whenEnded: listener=>{
                graph.ended = listener;
            },
            stopWhen: check=>{
                graph.stopWhen = check;
            },
        };
    };

    return { filterGraph, filterMapper1, filterMapper2, systemDeviceEnum: devices?.systemDeviceEnum,
        deviceMoniker: devices?.deviceMoniker,
        tick, film };
}

/**
 * Puts quartz's classes where CoCreateInstance will find them.
 *
 * CLSID_FilterGraphNoThread is the same object built without quartz's own
 * worker thread. There is no thread either way here, so it answers with the
 * same class rather than being a CLSID a program is told does not exist.
 *
 * `tick` comes back because a filter graph has no thread of its own here and
 * nothing inside win32 may reach the layer that would show a frame. Whoever
 * assembles the process drives it and decides where the picture goes. `film`
 * is the same playing without COM, for winmm's MCI video devices: one clock,
 * one window placement and one presenter for both ways a program plays a film.
 *
 * @param {import('../ole32/objects.js').ComRegistry} registry
 * @param {QuartzHost} host
 * @returns {{ tick: ReturnType<typeof createQuartz>['tick'],
 *             film: () => Film | null }}
 */
export function registerQuartzClasses(registry, host){
    const base = host.filters ? createFilterBase(host.filters) : null;
    const quartz = createQuartz(host, base);
    registry.registerClass(CLSID_FILTER_GRAPH, quartz.filterGraph);
    registry.registerClass(CLSID_FILTER_GRAPH_NO_THREAD, quartz.filterGraph);
    registry.registerClass(CLSID_FILTER_MAPPER2, quartz.filterMapper2);
    registry.registerClass(CLSID_FILTER_MAPPER, quartz.filterMapper1);
    if (host.clock)
    {
        registry.registerClass(CLSID_SYSTEM_CLOCK, createSystemClock(host.clock));
    }
    if (quartz.systemDeviceEnum)
    {
        registry.registerClass(CLSID_SYSTEM_DEVICE_ENUM, quartz.systemDeviceEnum);
    }
    if (quartz.deviceMoniker)
    {
        registry.registerClass(CLSID_DEVICE_MONIKER, quartz.deviceMoniker);
    }
    if (host.stream)
    {
        registry.registerClass(CLSID_MEMORY_ALLOCATOR, createMemoryAllocator(host.stream));
    }
    if (host.filters && base)
    {
        const passThru = createPassThru(base, host.filters);
        registry.registerClass(CLSID_ASYNC_READER, createFileSource(base, host.filters,
            host.filters.files));
        registry.registerClass(CLSID_SEEKING_PASS_THRU, passThru.seekingPassThru);
        for (const [clsid, define] of [...createRenderers(base, host.filters, passThru),
            ...createParsers(base, host.filters),
            ...createColorSpaceConverter(base, host.filters, passThru, host.stream?.objectAt),
            ...host.filters.acm
                ? createAcmWrapper(base, host.filters, host.filters.acm, passThru) : [],
            ...host.filters.icm
                ? createTransforms(base, host.filters, host.filters.icm, passThru) : []])
        {
            registry.registerClass(clsid, define);
        }
    }
    // Registered as DllRegisterServer registers them, for intelligent connect
    // and a program walking a category to find; only what is made here.
    if (host.devices)
    {
        registerWindowsFilters(host.devices.store, clsid=>registry.isRegistered(clsid), [
            ...WINDOWS_REGISTRATIONS,
            ...deviceRegistrations(SYSTEM_CODECS),
        ]);
    }
    return { tick: quartz.tick, film: quartz.film };
}
