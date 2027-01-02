/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's system half, across a link: what a process
 * in a worker of its own is handed in place of the `system` object the
 * processes on the engine's thread share.
 *
 * Every service of that object already answers in values -- the registry
 * names keys by number, the window directory windows by handle, the volume
 * answers entries and bytes, ids are numbers -- so each crosses as it is:
 * `systemHandlers` answers a link's calls from the run's own services, and
 * `remoteSystem` gives the process objects of the same shape that make those
 * calls and wait. A process across a link answers for its own windows the same
 * way, asked back across it: the thread here blocks for the answer, and the
 * process gives it at its next look at the link -- between two turns, while
 * idle, or inside a call of its own that is waiting. What cannot cross is said
 * where it stops: a wait on a set holding another process's object is refused
 * (`sync.js`).
 */

import { liesIn } from './system/buffer-now.js';
import { volumeHandlers, remoteVolume } from './layers/filesystem/internal/volume-link.js';
import { takeId } from './layers/kernel/internal/processes.js';
import { openWords } from '@bottlify/cellar';
import { wordsAt } from './system/placed-words.js';
import { WINDOW_CELLS } from './layers/win32/user32/manager.js';
import { ObjectNames } from './system/object-names.js';
import { waitWords } from './system/wait-words.js';
import { GuestSpan, putBytes } from './system/byte-source.js';
import { ByteRange, roomDenied } from './system/byte-range.js';
import { takeBytes } from './system/owned-bytes.js';
import { tellOpen } from './system/link-tell.js';

/** What a process asks of the registry; the rest -- saving, loading -- is the system's. */
export const REGISTRY = ['root', 'open', 'create', 'remove', 'subkeys', 'classOf',
    'maxSubkeyClassLength', 'values', 'getValue', 'setValue', 'rename', 'deleteValue', 'placeOf',
    'throughClasses', 'detached', 'forget', 'revision', 'machineWrite'];

/**
 * A window request contains a local guest port. Only the synchronous
 * delivery crosses a link. The receiver consumes the range before it
 * returns its message id, including when the directory forwards the call.
 * @param {Pick<import('@bottlify/cellar').Link, 'ask'>} link
 * @param {import('./system/byte-range.js').ByteRun} run
 * @param {string} target @param {string} method @param {any[]} args
 */
export function askSystem(link, run, target, method, args){
    if (method !== 'send' || (target !== 'windows' && target !== 'endpoint'))
    {
        return link.ask(target, method, args);
    }
    const [id, hwnd, request] = args;
    const { carried } = request;
    if (!carried || carried.kind === 'room')
    {
        return link.ask(target, method, args);
    }
    /** @type {import('./system/byte-source.js').ByteSource} */
    const source = carried.bytes;
    // A synchronous ask can pump another guest call. Only a placement
    // owned for the duration of the outer call survives that re-entry.
    if (!(source instanceof GuestSpan) && liesIn(source, run.memory))
    {
        return link.ask(target, method, args);
    }
    const range = new ByteRange(run);
    try
    {
        range.reserve(source.length);
        putBytes(range.bytes, 0, source);
        return link.ask(target, method, [id, hwnd,
            { ...request, carried: { ...carried, bytes: range.bytes } }]);
    }
    catch (e){
        if (roomDenied(e))
        {
            return null;
        }
        throw e;
    }
    finally
    {
        range.dispose();
    }
}

/** What a process asks of the window directory. */
const WINDOWS = ['open', 'close', 'ownerOf', 'describe', 'find', 'register', 'registeredName',
    'holdClass', 'releaseClass', 'hold', 'send', 'answer', 'withdraw', 'post', 'detach',
    'publish', 'raise', 'lower',
    'insertAfter', 'stateOf', 'topLevel', 'fromPoint', 'setForeground',
    'foregroundElsewhere', 'noteCapture', 'noteFocus'];

/** What a process asks of the run's pipes (`pipes.js`'s `PipesAcross`). */
const PIPES = ['create', 'open', 'query', 'wait', 'read', 'write', 'peek', 'connect',
    'disconnect', 'flush', 'transact', 'state', 'setState', 'cancel', 'close'];

/** What a process asks of the run's file-security store (`named-security.js`). */
const FILE_SECURITY = ['get', 'set'];

/**
 * What a process answers about its own windows (`directory.js`'s `WindowEndpoint`). None touches
 * the guest's memory: the run's thread stands still for the answer, and may be the one thread
 * that brings the page such a touch would wait for.
 */
const ENDPOINT = ['find', 'describe', 'post', 'send', 'answer', 'withdraw', 'lostForeground',
    'activate'];

/**
 * @param {Record<string, any>} service @param {string[]} names
 * @returns {Record<string, (...args: any[]) => any>}
 */
const answering = (service, names)=>Object.fromEntries(names.map(name=>
    [name, (/** @type {any[]} */ ...args)=>service[name](...args)]));

/**
 * The run's registry as a process across a link asks it. `asMachine` cannot
 * send its function across: while it runs, each `create` and `setValue` goes
 * as one `machineWrite`, which the run's registry makes as the machine laying
 * its own keys - the mark travels with the write, so another process's write
 * arriving between them is not taken for the machine's.
 *
 * @param {Record<string, (...args: any[]) => any>} asked
 */
const remoteRegistry = asked=>{
    let machine = 0;
    /** @param {'create' | 'setValue'} method */
    const writing = method=>(/** @type {any[]} */ ...args)=>(machine > 0
        ? asked.machineWrite(method, args) : asked[method](...args));
    return {
        ...asked,
        create: writing('create'),
        setValue: writing('setValue'),
        /**
         * @template T
         * @param {() => T} write
         * @returns {T}
         */
        asMachine(write){
            machine++;
            try
            {
                return write();
            }
            finally
            {
                machine--;
            }
        },
        // A change is the system's to save; nothing here listens for one.
        onChanged: ()=>()=>{},
    };
};

/**
 * The link's handlers that answer for the run's system.
 *
 * @param {{ registry: any, ids: any, volume: any, windows: any, bundle?: any,
 *     fileSecurity: Map<string, any> }} system
 * @param {(target: string, method: string, args: any[]) => any} [askBack]
 *     a blocking call to the process across the link, for its windows
 * @param {Set<number>} [attached]  where the ids of the processes whose
 *     windows are answered across this link are kept: a link that ends
 *     without each saying so is detached by the run, or this thread would
 *     ask a gone process about its windows and block on it for good
 * @param {Set<number>} [lent]  the same of the processes with change words (`volumeHandlers`)
 */
export function systemHandlers(system, askBack, attached, lent){
    const registry = answering(system.registry, REGISTRY);
    // Hand the decoded array to the hive. Shared data is copied there once,
    // including any terminator needed by the string type.
    registry.setValue = (key, name, type, data, exact)=>
        system.registry.setValue(key, name, type, data, exact, 'take');
    registry.machineWrite = (method, args)=>{
        if (method === 'setValue')
        {
            args[5] = 'take';
        }
        return system.registry.machineWrite(method, args);
    };
    return {
        registry,
        // Answered without the map itself: `set` hands it back.
        fileSecurity: { ...answering(system.fileSecurity, FILE_SECURITY),
            // The descriptor itself was decoded for this handler.
            set: (/** @type {string} */ key, /** @type {any} */ value)=>{
                for (const part in value)
                {
                    if (Object.hasOwn(value, part) && value[part] instanceof Uint8Array)
                    {
                        value[part] = takeBytes(value[part]);
                    }
                }
                system.fileSecurity.set(key, value);
            } },
        ids: { take: (/** @type {'thread' | 'process'} */ name, /** @type {number} */ step)=>
            takeId(system.ids, name, step) },
        ...volumeHandlers(system.volume, lent),
        // The run's bundle fetches for every process: a block one process
        // misses is fetched into the run's cache once, and answered when in.
        bundle: {
            fetch: (/** @type {any[]} */ needed)=>system.bundle?.fetch(needed),
            bring: (/** @type {string} */ space, /** @type {string} */ name)=>
                system.bundle?.bring?.(space, name),
            refusal: (/** @type {string} */ space, /** @type {string} */ name)=>
                system.bundle?.refusal?.(space, name) ?? null,
        },
        windows: {
            ...answering(system.windows, WINDOWS),
            /** @param {number} processId */
            // Asked back with the process it is for: a child started beside
            // its parent in one worker answers for its windows on the same link.
            attach: processId=>{
                attached?.add(processId >>> 0);
                return system.windows.attach(processId, Object.fromEntries(
                    ENDPOINT.map(name=>[name, (/** @type {any[]} */ ...args)=>
                        (askBack ? askBack('endpoint', name, [processId, ...args]) : null)])));
            },
            /** @param {number} processId */
            detach: processId=>{
                attached?.delete(processId >>> 0);
                return system.windows.detach(processId);
            },
            // The word lies in the run's memory, which both sides see: its place crosses.
            /** @param {number} processId @param {number} at */
            mirror: (processId, at)=>{
                const { cells } = system.windows;
                if (cells)
                {
                    const word = wordsAt({ memory: cells.memory, at, count: 2 });
                    system.windows.mirror(processId, word);
                }
            },
        },
    };
}

/**
 * The run's system as a process across a link sees it.
 *
 * @param {(target: string, method: string, args: any[]) => any} ask
 *     a blocking call to `systemHandlers`
 * @param {Record<string, any>} [handlers]
 *     the process's side of the link, where what it answers for its own
 *     windows is put when its window manager attaches
 * @param {Pick<import('@bottlify/cellar').Link, 'call' | 'tell'>} [link]
 *     the process's side of the link: `call` does not block, for what the process waits on
 *     as it waits on the network, its threads parked and the link looked at meanwhile;
 *     `tell` for what needs no answer, nobody left to tell once it closed
 * @param {import('./layers/filesystem/internal/volume-link.js').VolumeMemory | null} [volume]
 *     the run's memory of its volume (`volume-link.js`): what the process
 *     reads of a drive is kept until the drive changes, and its opens are
 *     settled against every other process's there
 * @param {import('./layers/win32/user32/manager.js').WindowCells | null} [windowCells]
 *     the run's foreground window, focus and capture
 * @param {import('./system/object-names.js').NameMemory | null} [objectNames]
 * @param {import('./system/wait-words.js').Memory} [run]  the run's memory, as joined
 * @param {import('./system/process-directory.js').ListedProcesses | null} [listed]
 *     the run's processes, read where the run lists them
 */
export function remoteSystem(ask, handlers = {}, link = undefined, volume = null,
    windowCells = null, objectNames = null, run = undefined, listed = null)
{
    const windowWords = windowCells && openWords(windowCells);
    /** @param {number} at */
    const windowWord = at=>{
        if (!windowWords)
        {
            throw new Error('windows: a process was started without the run\'s cells');
        }
        return windowWords.load(at) >>> 0;
    };
    const call = link ? link.call.bind(link) : null;
    /** @param {string} target @param {string} method @param {any[]} args */
    const tell = (target, method, args)=>{
        if (link)
        {
            tellOpen(link, target, method, args);
        }
    };
    /** @param {string} target @param {string[]} names */
    const asking = (target, names)=>Object.fromEntries(names.map(name=>
        [name, (/** @type {any[]} */ ...args)=>ask(target, name, args)]));
    /**
     * What each process on this link answers for its windows, by its id:
     * a child started beside its parent in one worker shares the link.
     *
     * @type {Map<number, any>}
     */
    const endpoints = new Map();
    /** Blocks this process asked back and has not looked for since. @type {Set<string>} */
    const awaited = new Set();
    return {
        // Joined across a link: the run's session is saved by the thread that
        // holds its volume (`openSession`).
        remote: true,
        // The run's named objects are asked there (`objects`); this table is
        // not consulted.
        namedObjects: new Map(),
        registry: remoteRegistry(asking('registry', REGISTRY)),
        // The descriptors programs set on files, kept by the run (`named-security.js`).
        fileSecurity: asking('fileSecurity', FILE_SECURITY),
        ids: { take: (/** @type {string} */ name, /** @type {number} */ step)=>
            ask('ids', 'take', [name, step]) },
        volume: remoteVolume((method, args)=>ask('volume', method, args), volume,
            link ? (method, args)=>tell('volume', method, args) : null),
        windows: {
            ...asking('windows', WINDOWS),
            // Read where the run keeps them, every process alike, rather than
            // asked: one word each (`manager.js`'s WINDOW_CELLS).
            foreground: ()=>windowWord(WINDOW_CELLS.foreground),
            focus: ()=>windowWord(WINDOW_CELLS.focus),
            cells: windowCells,
            /** @param {number} processId @param {any} endpoint */
            attach(processId, endpoint){
                endpoints.set(processId >>> 0, endpoint);
                // Once per link: what finds each machine's endpoint by its id.
                handlers.endpoint ??= Object.fromEntries(ENDPOINT.map(name=>
                    [name, (/** @type {number} */ id, /** @type {any[]} */ ...args)=>
                        endpoints.get(id >>> 0)?.[name](...args) ?? null]));
                ask('windows', 'attach', [processId]);
            },
            /** @param {number} processId */
            detach(processId){
                endpoints.delete(processId >>> 0);
                return ask('windows', 'detach', [processId]);
            },
            /** @param {number} processId @param {Int32Array} words */
            mirror: (processId, words)=>ask('windows', 'mirror', [processId, words.byteOffset]),
        },
        objects: { ...remoteObjects(ask, objectNames, run), listed },
        // The run's pipes (`system-pipes.js`): what the run answers at once
        // comes back at once; what waits there is a token whose answer is
        // waited on as the network is, its thread parked and the link looked at.
        pipes: /** @type {import('./layers/win32/kernel32/pipes.js').PipesAcross} */ (
            Object.fromEntries(PIPES.map(name=>[name, (/** @type {any[]} */ ...args)=>{
                const got = ask('pipes', name, args);
                if (got?.waiting === undefined)
                {
                    return got;
                }
                return call ? call('pipes', 'waited', [got.waiting])
                    : ask('pipes', 'waited', [got.waiting]);
            }]))),
        // The run's class table (`com-link.js`): what the process exports
        // is delivered to it in its handlers, and what it calls in another
        // process is waited on as the network is.
        com: call ? {
            ask: (/** @type {string} */ method, /** @type {any[]} */ args)=>ask('com', method, args),
            call: (/** @type {string} */ method, /** @type {any[]} */ args)=>
                call('com', method, args),
            tell: (/** @type {string} */ method, /** @type {any[]} */ args)=>
                tell('com', method, args),
            handlers,
        } : undefined,
        // A child it starts beside itself, in its worker, lent translators by
        // the run's pool through the worker, by its id; and given back.
        translators: call ? {
            /** @param {number} id */
            add: id=>tell('translators', 'add', [id]),
            /** @param {number} id */
            remove: id=>tell('translators', 'remove', [id]),
        } : undefined,
        // Its children, which the run starts in workers of their own while it
        // has room, asking back here for what only their parent has.
        processes: {
            /** @param {any} request  as values @returns {boolean} whether the run took it */
            start: request=>ask('processes', 'start', [request]),
            /**
             * This process's program ended, others still running in its worker: its parent
             * waits for it, not for them. @param {number} code
             */
            left: code=>tell('process', 'left', [code]),
            /** The last of those it left has ended, servers aside. @param {number} code */
            lastEnded: code=>tell('process', 'lastEnded', [code]),
            /**
             * Ends one of them where it runs, with the code; not waited on.
             *
             * @param {number} id @param {number} code
             * @returns {boolean} whether the run has it
             */
            terminate: (id, code)=>ask('processes', 'terminate', [id, code]),
            /**
             * A call made in one of them, where it runs (`cross-process.js`):
             * asked without blocking this thread, which goes on with its
             * other threads meanwhile.
             *
             * @param {number} id @param {any} request
             * @returns {Promise<any>}
             */
            ask: (id, request)=>(call ? call('processes', 'ask', [id, request])
                : Promise.resolve(ask('processes', 'ask', [id, request]))),
            /** @param {Record<string, (...args: any[]) => any>} parent */
            answer(parent){
                // Once per link: the worker's one app answers for its children.
                handlers.parent = parent;
            },
        },
        // The run's bundle, as a process across a link reaches it: its drive
        // is already the run's (`volume`), so only a block the read missed is
        // asked for, and waited on as a fetch is. The run's thread fetches, so
        // this one may also wait for a block where it stands, answering the
        // link meanwhile (`fetchNow`, `bringNow`): a host call reading an image.
        bundle: call ? {
            source: null,
            registry: undefined,
            fetch: (/** @type {any[]} */ needed)=>call('bundle', 'fetch', [needed]),
            /** @param {any[]} needed */
            fetchNow: needed=>{
                ask('bundle', 'fetch', [needed]);
            },
            /** @param {string} space @param {string} name */
            bring(space, name){
                awaited.add(`${space}${name}`);
                return call('bundle', 'bring', [space, name]);
            },
            // Asked of the run only for one asked back before.
            /** @param {string} space @param {string} name */
            refusal: (space, name)=>(awaited.delete(`${space}${name}`)
                ? ask('bundle', 'refusal', [space, name]) ?? null : null),
            /** @param {string} space @param {string} name */
            bringNow: (space, name)=>{
                ask('bundle', 'bring', [space, name]);
            },
            stop(){},
            ahead: ()=>0,
            refetched: ()=>({ blocks: 0, bytes: 0 }),
            ranges: ()=>({ requests: 0, bytes: 0 }),
        } : null,
    };
}

/**
 * A stopped machine may keep its unsubscribe function until disposal.
 * Release both the callback and its link on the first unsubscribe.
 *
 * @typedef {(threadId: number, token: number) => void} Wake
 * @typedef {{ handler: Wake, stop: () => void }} Subscription
 * @param {((handler: Wake) => void) | null} remove
 * @param {Wake | null} handler
 */
function stopWake(remove, handler){
    return ()=>{
        if (remove && handler)
        {
            remove(handler);
            remove = null;
            handler = null;
        }
    };
}

/** What a process asks of the run's named objects (`system-objects.js`). */
const OBJECTS = ['create', 'reference', 'close', 'wait', 'cancel', 'giveBack', 'poll', 'set',
    'reset', 'release', 'releaseMutex', 'abandon', 'lend'];

/**
 * The run's named objects, asked across a link; and where the word that one
 * of this process's waits ended there is delivered (`deliver`, from the
 * link's `kernel.wake`) to whoever listens (`onWake`, the kernel).
 *
 * @param {(target: string, method: string, args: any[]) => any} ask
 * @param {import('./system/object-names.js').NameMemory | null} [objectNames]
 * @param {import('./system/wait-words.js').Memory} [run]  where its waits' results are written
 */
export function remoteObjects(ask, objectNames = null, run = undefined){
    const directory = objectNames && new ObjectNames(objectNames);
    /**
     * Every machine on this link: a child started beside its parent in one
     * worker shares its parent's link, so each word goes to every machine,
     * which takes those for its own threads.
     *
     * @type {Subscription[]}
     */
    let listeners = [];
    /** @type {Subscription[] | null} */
    let delivering = null;
    // Keep an in-progress delivery stable. Only a subscription change
    // inside a callback needs a new list.
    const writable = ()=>{
        if (listeners === delivering)
        {
            listeners = [...listeners];
        }
    };
    /** @param {Wake} handler */
    const remove = handler=>{
        for (let i = 0; i < listeners.length; i++)
        {
            if (listeners[i].handler === handler)
            {
                writable();
                listeners.copyWithin(i, i + 1);
                listeners.pop();
                return;
            }
        }
    };
    return {
        ...Object.fromEntries(OBJECTS.map(name=>
            [name, (/** @type {any[]} */ ...args)=>ask('objects', name, args)])),
        ...run && waitWords(run, ()=>ask('objects', 'lend', [])),
        /** @param {string} kind @param {string} name @param {boolean} [probe] */
        peek(kind, name, probe = false){
            return directory?.peek(kind, name, probe)
                ?? ask('objects', 'peek', probe ? [kind, name, true] : [kind, name]);
        },
        /**
         * @param {Wake} handler
         * @returns {() => void} what stops it hearing them
         */
        onWake(handler){
            for (const item of listeners)
            {
                if (item.handler === handler)
                {
                    return item.stop;
                }
            }
            writable();
            const stop = stopWake(remove, handler);
            listeners.push({ handler, stop });
            return stop;
        },
        /** @param {number} threadId @param {number} token */
        deliver(threadId, token){
            const previous = delivering;
            const current = delivering = listeners;
            try
            {
                for (const { handler } of current)
                {
                    handler(threadId, token);
                }
            }
            finally
            {
                delivering = previous;
            }
        },
    };
}
