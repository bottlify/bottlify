/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createMp3AcmCodec } from './asi/mp3acm.js';
import { createDirectSound } from './dsound/seam.js';
import { registerStandardEffects } from './dsound/effects.js';
import { registerDirectMusic } from './dmusic/classes.js';
import { createGuest } from '../win32/common/guest.js';
import { DSBSTATUS_LOOPING, DSBSTATUS_PLAYING } from './dsound/buffers.js';
import { createMixer, outputFormat, outputMemory } from './output/mixer.js';
import { createMp3Provider } from './asi/provider.js';
import { createLayer3 } from './asi/layer3.js';
import { createLooks } from './dsound/looks.js';

/** The level at which the program writes the primary buffer itself. */
const DSSCL_WRITEPRIMARY = 4;

/**
 * audio - the sound APIs a program was written against.
 *
 * Everything this layer needs from outside itself is injected rather than
 * reached for, and each of the four has a reason:
 *
 * - **Guest memory to put samples in.** A program locks a buffer and is handed
 *   a pointer it writes through, so the bytes have to be somewhere it can
 *   address: the process's heap (`win32.heap()`), the program's own.
 * - **The guest's clock.** Cursors advance against time, and the wave-out path
 *   already advances against `kernel.clock`. Two clocks would disagree the
 *   moment a program used both APIs, which is the ordinary case: a game plays
 *   its music through one and its effects through the other.
 * - **A way to signal an event.** IDirectSoundNotify names event handles, and
 *   setting one is the kernel's business.
 * - **The bridge's vtable publisher.** Without it the tables refuse rather than
 *   publishing into nowhere, which is what a build with no bridge behind it --
 *   a test, an inspection of the configuration -- should get.
 *
 * The output's memory - the table the mixer writes and the device reads, and
 * the arena its voices' mirrors are spans of - is placed in the run's memory
 * (`config.run`, this thread's hold of it) for as long as the output stands
 * (`outputMemory`). It is made at
 * the program's first sound device (`openOutput`: DirectSoundCreate, waveOutOpen,
 * an IAudioClient, a film's sound), not with the machine, so a program that plays
 * nothing holds none; with no room for it that call is answered that there is no
 * sound device, as Windows answers without one. An output a machine inherits
 * (`memory`) is held already, and stands from the start.
 *
 * The mixer is where sound leaves. It is host-independent on purpose: it adds
 * every open source together, converts to one format, and writes ahead into a
 * ring in shared memory. What turns that into something audible is a WebAudio
 * worklet reading the other end of the ring, and that lives with whoever
 * assembled the process -- the same division as the GPU device the graphics
 * layer is handed rather than opens.
 *
 * A build with nothing draining the ring is not a broken build. The ring fills,
 * writes are refused, and a program's cursor stops advancing -- which is what a
 * device that is not consuming looks like from inside a program, and is
 * therefore the honest thing for it to look like from inside this one.
 */

/** The audio layer's module for one graph; see `bringLayers`. */
export function createAudioModule(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * @type {any}
     */
    let current = null;
    /** Closes what this process opened on the output, where it stood beside another. */
    let closeOnDispose = ()=>{};
    /** Gives back what an MP3's decoder placed in the run. */
    let letGoOfDecoder = ()=>{};

    return {
        name: 'audio',
        version: '0.1.0',
        requires: /** @type {readonly string[]} */ (['win32', 'bridge', 'memory']),

        /**
         * @param {any} config
         * @param {import('../../system/contract.js').ScopedModuleHost} host
         * @returns {Promise<any>}
         */
        async create(config, host){
            const memory = host.requireApi('memory');
            /** The guest's memory at the process's pointer width (`system/port.js`). */
            const guest = memory.port(config?.pointerSize === 8 ? 8 : 4);
            // The route into guest code. A sound library of this era hands the
            // system a callback and expects it run before the call returns -- an
            // enumeration that never calls back is read as "there is no device
            // here" -- so a table that cannot call the guest cannot answer those
            // calls truthfully.
            const bridge = host.requireApi('bridge');

            // DirectMusic's classes, which a program asks for by CLSID rather
            // than through an export. Held until the mixer and the decoder
            // exist, because what plays a segment's waves is the one and what
            // decodes them is the other.
            const win32 = host.requireApi('win32');
            // The class registry DirectMusic's classes and the standard effects go in.
            const com = win32.com();
            /** @type {any} */
            let dmusic = null;

            // Whether the other end of the ring is being read. Told from outside,
            // because only the assembling caller knows whether it opened a device.
            const drained = config?.drained ?? false;
            const signal = config?.signal ?? null;
            let notified = 0;
            // The whole path a sound takes, counted at each stage. Without these a
            // silent run and a working one produce the same report, and the first
            // question -- did anything come out of a buffer at all -- has no answer.
            let fills = 0;
            let refusedFills = 0;
            /** Sound buffers handed to the sound device, over the run. */
            let voices = 0;
            let fedBytes = 0;
            let fedRanges = 0;
            let openTracks = 0;

            // Guest memory a sound buffer or a codec's state lives in: the process's
            // heap, win32's, where the program's own allocations are.
            /**
             * @param {number} bytes
             * @param {number} [alignment]  a codec's region is aligned to its size, so it lies
             *     in one frame and what is written through its window stays
             */
            const allocate = (bytes, alignment)=>win32.heap().allocate(bytes,
                alignment === undefined ? undefined : { alignment });
            /** @param {number} address */
            const free = address=>win32.heap().free(address);
            /** @param {string} api */
            const loss = api=>(/** @type {string} */ text)=>config?.divergence?.(api, text, 'loss');

            // One decoder for whatever plays an MP3: the codec, the provider and DirectMusic.
            const layer3 = createLayer3(()=>config?.run);
            letGoOfDecoder = layer3.release;

            // The codec manager Windows keeps the MPEG Layer-3 codec in, for an
            // engine that decodes its MP3 WAVs there.
            win32.installAcmCodec(createMp3AcmCodec({
                window: (address, length)=>memory.window(address, length),
                writeBytes: (address, bytes)=>memory.writeBytes(address, bytes),
                allocate, free, decode: layer3.decode, lose: loss('msacm32 MPEG Layer-3'),
            }));

            /**
             * The mixer, once the output stands. It asks for sound before every
             * mix (`fill`), and that is where the DirectSound buffers are read out.
             *
             * @type {any}
             */
            let mixer = null;
            /** What the pump need not look at (`looks.js`), where the run has room for it.
             * @type {ReturnType<typeof createLooks> | null} */
            let looks = null;
            /** The clock the guest carries a cursor on by, in ms, read where it makes no object. */
            const stamp = new Float64Array(1);
            const readStamp = config?.readTimeStamp
                ?? ((/** @type {Float64Array} */ into)=>{
                    into[0] = (config?.now ?? Date.now)();
                });
            const deviceClock = ()=>{
                readStamp(stamp, 0);
                return stamp[0];
            };
            /** @param {import('./output/mixer.js').SoundMemory | undefined} made */
            const standOutput = made=>{
                mixer = createMixer({
                    sampleRate: config?.sampleRate,
                    fill: ()=>feedBuffers(),
                    // The output a machine that replaced this program's predecessor
                    // already handed whoever reads its far end.
                    memory: config?.memory,
                    made,
                    run: config?.run,
                    // A process beside another on the same output, not in its place.
                    beside: config?.beside === true,
                    now: config?.now,
                    deviceNow: config?.deviceNow,
                    divergence: (detail, severity)=>
                        config?.divergence?.('audio', detail, severity),
                });
                // What this process held on an output another stands on too goes
                // with it; one replaced leaves its slots to its successor's sweep,
                // and gives back its voices' mirrors.
                looks = createLooks(config?.run, mixer.table,
                    (config?.timeStampMhz ?? 0) * 1000);
                closeOnDispose = ()=>{
                    config?.beside ? mixer.close() : mixer.letGo();
                    looks?.release();
                    looks = null;
                };
            };
            // An inherited output is held already: it stands at once, so the tracks
            // a predecessor left open on it close now (`createMixer`).
            if (config?.memory?.table)
            {
                standOutput(undefined);
            }
            let roomless = false;
            /**
             * The output, made in the run's memory at the program's first sound
             * device; null where the run has no room for it, said once, and
             * asked again at the next.
             */
            const openOutput = ()=>{
                if (mixer)
                {
                    return mixer;
                }
                const made = outputMemory(config?.run);
                if (made === null)
                {
                    if (!roomless)
                    {
                        roomless = true;
                        config?.divergence?.('audio', 'no room in the run\'s memory for the sound'
                            + ' output: the program is answered that there is no sound device');
                    }
                    return null;
                }
                standOutput(made);
                if (config?.opened)
                {
                    config.opened(mixer.memory);
                }
                else if (drained)
                {
                    config?.divergence?.('audio', 'the sound output made here is told to no'
                        + ' reader: what the program plays is not heard');
                }
                return mixer;
            };

            const dsound = createDirectSound({
                run: config?.run,
                guest,
                allocate,
                free,
                // The counter the guest carries a cursor on by, where it answers for itself.
                ...config?.readTimeStamp ? { readClock: config.readTimeStamp } : {},
                now: config?.now ?? (()=>Date.now()),
                publishInterface: config?.publishInterface ?? (()=>0),
                signal: config?.signal,
                divergence: config?.divergence,
                mtaUsage: com.mtaUsage,
                pointerSize: config?.pointerSize === 8 ? 8 : 4,
                /**
                 * Runs a guest routine and answers with what it returned. The
                 * bridge parks the caller while it does, which is what makes a
                 * callback delivered from inside a host call legal here.
                 *
                 * @param {number} entry @param {number[]} args @param {any} [thread]
                 * @returns {Promise<number>}
                 */
                callGuest: config?.callGuest
                    ?? ((/** @type {number} */ entry, /** @type {number[]} */ args,
                        /** @type {any} */ thread)=>bridge.callGuest({ entry, args, thread })),
                callerThread: config?.callerThread ?? (()=>bridge.callerThread()),
                // A buffer's effects are made through COM, as a program would
                // make them, so its own registered effect is found too.
                createInstance: config?.createInstance ?? win32.createInstance,
                played: (/** @type {any} */ buffer)=>attachVoice(buffer),
                called: buffer=>looks?.drop(buffer),
                clockRow: config?.soundRows === false ? {} : {
                    ticksPerMs: (config?.timeStampMhz ?? 0) * 1000,
                    allocateCode: bytes=>win32.heap().allocateCode?.(bytes) ?? 0,
                    window: memory.window, windowStands: memory.windowStands,
                    currentThread: config?.currentThread,
                },
                soundDevice: ()=>openOutput() !== null,
            });
            // The standard effects SetFX names, for COM to find.
            registerStandardEffects(com, { guest, divergence: config?.divergence });

            dmusic = registerDirectMusic({
                registry: com,
                divergence: config?.divergence ?? (()=>{}),
                guest: createGuest(/** @type {import('../win32/common/guest.js').GuestMemory} */ (
                    /** @type {unknown} */ (memory)), config?.pointerSize === 8 ? 8 : 4),
                publishInterface: config?.publishInterface ?? (()=>0),
                // The bridge owns the map from a published pointer back to
                // its object; a segment a program made by class id is
                // published there and not by this module, so a
                // performance asked to play it has to look there.
                objectAt: (/** @type {number} */ pointer)=>
                    bridge.interfaceObject(pointer),
                allocate,
                free,
                // DirectMusic's notification message is the event the
                // performance sets when a segment reaches a point a
                // program asked about; it is signalled from the audio
                // tick, the same place the sound notifier's is.
                signal: config?.signal,
                // A segment's bytes may arrive through an IStream, which is
                // guest code: reading it is a callback the bridge makes on
                // the thread whose call is running.
                callGuest: (/** @type {number} */ entry, /** @type {number[]} */ args,
                    /** @type {any} */ thread)=>bridge.callGuest({ entry, args, thread }),
                callerThread: ()=>bridge.callerThread(),
                output: ()=>mixer,
                device: ()=>openOutput() !== null,
                now: config?.now ?? (()=>Date.now()),
                withFile: (/** @type {string} */ path,
                    /** @type {(bytes: Uint8Array) => any} */ use)=>win32.withFile(path, use),
                run: config?.run,
                decode: layer3.decode,
            });

            // The MPEG decoder a sound library of this era loads beside a program
            // as a provider of its own. Hosted, because decoding it in the guest
            // costs a fifth of the machine; reached through the same library
            // table as everything else, because to the program it is a file it
            // ships that LoadLibrary found.
            const mp3 = createMp3Provider({
                /** @param {number} address @param {number} length */
                window: (address, length)=>memory.window(address, length),
                /** @param {number} address @param {Uint8Array} bytes */
                writeMemory: (address, bytes)=>memory.writeBytes(address, bytes),
                windowStands: memory.windowStands,
                copyMemory: guest.copy,
                allocate,
                free,
                callGuest: config?.callGuest
                    ?? ((/** @type {number} */ entry, /** @type {number[]} */ args,
                        /** @type {any} */ thread)=>bridge.callGuest({ entry, args, thread })),
                currentThread: config?.currentThread ?? (()=>undefined),
                resolveImport: config?.resolveImport ?? (()=>null),
                decode: layer3.decode,
                /** @param {string} text */
                warn: text=>config?.divergence?.('Mp3dec.asi', text),
                lose: loss('Mp3dec.asi'),
            });

            /**
             * One mixer track per sound buffer, made when it first plays.
             *
             * Per buffer rather than per format, because each carries its own
             * volume and a track is where a gain lives. Weak, so a buffer the
             * program has finished with takes its track's name with it.
             *
             * @type {WeakMap<any, any>}
             */
            const tracks = new WeakMap();
            /**
             * The volume and pan each voice was last given, so that it is
             * given them again only when the program changes them: a voice's
             * gain and balance are three stores into the shared table, and
             * the pump looks at every playing buffer every turn.
             *
             * @type {WeakMap<any, { volume: number, pan: number }>}
             */
            const mixed = new WeakMap();

            /**
             * Times a track's backlog was thrown away for being past its moment.
             *
             * A count above zero is a machine that fell behind its own sound, which
             * a person hears as a break. It belongs in a report rather than in
             * nothing.
             */
            let behind = 0;

            /** @param {any} buffer @param {any} voice */
            const attachDevice = (buffer, voice)=>{
                /** @param {number} from @param {number} count */
                const copy = (from, count)=>voice.writeMade(from, count, guest.snapshot,
                    buffer.playbackAddress + from);
                buffer.attachDevice(voice, copy, looks?.cursorOf(voice.slot));
                voices++;
            };

            /**
             * A voice starts at Play, or on the first pump after its device
             * opens. Only a new voice needs the callback that mirrors writes.
             * @param {any} buffer
             */
            const attachVoice = buffer=>{
                if (buffer.device || !drained || !mixer?.openVoice || buffer.references <= 0
                    || (buffer.primary && dsound.cooperativeLevel() !== DSSCL_WRITEPRIMARY))
                {
                    return;
                }
                const voice = mixer.openVoice({
                    sampleRate: buffer.frequency,
                    channels: buffer.format.channels,
                    bitsPerSample: buffer.format.bitsPerSample,
                    float: buffer.format.float,
                    bytes: buffer.bytes,
                });
                if (voice)
                {
                    attachDevice(buffer, voice);
                }
            };

            /**
             * @param {any} buffer @param {number} from @param {number} first @param {number} wrap
             */
            const mix = (buffer, from, first, wrap)=>{
                let track = tracks.get(buffer);
                if (!track)
                {
                    track = mixer.open({
                        // The rate playback actually runs at, which a program
                        // may have retuned away from the format's own.
                        sampleRate: buffer.frequency,
                        channels: buffer.format.channels,
                        bitsPerSample: buffer.format.bitsPerSample,
                        float: buffer.format.float,
                    });
                    tracks.set(buffer, track);
                    openTracks++;
                }
                // The cursor advances at the new rate as soon as the program retunes it.
                if (track.format.sampleRate !== buffer.frequency)
                {
                    track.retune(buffer.frequency);
                }
                // Drop an old backlog so a late turn cannot leave playback a turn behind.
                if (track.pending() > track.capacityFrames)
                {
                    track.reset();
                    behind++;
                }
                track.gain = buffer.gain;
                track.balance = buffer.balance;
                fedBytes += first + wrap;
                fedRanges += wrap ? 2 : 1;
                track.writeMade(first, guest.snapshot, buffer.playbackAddress + from);
                if (wrap)
                {
                    track.writeMade(wrap, guest.snapshot, buffer.playbackAddress);
                }
            };

            /** @param {any} buffer */
            const notifyBuffer = buffer=>{
                if (buffer.idle())
                {
                    if (buffer.references > 0)
                    {
                        dsound.rest(buffer);
                    }
                    return;
                }
                const events = buffer.drainNotifications();
                for (let at = 0; at < events.length; at++)
                {
                    notified++;
                    signal?.(events[at]);
                }
            };

            /** @param {any} buffer */
            const feedBuffer = buffer=>{
                // Only a primary buffer the program mixes into has samples of its own.
                if (buffer.primary && dsound.cooperativeLevel() !== DSSCL_WRITEPRIMARY)
                {
                    return;
                }
                // A released track still owns its slot until we close it.
                if (buffer.references <= 0)
                {
                    tracks.get(buffer)?.close();
                    tracks.delete(buffer);
                    buffer.device?.close();
                    return;
                }
                if (buffer.idle())
                {
                    return;
                }
                const sounding = (buffer.status() & DSBSTATUS_PLAYING) !== 0;
                if (buffer.device && !sounding)
                {
                    buffer.detachDevice()?.close();
                }
                // A device that stands still plays no voice: the program's clock does.
                const still = mixer && ((buffer.status() & DSBSTATUS_LOOPING) !== 0
                    ? mixer.holdsStreams() : mixer.standing());
                if (buffer.device && still)
                {
                    buffer.detachDevice()?.close();
                }
                if (sounding && !buffer.device && !still)
                {
                    attachVoice(buffer);
                }
                const voice = buffer.device;
                if (voice)
                {
                    const given = mixed.get(voice);
                    if (given?.volume !== buffer.volume || given?.pan !== buffer.pan)
                    {
                        voice.gain = buffer.gain;
                        voice.balance = buffer.balance;
                        mixed.set(voice, { volume: buffer.volume, pan: buffer.pan });
                    }
                }
                buffer.drainPlayed(mix);
            };

            /** Whether a pump looks at every buffer: no device takes its sound, and the clock does. */
            let allLooked = true;
            /** Wakes the buffers watched that have something to do. @param {import('./dsound/walk.js').Walk} awake */
            const wakeWatched = awake=>{
                if (!looks)
                {
                    return;
                }
                allLooked = mixer.holdsStreams() || config?.looks === false;
                if (allLooked || dsound.rows.moved())
                {
                    looks.wakeAll(awake);
                }
                else
                {
                    looks.wakeDue(awake, deviceClock());
                }
            };
            /** @param {any} buffer */
            const beginLook = buffer=>looks?.begin(buffer);
            /** A buffer that plays by its voice is watched till it has something to do again.
             * @param {any} buffer */
            const watchBuffer = buffer=>{
                if (buffer.device && !buffer.notifies
                    && (buffer.status() & DSBSTATUS_PLAYING) !== 0)
                {
                    /** @type {NonNullable<typeof looks>} */ (looks).watch(buffer,
                        dsound.rows.wordOf(buffer), dsound.rows.follows(buffer), deviceClock());
                    dsound.rest(buffer);
                }
            };

            const feedBuffers = ()=>{
                fills++;
                // Waves due on this turn must reach the mixer before the mix starts.
                dmusic?.tick?.();
                // A program may wait on a notification even with no sound output.
                const awake = dsound.awakeBuffers();
                wakeWatched(awake);
                awake.forEach(beginLook);
                awake.forEach(notifyBuffer);
                if (drained)
                {
                    awake.forEach(feedBuffer);
                    awake.forEach(dsound.pumped);
                }
                else
                {
                    refusedFills++;
                }
                dsound.pruneReleased();
                if (looks && !allLooked)
                {
                    awake.forEach(watchBuffer);
                }
                awake.close();
            };

            current = {
                /**
                 * The libraries, keyed as an import descriptor names them. The
                 * assembling caller merges these with win32's and hands the lot to
                 * the loader; nothing here needs a special case.
                 */
                libraries: ()=>(config?.mp3 === false
                    ? { ...dsound.libraries }
                    : { ...dsound.libraries, ...mp3.libraries }),

                /**
                 * Which ordinal is which export, for the libraries a program
                 * imports by number, keyed like `libraries`. The assembling caller
                 * synthesises each library with these, as it does win32's.
                 */
                ordinals: ()=>({ ...dsound.ordinals }),

                /**
                 * Which of those are redistributable runtimes this engine answers
                 * for whoever's copy the program brought:
                 * the MPEG provider a sound library loads out of its own directory
                 * is one, where DirectSound is a system library like any other.
                 */
                runtimes: ()=>(config?.mp3 === false ? [] : Object.keys(mp3.libraries)),

                /** The MPEG provider, for whoever is measuring. */
                mp3: ()=>mp3,

                /**
                 * Where a sound API sends its samples: the mixer, or null before
                 * the program opened a sound device.
                 *
                 * Handed out rather than reached for: win32's wave-out surface
                 * sits below this layer and cannot import it, so the assembling
                 * caller passes this down as a thunk the same way it passes down
                 * the thread's last error.
                 */
                output: ()=>mixer,

                /** The output made where it does not stand yet: null where there is no room. */
                openOutput,

                /** The output's rate and channels, the same before it stands. */
                format: ()=>outputFormat(config?.sampleRate),

                /**
                 * What came out of the program's own sound buffers.
                 *
                 * `sink` is the one that decides everything else: with nothing
                 * draining the other end this layer reads no samples at all, on
                 * purpose, and every other number here is legitimately zero. A run
                 * with no sound and no sink is not a defect in the sound path.
                 */
                feeding: ()=>({
                    sink: drained,
                    fills,
                    voices,
                    refusedFills,
                    notified,
                    fedRanges,
                    fedBytes,
                    tracksOpen: openTracks,
                    awake: dsound.awakeBuffers().size,
                    // Those whose voice plays, looked after in Rust (`looks.js`).
                    watched: looks?.count() ?? 0,
                }),

                /**
                 * Reads the program's buffers out into the table. Called once a
                 * scheduler turn by whoever is driving the machine, which is the
                 * only place that knows a turn has happened.
                 */
                pump: ()=>mixer?.pump(),

                /** Whether anything is draining the ring. */
                available: ()=>drained,

                /** The buffers a program has created, for whoever is measuring. */
                buffers: ()=>dsound.buffers(),

                dsound: ()=>dsound,

                /** DirectMusic, for whoever is measuring its playback. */
                dmusic: ()=>dmusic,

                /** Turns a buffer was left unread because its track was full. */
                behind: ()=>behind,
            };
            return current;
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            return {
                name: 'audio',
                version: '0.1.0',
                status: current ? 'ready' : 'created',
                metrics: {
                    libraries: current ? Object.keys(current.libraries()) : [],
                    ...(current ? current.dsound().diagnostics() : {}),
                    mp3: current ? current.mp3().diagnostics() : null,
                    ...(current?.output()?.diagnostics() ?? {}),
                    behindTurns: current ? current.behind() : 0,
                    ...(current ? current.feeding() : {}),
                    // What DirectMusic played: mixer tracks opened, bytes
                    // handed over, and how many segments are still running.
                    dmusic: current?.dmusic?.()?.diagnostics?.() ?? null,
                    // Every sound buffer's own state. A count of buffers says a
                    // program made some; this says whether any of them is playing,
                    // where its cursor stands and how much of it was ever filled --
                    // which is what separates a silent buffer from a busy one.
                    bufferDetail: current ? current.dsound().buffers()
                        .filter((/** @type {any} */ b)=>!b.primary)
                        .map((/** @type {any} */ b)=>{
                            const c = b.cursors();
                            // Its volume and where its bytes are: a buffer played
                            // in silence is muted or written with silence, and
                            // the bytes, read there, say which.
                            return `st=${b.status()} play=${c.play} write=${c.write}`
                                + ` bytes=${b.bytes} freq=${b.frequency} held=${b.held}`
                                + ` vol=${b.volume} pan=${b.pan}`
                                + ` at=0x${(b.address >>> 0).toString(16)}`;
                        }) : [],
                },
            };
        },

        async dispose(){
            // A process beside another leaves the output to it: what it held
            // closes with it. One replaced leaves its slots to its successor's
            // sweep, which may already have reused them.
            current?.dmusic()?.dispose();
            current?.dsound().dispose();
            closeOnDispose();
            closeOnDispose = ()=>{};
            letGoOfDecoder();
            letGoOfDecoder = ()=>{};
            current = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const audioModule = createAudioModule();
