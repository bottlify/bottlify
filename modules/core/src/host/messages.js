/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What crosses between a page and the worker the engine runs in.
 *
 * Typedefs only, no runtime exports: both ends import these and neither
 * imports the other, which is what keeps the protocol one thing rather than
 * two descriptions that drift.
 *
 * `start` is posted, and answered by message with the run's link
 * (`page-link.js`) handed over before its answer. Only native backings of exit
 * files are transferred under their own request id. The file layout goes on the
 * link with the rest of the report. All later requests go on that
 * link: a request (`engine.request`, answered with a result or a failure),
 * input, visibility, how long its display's refresh is and the page's going for good
 * (`engine.input`, `engine.visibility`, `engine.refreshes`, never waited for), and what the engine
 * tells the page (`page.event`; `frame` is always told, because the page's
 * cursor and viewport depend on it).
 */

/**
 * What a program's run is built from, in the form that survives postMessage.
 *
 * Everything in `AppOptions` that is data crosses as it is. What does not
 * cross -- a fetch function, a GPU device, a storage provider, a watch
 * predicate -- is named here by what it is built from, and the worker builds
 * it: a bundle by URL, Blob or a file of the origin's file system (its handle, or where a
 * browser clones none its place there: `crossing-files.js`), read a range at a time,
 * a device from the worker's own `navigator.gpu`, a
 * seeded volume by its files, a watch by the libraries and ordinals it covers.
 * A disc crosses as the `Blob` the person chose, which is cloned by reference
 * rather than copied, and the worker reads it a range at a time.
 *
 * @typedef {import('../bundle-fetch.js').LocalBundle} LocalBundle
 * @typedef {{ id: string, url?: string, file?: LocalBundle, store?: string | null,
 *     prefetch?: boolean, preload?: boolean, indexSha256?: string,
 *     retry?: { attempts?: number, baseDelayMs?: number, maxDelayMs?: number } }} LocalLayer
 * @typedef {Omit<import('../app.js').AppOptions,
 *     'executable' | 'device' | 'bundle' | 'layers' | 'storage' | 'watchImport'
 *     | 'sample' | 'onCall' | 'pageHidden' | 'pacing' | 'discs' | 'audio'> & {
 *     executable: Uint8Array,
 *     audio?: NonNullable<import('../app.js').AppOptions['audio']>,
 *     bundle?: { url?: string, file?: LocalBundle, store?: string | null,
 *         id?: string, prefix?: string,
 *         prefetch?: boolean, preload?: boolean, revision?: number, indexSha256?: string,
 *         retry?: { attempts?: number, baseDelayMs?: number, maxDelayMs?: number },
 *         layers?: LocalLayer[] },
 *     layers?: LocalLayer[],
 *     storage?: 'opfs' | 'local' | { files: { path: string, bytes: Uint8Array }[] } | null,
 *     device?: { skipTexture?: string | null, probeTexture?: string | null,
 *         keepImages?: number[], digestTexels?: boolean, fog?: boolean, mips?: boolean,
 *         verifyBlock?: boolean,
 *         dumpDraws?: boolean, dumpEvery?: number,
 *         maxDraws?: number, graphicsWorker?: boolean | 'pixels' | 'canvas',
 *         shownBy?: 'bitmap' | 'canvas' },
 *     watch?: { libraries: Record<string, number[] | null>, strings: number[] },
 *     hooks?: HookSpec[],
 *     collectOnExit?: boolean,
 *     network?: { module: string, url: string, room: string, token?: string },
 *     files?: { path: string, bytes: Uint8Array }[],
 *     discs?: { image: Blob | Uint8Array, letter?: string }[],
 * }} StartOptions
 */

/*
 * `network` is the relay Winsock reaches the world through, named by what
 * the worker builds it from: the URL of a module exporting `connectRelay`
 * (the networking package's client, served by the page's own origin), the
 * relay's `wss://` address and the room to join. A transport is a WebSocket
 * and a set of callbacks, neither of which crosses a port, so the worker
 * opens it; and the engine never imports the networking package -- the
 * module is loaded by the URL the page hands over, the way a bundle's own
 * hooks are.
 */

/*
 * `device.shownBy` is how the page's canvas shows the frames: `canvas`, its control given to the
 * thread that shows them, or `bitmap`, each frame sent to it, as by default in Safari
 * (`shown-bitmaps.js`).
 */

/*
 * `device.graphicsWorker` is where Direct3D 8 and 9 draw. By default in a
 * worker of the engine's own, on a GPU device of its own, while the engine's
 * thread keeps only the devices' state and sends their calls over; the
 * frames come back as pictures. `pixels` sends them back as their bytes read
 * back instead, for an adapter that loses `mapAsync` once a WebGPU canvas
 * context exists anywhere (headless SwiftShader does). `false` draws them on
 * the engine's thread, as every other API draws.
 */

/**
 * A watch in front of a routine inside a program's own module, installed the
 * moment that module is loaded. See `AppController.debug.hook`.
 *
 * @typedef {Object} HookSpec
 * @property {string} module      The module's name, lower case.
 * @property {number} offset      From the module's base.
 * @property {string} label
 * @property {number} argBytes
 * @property {number[]} lengths   Of the instructions moved to the trampoline.
 * @property {(number | string)[]} [strings]
 */

/**
 * What `start` answers with: the sound output's storage, if the run has one,
 * in the memory the page hands to its audio worklet, and who made the adapter.
 *
 * `audio.memory` is `{ table }` -- one shared track table (a view of the
 * memory the run's cache holds for it), resampled and
 * mixed on the audio thread -- on an origin with shared memory, and
 * `{ control, samples }` -- the engine mixer's own float ring, mixed on this
 * thread -- where there is none to hand a worklet at all.
 *
 * The log's places reach the keeper on the link before the start is answered.
 *
 * @typedef {Object} Started
 * @property {{ memory: { table: Uint8Array } | null,
 *     output?: import('../layers/audio/output/directory.js').SoundDirectory,
 *     sampleRate: number, channels: number } | null} audio  `memory` null until the
 *     program opens a sound device: the table then comes as `sound-table` (`id: 'run'`)
 * @property {{ vendor: string, architecture: string, description: string }} adapter
 */

/**
 * @typedef {Object} RequestMessage
 * @property {'request'} type
 * @property {number} id
 * @property {'start'} method
 * @property {unknown[]} args
 */

/**
 * The page's graphics worker, before the first start (`page-graphics.js`), and the size of the
 * canvas it has from the program before.
 *
 * @typedef {{ type: 'graphics', port: MessagePort, said: MessagePort,
 *     canvas: { width: number, height: number } | null }} GraphicsMessage
 */

/** @typedef {RequestMessage | GraphicsMessage} ToEngine */

/**
 * A failure as it travels: an Error does not carry its own properties across
 * a clone, and `reason` and `traceText` are the ones a page shows.
 *
 * @typedef {Object} Failure
 * @property {string} message
 * @property {string} [reason]
 * @property {string} [traceText]
 * @property {string} [stack]
 */

/**
 * @typedef {Object} AnswerMessage
 * @property {'answer'} type
 * @property {number} id
 * @property {unknown} [result]
 * @property {Failure} [error]
 */

/**
 * Move the pieces of the exit's files to the page intact. A sparse file may
 * have just one short tail, so keep its stride even when the first slot is empty.
 *
 * @typedef {{ path: string, size: number, pieceSize?: number,
 *     pieces: (Uint8Array | null)[] }} ExitFile
 */

/**
 * The run's links (`page-link.js`), posted once a run: the page's end of the
 * engine's, and both ends of its keeper's (`b` handed to the keeper).
 * @typedef {Object} PageLinkMessage
 * @property {'page-link'} type
 * @property {import('@bottlify/cellar').LinkEnd} end
 * @property {ReturnType<typeof import('@bottlify/cellar').createLinkMemory>} keeper
 * @property {number} leaving  where the page says that it goes for good (`system/leaving.js`)
 * @property {number} [sleeps]  where the run's threads say what they sleep on (`stall-watch.js`)
 */

/**
 * An event holding native handles outside the link's mapping:
 * posted, so the page holds the memory itself.
 * @typedef {Object} SharedEventMessage
 * @property {'event'} type
 * @property {string} name
 * @property {unknown} payload
 */

/** @typedef {AnswerMessage | PageLinkMessage | SharedEventMessage} FromEngine */

/*
 * The keeper's own wire, spoken between the page and `log.worker.js`. Only the
 * page's log reads cross it; the writer's gate (`setLevel`) stays a request to
 * the engine, because only the thread keeping a record can be told what to
 * keep.
 *
 * To the keeper, posted once: { type: 'join', link }.
 * On the links: page.journal(places, base) then keeper.attach(places, base),
 * for every block including the first. The places name the run's memory, in
 * order with the reads; `keeper.request(name, args)`, one log read answered with
 * its value or its failure; and `keeper.poll()`, a test's manual clock.
 */

/**
 * The one frame event: sent on the first frame and whenever the frame's size
 * changes, never per frame. The page sizes its cursor space by it.
 *
 * @typedef {Object} FramePayload
 * @property {number} width
 * @property {number} height
 * @property {number} presented   Frames shown so far, this one included.
 */

/**
 * One frame that reached the canvas, with when and how long the copy took.
 *
 * @typedef {Object} Presented
 * @property {number} index
 * @property {number} at
 * @property {number} ms
 * @property {number} w
 * @property {number} h
 * @property {boolean} failed
 */

export {};
