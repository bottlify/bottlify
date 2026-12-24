/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * COM between processes: a class served by an executable (LocalServer32), and
 * every interface pointer that crosses from one process to another after it.
 *
 * Each process is a machine of its own with its own memory, so an interface
 * pointer means nothing on the other side. What crosses is a reference -- the
 * exporting process and the object's number in its table -- and the side that
 * receives one holds a proxy: a host object whose vtable sends each call to
 * the exporter, where a stub makes it on the real object and sends back what
 * it wrote. How a call's arguments travel is the typelib marshaler's
 * (`oleaut32/marshal.js`); this file is the channel under it.
 *
 * An interface no type library describes crosses the way COM sends one whose
 * ProxyStubClsid32 names a MIDL proxy/stub DLL: the DLL's IPSFactoryBuffer
 * makes a proxy -- guest code, aggregated on the proxy manager here -- and a
 * stub on the exporter's side, and what crosses between them is the bytes of
 * the NDR buffer the generated code marshaled, through an IRpcChannelBuffer
 * of this file's.
 *
 * An object exported from a single-threaded apartment belongs to the thread
 * that exported it, and a call for it runs there and nowhere else: posted to
 * the apartment's hidden window, the way ole32 posts an incoming call, so it
 * runs when that thread's message loop dispatches it -- or, when the thread
 * is itself waiting on a call it made, inside that wait, as COM's modal loop
 * runs one. An object of the multithreaded apartment belongs to no thread:
 * its calls run on a thread of the process's own that waits for them, as
 * COM's RPC threads run them, so a server whose threads all sit in a wait
 * still answers.
 *
 * The table of registered class objects is the service control manager's:
 * one for the whole run, shared by every process in it. A process that asks
 * for a class nobody has registered starts the server the class names, with
 * `-Embedding`, and waits until it registers.
 *
 * References are counted across the line as COM counts them: every reference
 * that crosses carries one count with it, a proxy gives back all it holds
 * when its last local reference goes, and the table entry behind an exported
 * object releases the object when the last remote count goes. A process that
 * ends gives back everything its proxies held, as COM's rundown does.
 */

import { formatGuid, parseGuid } from '../../../system/guid.js';
import { IUNKNOWN_METHODS } from './objects.js';
import { IID_ICLASSFACTORY, IID_IUNKNOWN } from '../oleaut32/proxied.js';
import {
    IID_ITYPEINFO, argumentBytes, argumentSlots,
    createInterfaceCatalog, layoutOf, marshalReply, marshalRequest, unmarshalReply,
    unmarshalRequest,
} from '../oleaut32/marshal.js';
import { wholeAddress } from '../common/pointers.js';

const S_OK = 0;
const E_NOTIMPL = 0x80004001 | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_POINTER = 0x80004003 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const REGDB_E_CLASSNOTREG = 0x80040154 | 0;
const CO_E_SERVER_EXEC_FAILURE = 0x80080005 | 0;
const RPC_E_DISCONNECTED = 0x80010108 | 0;
const RPC_E_SERVERFAULT = 0x80010105 | 0;
const RPC_E_INVALID_OBJREF = 0x8001011d | 0;

export const REGCLS_MULTIPLEUSE = 1;
export const REGCLS_SUSPENDED = 4;

/** How many objects of each kind a report names. */
const LISTED = 32;

/** The message that tells an apartment a call is waiting for it. */
const WM_OLE_CALL = 0x0400;

const SLOT_QUERY_INTERFACE = 0;
const SLOT_ADD_REF = 1;
const SLOT_RELEASE = 2;
const SLOT_CREATE_INSTANCE = 3;

/** IPSFactoryBuffer's methods, and IRpcProxyBuffer's and IRpcStubBuffer's. */
const SLOT_CREATE_PROXY = 3;
const SLOT_CREATE_STUB = 4;
const SLOT_CONNECT = 3;
const SLOT_DISCONNECT = 4;
const SLOT_INVOKE = 5;

const IID_IRPCCHANNELBUFFER = '{D5F56B60-593B-101A-B569-08002B2DBF7A}';

/** IErrorInfo, and the methods of it and of ICreateErrorInfo a reply's error is moved by. */
const IID_IERRORINFO = '{1CF2B120-547D-101B-8E65-08002B2BD119}';
const SLOT_ERROR_GET_GUID = 3;
const SLOT_ERROR_GET_SOURCE = 4;
const SLOT_ERROR_GET_DESCRIPTION = 5;
const SLOT_ERROR_GET_HELP_FILE = 6;
const SLOT_ERROR_GET_HELP_CONTEXT = 7;
const SLOT_ERROR_SET_GUID = 3;
const SLOT_ERROR_SET_SOURCE = 4;
const SLOT_ERROR_SET_HELP_CONTEXT = 7;
const GUID_BYTES = 16;

/**
 * RPCOLEMESSAGE, as a channel reads and writes it, by the width of a pointer:
 * the reserved pointer first, then the representation, the buffer's pointer,
 * its length and the method, five reserved pointers and the flags.
 */
const MESSAGES = Object.freeze({
    4: Object.freeze({ DATA_REPRESENTATION: 4, BUFFER: 8, BUFFER_LENGTH: 12, METHOD: 16,
        SIZE: 44 }),
    8: Object.freeze({ DATA_REPRESENTATION: 8, BUFFER: 16, BUFFER_LENGTH: 24, METHOD: 28,
        SIZE: 80 }),
});

/** Little-endian, ASCII, IEEE: what every buffer here is in. */
const NDR_LOCAL_DATA_REPRESENTATION = 0x10;

/** A channel's destination: another process on this machine. */
const MSHCTX_LOCAL = 0;

/**
 * @typedef {Object} Reference
 * @property {number} endpoint  The process that exported the object.
 * @property {number} object    Its number there.
 */

/**
 * @typedef {Object} Registration
 * @property {string} clsid
 * @property {number} endpoint
 * @property {number} object
 * @property {number} flags     REGCLS_*.
 * @property {number} cookie
 * @property {boolean} suspended
 * @property {boolean} used     A REGCLS_SINGLEUSE object, once activated.
 */

/**
 * @typedef {Object} Endpoint
 * @property {unknown} process
 * @property {(message: any) => Promise<any>} deliver
 * @property {() => Promise<void>} rundown
 * @property {boolean} alive
 */

/**
 * @typedef {Object} ClassTableHooks
 * @property {(request: { command: string, clsid: string, service?: string },
 *     process: unknown) => { exited: Promise<unknown> } | null} [launch]
 *     Starts a server as a process beside the caller's, or says it cannot: a
 *     service (`service`, a class's LocalService) as the manager starts it.
 */

/**
 * An object in the running object table: what its moniker compares as, the
 * reference the table holds on it, and what a process that enumerates the
 * table makes the moniker again from.
 *
 * @typedef {Object} RunningEntry
 * @property {number} cookie
 * @property {string} key        The moniker's comparison data, in hex.
 * @property {Reference} reference
 * @property {number} flags      ROTFLAGS_*.
 * @property {number[]} time     The last change, a FILETIME's two words.
 * @property {{ clsid: string, bytes: Uint8Array } | null} moniker
 *     Its class and what IPersistStream::Save wrote of it, if it says.
 * @property {number} endpoint   The process that registered it.
 */

/**
 * The service control manager's table: every class object registered for
 * other processes to use, and the endpoints that serve them.
 *
 * @param {ClassTableHooks} [hooks]
 */
export function createClassTable(hooks = {}){
    /** @type {Map<number, Endpoint>} */
    const endpoints = new Map();
    let nextEndpoint = 1;
    /** @type {Registration[]} */
    let classes = [];
    /** @type {{ clsid: string, wake: () => void }[]} */
    let waiting = [];
    /**
     * The running object table: one for the run, as Windows keeps one for a
     * machine's processes in its service control manager.
     *
     * @type {Map<number, RunningEntry>}
     */
    const running = new Map();
    let nextRunning = 1;
    /**
     * The services whose processes the manager started, by name in lower
     * case: the promise of each one's end. A service runs once, whoever asks
     * for it -- StartService, or COM for a class it serves.
     *
     * @type {Map<string, Promise<unknown>>}
     */
    const services = new Map();
    /** The ends of services held for processes across links (`holdService`). @type {Map<string, () => void>} */
    const heldServices = new Map();
    /**
     * A service's process: the one standing, or one started now with `launch`
     * (the table's own by default) on the service's command line. Null when
     * there is none and none can be started.
     *
     * @param {{ command: string, service: string, clsid?: string }} request
     * @param {unknown} process  the process that asked
     * @param {ClassTableHooks['launch']} [launch]
     * @returns {{ exited: Promise<unknown>, fresh: boolean } | null}
     */
    const serviceProcess = (request, process, launch = hooks.launch)=>{
        const key = String(request.service).toLowerCase();
        const standing = services.get(key);
        if (standing)
        {
            return { exited: standing, fresh: false };
        }
        const launched = launch?.({ command: request.command, service: request.service,
            clsid: request.clsid ?? '' }, process) ?? null;
        if (!launched)
        {
            return null;
        }
        services.set(key, launched.exited);
        const forget = ()=>{
            if (services.get(key) === launched.exited)
            {
                services.delete(key);
            }
        };
        launched.exited.then(forget, forget);
        return { exited: launched.exited, fresh: true };
    };
    /**
     * The RPC endpoints processes listen on -- the protocol sequence and the
     * endpoint a server named, as one key -- and the endpoint of the process
     * that has each: what Windows' endpoint mapper is to its service control
     * manager, kept here beside it.
     *
     * @type {Map<string, number>}
     */
    const listening = new Map();

    const wake = ()=>{
        const woken = waiting;
        waiting = [];
        woken.forEach(entry=>entry.wake());
    };

    /** @param {string} clsid */
    const available = clsid=>classes.find(entry=>entry.clsid === clsid && !entry.suspended
        && !entry.used) ?? null;

    return {
        hooks,

        /** @param {Endpoint} endpoint */
        attach(endpoint){
            const id = nextEndpoint++;
            endpoints.set(id, endpoint);
            return id;
        },

        /** @param {number} id */
        endpoint: id=>endpoints.get(id) ?? null,

        /** @param {Registration} entry */
        register(entry){
            classes.push(entry);
            wake();
        },

        /**
         * @param {number} endpoint @param {number} cookie
         * @returns {Registration | null}
         */
        revoke(endpoint, cookie){
            const entry = classes.find(one=>one.endpoint === endpoint && one.cookie === cookie);
            classes = classes.filter(one=>one !== entry);
            return entry ?? null;
        },

        /**
         * CoSuspendClassObjects: this endpoint's registrations stay, and no
         * new client is handed one until they are resumed.
         *
         * @param {number} endpoint
         */
        suspend(endpoint){
            classes.filter(entry=>entry.endpoint === endpoint)
                .forEach(entry=>{
                    entry.suspended = true;
                });
        },

        /** @param {number} endpoint */
        resume(endpoint){
            classes.filter(entry=>entry.endpoint === endpoint)
                .forEach(entry=>{
                    entry.suspended = false;
                });
            wake();
        },

        /**
         * The class object a new client gets, taken: a single-use one is not
         * handed to a second.
         *
         * @param {string} clsid
         */
        take(clsid){
            const entry = available(clsid);
            if (entry && (entry.flags & (REGCLS_MULTIPLEUSE | 2)) === 0)
            {
                entry.used = true;
            }
            return entry;
        },

        /**
         * A process claims an RPC endpoint: refused when another has it, and
         * a process that asks again for its own is given it again.
         *
         * @param {string} key @param {number} endpoint @returns {boolean}
         */
        rpcListen(key, endpoint){
            const held = listening.get(key);
            if (held !== undefined && held !== endpoint)
            {
                return false;
            }
            listening.set(key, endpoint);
            return true;
        },

        /**
         * The process listening on an RPC endpoint, as the endpoint it is
         * delivered to by, or null when none is.
         *
         * @param {string} key @returns {number | null}
         */
        rpcServer: key=>listening.get(key) ?? null,

        /**
         * A process gives up an RPC endpoint, or every one it has.
         *
         * @param {number} endpoint @param {string} [key]
         */
        rpcUnlisten(endpoint, key){
            for (const [held, owner] of listening)
            {
                if (owner === endpoint && (key === undefined || key === held))
                {
                    listening.delete(held);
                }
            }
        },

        /** A service's process, standing or started now (`serviceProcess`). */
        serviceProcess,

        /**
         * StartService's answer: 'started', 'running' for a service whose
         * process stands, null when no process can be started.
         *
         * @param {{ command: string, service: string }} request @param {unknown} process
         * @returns {'started' | 'running' | null}
         */
        startService(request, process){
            const one = serviceProcess(request, process);
            return one === null ? null : one.fresh ? 'started' : 'running';
        },

        /** Whether a service's process the manager started stands. @param {string} name */
        serviceRunning: name=>services.has(String(name).toLowerCase()),

        /**
         * A service a process across a link started beside itself, where the run
         * had no room for it: standing from now until `releaseService`. False
         * when it stands already.
         *
         * @param {string} name
         */
        holdService(name){
            const key = String(name).toLowerCase();
            if (services.has(key))
            {
                return false;
            }
            /** @type {() => void} */
            let end = ()=>{};
            const exited = new Promise(resolve=>{
                end = ()=>resolve(undefined);
            });
            heldServices.set(key, end);
            services.set(key, exited);
            exited.then(()=>{
                if (services.get(key) === exited)
                {
                    services.delete(key);
                }
            });
            return true;
        },

        /** The process of a service `holdService` stood for is gone. @param {string} name */
        releaseService(name){
            const key = String(name).toLowerCase();
            heldServices.get(key)?.();
            heldServices.delete(key);
        },

        /**
         * Waits until someone registers the class, or until `ended` settles:
         * the server that was started for it gave up without registering.
         *
         * @param {string} clsid @param {Promise<unknown>} ended
         * @returns {Promise<boolean>}
         */
        async whenRegistered(clsid, ended){
            const server = { over: false };
            const end = ()=>{
                server.over = true;
                wake();
            };
            ended.then(end, end);
            while (!available(clsid) && !server.over)
            {
                await new Promise(resolve=>{
                    waiting.push({ clsid, wake: ()=>resolve(undefined) });
                });
            }
            return available(clsid) !== null;
        },

        /**
         * Puts an object in the running object table under its moniker's
         * comparison data; a second object under the same data is put there
         * too, and told so.
         *
         * @param {Omit<RunningEntry, 'cookie'>} entry
         * @returns {{ cookie: number, duplicate: boolean }}
         */
        rotRegister(entry){
            const duplicate = [...running.values()].some(other=>other.key === entry.key);
            const cookie = nextRunning++;
            running.set(cookie, { ...entry, cookie });
            return { cookie, duplicate };
        },

        /**
         * Takes an object out of the table: the entry, whose reference the
         * caller gives back, or null for a cookie it does not hold.
         *
         * @param {number} cookie @returns {RunningEntry | null}
         */
        rotRevoke(cookie){
            const entry = running.get(cookie) ?? null;
            running.delete(cookie);
            return entry;
        },

        /**
         * The object registered first under a moniker's comparison data.
         *
         * @param {string} key @returns {RunningEntry | null}
         */
        rotFind: key=>[...running.values()].find(entry=>entry.key === key) ?? null,

        /** @param {number} cookie @param {number[]} time @returns {boolean} */
        rotNoteChange(cookie, time){
            const entry = running.get(cookie);
            if (entry)
            {
                entry.time = time;
            }
            return Boolean(entry);
        },

        /** Every entry, in the order they were registered. @returns {RunningEntry[]} */
        rotEntries: ()=>[...running.values()],

        /**
         * A process has ended: what it registered goes, and so does every
         * reference its proxies held.
         *
         * @param {unknown} process
         */
        async ended(process){
            for (const [id, endpoint] of endpoints)
            {
                if (endpoint.process !== process)
                {
                    continue;
                }
                endpoint.alive = false;
                classes = classes.filter(entry=>entry.endpoint !== id);
                for (const [key, owner] of listening)
                {
                    if (owner === id)
                    {
                        listening.delete(key);
                    }
                }
                // What it registered, and what it held no longer has a server.
                for (const [cookie, entry] of running)
                {
                    if (entry.endpoint === id || entry.reference.endpoint === id)
                    {
                        running.delete(cookie);
                    }
                }
                await endpoint.rundown();
                endpoints.delete(id);
            }
            wake();
        },
    };
}

/**
 * @typedef {Object} RemotingHost
 * @property {ReturnType<typeof createClassTable>} table
 * @property {unknown} process   Whatever names this process to the table's hooks.
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {4 | 8} [pointerSize]  8 in a 64-bit process: its interface pointers, vtable
 *     slots, out-parameters and structures are quadwords.
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => unknown }} heap
 * @property {(entry: number, args: (number | bigint)[], thread?: unknown) => Promise<number>} call
 *     An argument past 4 GiB a bigint, as the bridge takes a quadword.
 * @property {(entry: number, args: (number | bigint)[], thread: unknown) => Promise<number>}
 *     [guardedCall]
 *     The same inside a frame that takes whatever the routine raises and
 *     answers RPC_E_SERVERFAULT: how a stub runs a method, so that an
 *     exception in it fails the call rather than the server.
 * @property {() => unknown} callerThread
 * @property {{ publish: (object: any, interfaceId: string) => number,
 *     unpublish?: (object: any, interfaceId: string) => boolean }} vtables
 * @property {{ allocate: (bytes: Uint8Array) => number, free: (bstr: number) => unknown }} bstr
 * @property {{ create: (vt: number, bounds: { elements: number, lower: number }[]) => number,
 *     destroy: (array: number) => unknown }} [safeArray]
 * @property {{ create: (handler: (message: number) => number | Promise<number>,
 *         thread: unknown) => number | Promise<number>,
 *     post: (window: number, message: number) => unknown }} [apartmentWindow]
 *     A hidden window on `thread`, whose procedure is `handler`, and a way to
 *     post to it.
 * @property {(thread: unknown, wake: () => void) => () => void} [whenModal]
 * @property {(thread: unknown) => number | Promise<number>} [modalPump]
 *     What a thread waiting on a call it made runs meanwhile, besides the
 *     calls into its apartment: the messages other threads sent it and its
 *     windows' paints, as COM's modal loop dispatches them.
 * @property {(thread: unknown) => unknown} [apartmentOf]
 *     The apartment a thread is in: two threads of one apartment call an
 *     object directly, any other through a proxy. Absent, every thread is in
 *     the same one.
 * @property {(body: (thread: unknown) => Promise<void>) => boolean} [worker]
 *     Starts a thread of this process whose whole work is `body`, given that
 *     thread: where the multithreaded apartment's calls run. False when none
 *     could be started.
 * @property {import('../oleaut32/marshal.js').CatalogHost} catalog
 * @property {{ factory: (iid: string, thread: unknown) => Promise<number> }} [proxyStub]
 *     The IPSFactoryBuffer of the proxy/stub DLL the registry names for an
 *     interface, loaded into this process as COM loads it; 0 when none is.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ take: (thread: unknown) => number,
 *     set: (pointer: number, thread: unknown) => unknown,
 *     create: (out: number) => number }} [errors]
 *     The thread's error-information slot -- taken off it, which clears it,
 *     and set, the slot keeping the reference handed it -- and
 *     CreateErrorInfo: how a failed call's error crosses back to its caller.
 */

/**
 * One process's end of the channel.
 *
 * @param {RemotingHost} host
 */
export function createRemoting(host){
    const report = (/** @type {string} */ detail)=>host.divergence?.('COM', detail);
    const { guest } = host;


    /**
     * The process's width: every interface pointer, vtable slot, out-pointer
     * and structure field that holds one is a pointer of it, and so is each
     * slot of a 64-bit call's arguments.
     */
    const width = layoutOf(host.pointerSize);
    const POINTER = width.pointer;
    const MESSAGE = MESSAGES[POINTER];
    const catalog = createInterfaceCatalog({ ...host.catalog, pointerSize: POINTER });
    /** An argument to a guest call: a pointer past 4 GiB goes whole. @param {number | bigint} value */
    const guestValue = value=>(typeof value === 'number' && value >= 2 ** 32 ? BigInt(value)
        : value);

    /**
     * A method of a guest object, called on the thread whose host call is
     * waiting.
     *
     * @param {number} pointer @param {number} slot @param {(number | bigint)[]} args
     * @param {unknown} thread
     */
    const callSlot = (pointer, slot, args, thread)=>host.call(guest.method(pointer, slot),
        [pointer, ...args].map(guestValue), thread);
    /**
     * @param {number} pointer @param {number} slot @param {(number | bigint)[]} args
     * @param {unknown} thread
     */
    const callGuarded = (pointer, slot, args, thread)=>(host.guardedCall ?? host.call)(
        guest.method(pointer, slot), [pointer, ...args].map(guestValue), thread);

    /**
     * QueryInterface on a guest object, the IID and the answer in task memory
     * for the length of the call.
     *
     * @param {number} pointer @param {string} iid @param {unknown} thread
     * @returns {Promise<{ hr: number, pointer: number }>}
     */
    const queryGuest = async(pointer, iid, thread)=>{
        const block = host.heap.allocate(POINTER + GUID_BYTES);
        if (block === 0)
        {
            return { hr: E_OUTOFMEMORY, pointer: 0 };
        }
        guest.setPtr(block, 0);
        guest.setGuid(block + POINTER, iid);
        const hr = (await callSlot(pointer, SLOT_QUERY_INTERFACE, [block + POINTER, block],
            thread)) | 0;
        const found = guest.ptr(block);
        host.heap.free(block);
        return { hr, pointer: hr < 0 ? 0 : found };
    };

    /**
     * An exported object: its identity, the interfaces of it the stub holds a
     * reference on, the counts the other processes hold, and the apartment
     * its calls run in.
     *
     * @typedef {Object} Exported
     * @property {number} id
     * @property {number} unknown
     * @property {Map<string, number>} interfaces
     * @property {Map<string, number>} stubs  The MIDL stubs its calls go through.
     * @property {number} refs
     * @property {unknown} thread
     * @property {boolean} [borrowed]
     *     A registered class object: the registration's count is the one
     *     CoRegisterClassObject took, and nothing is released for it here.
     */

    /** @type {Map<number, Exported>} */
    const exported = new Map();
    /** @type {Map<number, number>} */
    const byIdentity = new Map();
    let nextObject = 1;

    /**
     * @typedef {Object} Apartment
     * @property {{ message: any, resolve: (reply: any) => void, since: number }[]} queue
     * @property {number} window
     * @property {Promise<number> | null} making
     * @property {number} outgoing  Calls this thread is waiting on.
     * @property {(() => void) | null} waiting
     * @property {Set<(reply: any) => void>} running  Answers owed for calls under way.
     * @property {Set<{ what: string, queuedFor: number, since: number }>} runs
     *     The same calls, what each is, for `diagnostics`.
     */

    /** @type {Map<unknown, Apartment>} */
    const apartments = new Map();
    /**
     * Calls this process sent and has no answer to yet, for `diagnostics`: a
     * caller stuck on another process names the process and the call here.
     *
     * @type {Set<{ target: number, what: string, since: number }>}
     */
    const inFlight = new Set();
    /**
     * What a thread making a call is doing before it sends it, for
     * `diagnostics`: marshaling, and within it the step it waits on -- its
     * apartment's window being made, or a method of the interface it exports
     * running in the guest. A call stuck there has sent nothing and waits on
     * nothing another process holds.
     *
     * @type {Map<unknown, { what: string, since: number }>}
     */
    const stages = new Map();
    /**
     * Notes `what` as the step `thread` is on until `pending` settles, then
     * the step it was on before.
     *
     * @template T
     * @param {unknown} thread @param {string} what @param {Promise<T> | T} pending
     * @returns {Promise<T>}
     */
    const during = async(thread, what, pending)=>{
        const before = stages.get(thread);
        stages.set(thread, { what, since: Date.now() });
        try
        {
            return await pending;
        }
        finally
        {
            if (before)
            {
                stages.set(thread, before);
            }
            else
            {
                stages.delete(thread);
            }
        }
    };
    /** @param {unknown} thread */
    const threadName = thread=>String(/** @type {any} */ (thread)?.name
        ?? /** @type {any} */ (thread)?.id ?? 'thread');
    /** @param {any} message */
    const callName = message=>(message?.kind === 'call' || message?.kind === 'ndr'
        ? `${message.kind} ${message.iid ?? ''} #${message.slot ?? message.method ?? ''}`
        : String(message?.kind ?? '?'));
    /** The multithreaded apartment's calls, which its worker runs. */
    const MTA_CALLS = Symbol('multithreaded apartment');
    /** @type {boolean | null} Null until the first call for the apartment. */
    let workerStarted = null;
    /**
     * Whether a call for an object `thread` exported runs on the worker:
     * only where threads have apartments and something can start one.
     *
     * @param {unknown} thread
     */
    const servedByWorker = thread=>host.worker !== undefined && host.apartmentOf !== undefined
        && host.apartmentOf(thread) !== thread;
    /** @param {unknown} thread @returns {Apartment} */
    const apartment = thread=>{
        let found = apartments.get(thread);
        if (!found)
        {
            found = { queue: [], window: 0, making: null, outgoing: 0, waiting: null,
                running: new Set(), runs: new Set() };
            apartments.set(thread, found);
        }
        return found;
    };

    /**
     * The apartment's hidden window, made on its own thread the first time
     * something of it is exported.
     *
     * @param {unknown} thread
     */
    const ensureWindow = async thread=>{
        const home = apartment(thread);
        // The multithreaded apartment has no window: its calls are the
        // worker's (`enqueue`), as COM's RPC threads serve it. One made as a
        // thread of it ran its creation's messages on that thread wherever it
        // was - in a Sleep inside a call it served.
        if (home.window !== 0 || !host.apartmentWindow || servedByWorker(thread) && startWorker())
        {
            return;
        }
        // Made as `thread`'s: this runs past the awaits of a call being
        // marshaled, where the thread the bridge has on the processor is
        // another's, and a window made as that one's was sent its creation's
        // messages across threads to one waiting in no message loop (ngen's
        // BindToRuntimeWorker, never sent).
        home.making ??= Promise.resolve(host.apartmentWindow.create(message=>{
            if (message !== WM_OLE_CALL)
            {
                return 0;
            }
            return drain(host.callerThread()).then(()=>0);
        }, thread));
        home.window = (await home.making) >>> 0;
    };

    /**
     * Runs every call waiting for an apartment, on `thread`: its own, or the
     * worker's for the multithreaded one.
     *
     * @param {unknown} thread @param {Apartment} [home]
     */
    const drain = async(thread, home = apartment(thread))=>{
        while (home.queue.length > 0)
        {
            const item = /** @type {{ message: any, resolve: (reply: any) => void, since: number }} */ (
                home.queue.shift());
            let reply;
            home.running.add(item.resolve);
            const run = { what: callName(item.message), queuedFor: Date.now() - item.since,
                since: Date.now() };
            home.runs.add(run);
            try
            {
                reply = await execute(item.message, thread);
            }
            catch (e){
                report(`a call failed in its server: ${e instanceof Error ? e.message : e}`);
                reply = { hr: RPC_E_SERVERFAULT };
            }
            home.running.delete(item.resolve);
            home.runs.delete(run);
            item.resolve(reply);
        }
    };

    /**
     * The multithreaded apartment's worker, started with its first call: it
     * runs what is queued, then waits for the next. False when no thread
     * could be started, and the exporting thread's window is used instead.
     *
     * @returns {boolean}
     */
    const startWorker = ()=>{
        if (workerStarted !== null)
        {
            return workerStarted;
        }
        const home = apartment(MTA_CALLS);
        workerStarted = host.worker?.(async thread=>{
            for (;;)
            {
                await drain(thread, home);
                // Looked at and armed in one step: a call queued while the
                // drain was finishing is not left for a wake nobody sends.
                if (home.queue.length > 0)
                {
                    continue;
                }
                await new Promise(resolve=>{
                    home.waiting = ()=>{
                        home.waiting = null;
                        resolve(null);
                    };
                });
            }
        }) === true;
        return workerStarted;
    };

    /**
     * Hands a call to the apartment it belongs to.
     *
     * @param {unknown} thread @param {any} message
     * @returns {Promise<any>}
     */
    const enqueue = (thread, message)=>new Promise(resolve=>{
        const shared = servedByWorker(thread) && startWorker();
        const home = apartment(shared ? MTA_CALLS : thread);
        home.queue.push({ message, resolve, since: Date.now() });
        if (shared)
        {
            home.waiting?.();
        }
        else
        {
            wake(home);
        }
    });

    /**
     * Has an apartment's own thread run what is queued for it: woken where
     * it waits in COM's modal loop, sent its window's message where it is
     * idle; while it waits on a call of its own and is between looks, its
     * modal loop finds the queue at the next one (`awaitServing`).
     *
     * @param {Apartment} home
     */
    const wake = home=>{
        if (home.waiting)
        {
            home.waiting();
        }
        else if (home.outgoing === 0 && home.window !== 0)
        {
            host.apartmentWindow?.post(home.window, WM_OLE_CALL);
        }
        else if (home.outgoing === 0)
        {
            report('a call arrived for an apartment with no window to deliver it through');
            for (const item of home.queue.splice(0))
            {
                item.resolve({ hr: RPC_E_DISCONNECTED });
            }
        }
    };

    /**
     * A BSTR's text, read where it lies, and the BSTR given back.
     *
     * @param {number} bstr @returns {string | null}
     */
    const takeBstr = bstr=>{
        if (bstr === 0)
        {
            return null;
        }
        const length = Math.min(guest.u32(bstr - 4), 1 << 20);
        const text = guest.text(bstr, true, length & ~1, true);
        host.bstr.free(bstr);
        return text;
    };

    /**
     * The error information the thread holds, taken off it and read as
     * values: what a call's reply carries back to the process that made it,
     * where an IErrorInfo pointer of this one would mean nothing. Null when
     * the thread holds none.
     *
     * @param {unknown} thread
     * @returns {Promise<{ guid: string, source: string | null, description: string | null,
     *     helpFile: string | null, helpContext: number } | null>}
     */
    const takeErrorInfo = async thread=>{
        const pointer = host.errors?.take(thread) ?? 0;
        if (pointer === 0)
        {
            return null;
        }
        const block = host.heap.allocate(GUID_BYTES + POINTER);
        if (block === 0)
        {
            await callSlot(pointer, SLOT_RELEASE, [], thread);
            return null;
        }
        guest.fill(block, 0, GUID_BYTES + POINTER);
        await callSlot(pointer, SLOT_ERROR_GET_GUID, [block], thread);
        const guid = guest.guid(block);
        /** @param {number} slot */
        const text = async slot=>{
            guest.setPtr(block + GUID_BYTES, 0);
            const hr = (await callSlot(pointer, slot, [block + GUID_BYTES], thread)) | 0;
            return hr < 0 ? null : takeBstr(guest.ptr(block + GUID_BYTES));
        };
        const source = await text(SLOT_ERROR_GET_SOURCE);
        const description = await text(SLOT_ERROR_GET_DESCRIPTION);
        const helpFile = await text(SLOT_ERROR_GET_HELP_FILE);
        guest.set32(block + GUID_BYTES, 0);
        await callSlot(pointer, SLOT_ERROR_GET_HELP_CONTEXT, [block + GUID_BYTES], thread);
        const helpContext = guest.u32(block + GUID_BYTES);
        host.heap.free(block);
        await callSlot(pointer, SLOT_RELEASE, [], thread);
        return { guid, source, description, helpFile, helpContext };
    };

    /**
     * Error information another process's call carried back, made an object
     * of this process's and set on the thread, as GetErrorInfo reads it.
     *
     * @param {{ guid: string, source: string | null, description: string | null,
     *     helpFile: string | null, helpContext: number }} values
     * @param {unknown} thread
     */
    const giveErrorInfo = async(values, thread)=>{
        if (!host.errors)
        {
            return;
        }
        const strings = [values.source, values.description, values.helpFile]
            .map(value=>(value ?? ''));
        const size = POINTER + GUID_BYTES
            + strings.reduce((sum, value)=>sum + (value.length + 1) * 2, 0);
        const block = host.heap.allocate(size);
        if (block === 0)
        {
            return;
        }
        guest.setPtr(block, 0);
        if ((host.errors.create(block) | 0) < 0 || guest.ptr(block) === 0)
        {
            host.heap.free(block);
            return;
        }
        const creator = guest.ptr(block);
        guest.setGuid(block + POINTER, values.guid);
        await callSlot(creator, SLOT_ERROR_SET_GUID, [block + POINTER], thread);
        let at = block + POINTER + GUID_BYTES;
        for (const [index, value] of strings.entries())
        {
            const written = guest.writeWide(at, value);
            await callSlot(creator, SLOT_ERROR_SET_SOURCE + index, [at], thread);
            at += (written + 1) * 2;
        }
        await callSlot(creator, SLOT_ERROR_SET_HELP_CONTEXT, [values.helpContext >>> 0], thread);
        const asked = await queryGuest(creator, IID_IERRORINFO, thread);
        await callSlot(creator, SLOT_RELEASE, [], thread);
        host.heap.free(block);
        // The thread's slot holds the reference the query took.
        if (asked.pointer !== 0)
        {
            host.errors.set(asked.pointer, thread);
        }
    };

    /**
     * Waits on `pending` for `thread`, running the calls that arrive for its
     * apartment meanwhile: COM's modal loop.
     *
     * @param {unknown} thread @param {Promise<any>} pending
     * @returns {Promise<any>}
     */
    const awaitServing = async(thread, pending)=>{
        const home = apartment(thread);
        home.outgoing++;
        let answered = false;
        let failed = false;
        /** @type {any} */
        let result;
        /** @type {(() => void) | null} */
        let resume = null;
        /** @type {boolean} */
        let news;
        const signal = ()=>{
            const done = resume;
            resume = null;
            if (home.waiting === signal)
            {
                home.waiting = null;
            }
            done?.();
        };
        // Subscribe before pumping. A message can arrive while a guest
        // window procedure is suspended, before resume has been installed.
        const unlisten = host.whenModal?.(thread, ()=>{
            news = true;
            signal();
        });
        // One subscription for the entire call. Racing the same promise on
        // every paint kept each turn's handlers until the remote reply.
        pending.then(value=>{
            result = value;
            answered = true;
            signal();
        }, error=>{
            result = error;
            failed = true;
            answered = true;
            signal();
        });
        try
        {
            for (;;)
            {
                if (answered)
                {
                    break;
                }
                if (home.queue.length > 0)
                {
                    await drain(thread);
                    continue;
                }
                // The thread's windows go on painting while it waits, and what
                // other threads sent it is answered, as COM's modal loop does:
                // a dialog whose program calls into another apartment for a
                // whole file copy is drawn meanwhile.
                news = false;
                if (host.modalPump)
                {
                    await host.modalPump(thread);
                }
                if (!answered && !news && home.queue.length === 0)
                {
                    await /** @type {Promise<void>} */ (new Promise(resolve=>{
                        resume = resolve;
                        home.waiting = signal;
                    }));
                }
            }
            if (failed)
            {
                throw result;
            }
            return result;
        }
        finally
        {
            unlisten?.();
            signal();
            home.outgoing--;
            // A call that came in as the answer did was queued for this loop,
            // which has ended without running it: it is the idle apartment's
            // now. Left in the queue it was never run, and its caller waited
            // for good (ngen's BindToRuntimeWorker into mscorsvw.exe).
            if (home.queue.length > 0)
            {
                wake(home);
            }
        }
    };

    /**
     * Sends a message to another process and waits for its answer, running
     * the calls that arrive for this thread meanwhile.
     *
     * @param {unknown} thread @param {number} target @param {any} message
     * @returns {Promise<any>}
     */
    const outgoing = async(thread, target, message)=>{
        const value = await awaitServing(thread, send(target, message));
        // What the server said of its failure is this thread's to read with
        // GetErrorInfo now, as the channel hands it.
        if (value?.errorInfo)
        {
            await giveErrorInfo(value.errorInfo, thread);
        }
        return value;
    };

    /**
     * @param {number} target @param {any} message
     * @returns {Promise<any>}
     */
    const send = async(target, message)=>{
        const endpoint = host.table.endpoint(target);
        if (!endpoint?.alive)
        {
            return { hr: RPC_E_DISCONNECTED, disconnected: true };
        }
        const sent = { target, what: callName(message), since: Date.now() };
        inFlight.add(sent);
        try
        {
            return await endpoint.deliver(message);
        }
        finally
        {
            inFlight.delete(sent);
        }
    };

    /**
     * The side of a call this process's memory is: what the marshaler needs
     * of it, with interfaces crossing on `thread`.
     *
     * @param {unknown} thread
     * @returns {import('../oleaut32/marshal.js').MarshalSide}
     */
    const sideOn = thread=>({
        guest,
        allocate: bytes=>host.heap.allocate(bytes),
        free: address=>{
            host.heap.free(address);
        },
        allocateBstr: bytes=>host.bstr.allocate(bytes),
        freeBstr: bstr=>{
            host.bstr.free(bstr);
        },
        createSafeArray: (vt, bounds)=>host.safeArray?.create(vt, bounds) ?? 0,
        destroySafeArray: array=>host.safeArray?.destroy(array),
        exportInterface: (pointer, iid, transfer)=>exportInterface(pointer, iid, transfer, thread),
        importInterface: (reference, iid)=>importInterface(reference, iid, thread),
        releaseInterface: pointer=>callSlot(pointer, SLOT_RELEASE, [], thread),
        releaseReference: reference=>releaseReference(reference, thread),
    });

    /**
     * An interface pointer of this process, as a reference another process can
     * hold. One of our proxies is passed through as the reference it stands
     * for; anything else is entered in the table.
     *
     * @param {number} pointer @param {string} iid @param {boolean} transfer
     * @param {unknown} thread
     * @returns {Promise<Reference>}
     */
    const exportInterface = async(pointer, iid, transfer, thread)=>{
        const proxy = proxyAt.get(wholeAddress(pointer));
        if (proxy)
        {
            await send(proxy.endpoint, { kind: 'addref', object: proxy.object });
            if (transfer)
            {
                await releaseProxy(proxy, thread);
            }
            return { endpoint: proxy.endpoint, object: proxy.object };
        }
        await during(thread, 'apartment window', ensureWindow(thread));
        const identity = await during(thread, 'QueryInterface(IUnknown) in the guest',
            queryGuest(pointer, IID_IUNKNOWN, thread));
        const unknown = identity.hr < 0 ? wholeAddress(pointer) : identity.pointer;
        let entry = exported.get(byIdentity.get(unknown) ?? 0);
        if (!entry)
        {
            entry = { id: nextObject++, unknown, interfaces: new Map(), stubs: new Map(), refs: 0,
                thread };
            exported.set(entry.id, entry);
            byIdentity.set(unknown, entry.id);
        }
        else if (identity.hr >= 0)
        {
            await during(thread, 'Release in the guest',
                callSlot(unknown, SLOT_RELEASE, [], thread));
        }
        if (identity.hr < 0)
        {
            await during(thread, 'AddRef in the guest',
                callSlot(unknown, SLOT_ADD_REF, [], thread));
        }
        if (!entry.interfaces.has(iid))
        {
            entry.interfaces.set(iid, wholeAddress(pointer));
            if (!transfer)
            {
                await callSlot(pointer, SLOT_ADD_REF, [], thread);
            }
        }
        else if (transfer)
        {
            await callSlot(pointer, SLOT_RELEASE, [], thread);
        }
        entry.refs++;
        return { endpoint: endpointId, object: entry.id };
    };

    /**
     * Gives back the reference a reference carries, unused: what
     * CoReleaseMarshalData does with a packet nobody unmarshaled.
     *
     * @param {Reference} reference @param {unknown} [thread]
     */
    async function releaseReference(reference, thread = host.callerThread()){
        if (reference.endpoint !== endpointId)
        {
            await awaitServing(thread, send(reference.endpoint,
                { kind: 'release', object: reference.object, count: 1 }));
            return S_OK;
        }
        const entry = exported.get(reference.object);
        if (!entry)
        {
            return RPC_E_INVALID_OBJREF;
        }
        await dropExported(entry, 1, thread);
        return S_OK;
    }

    /**
     * Gives back remote counts on an exported object, and the object itself
     * with the last of them.
     *
     * @param {Exported} entry @param {number} count @param {unknown} thread
     */
    const dropExported = async(entry, count, thread)=>{
        entry.refs -= count;
        if (entry.refs > 0 || !exported.has(entry.id))
        {
            return;
        }
        exported.delete(entry.id);
        if (entry.borrowed)
        {
            return;
        }
        byIdentity.delete(entry.unknown);
        // A stub holds the object too, and is the DLL's to release.
        for (const stub of entry.stubs.values())
        {
            await callSlot(stub, SLOT_DISCONNECT, [], thread);
            await callSlot(stub, SLOT_RELEASE, [], thread);
        }
        entry.stubs.clear();
        for (const pointer of entry.interfaces.values())
        {
            await callSlot(pointer, SLOT_RELEASE, [], thread);
        }
        await callSlot(entry.unknown, SLOT_RELEASE, [], thread);
    };

    /**
     * The exported entry of the object a pointer is an interface of, if it is
     * exported: found by its identity, as COM finds a stub manager.
     *
     * @param {number} pointer @param {unknown} thread
     * @returns {Promise<Exported | null>}
     */
    const exportedFor = async(pointer, thread)=>{
        const identity = await queryGuest(pointer, IID_IUNKNOWN, thread);
        const unknown = identity.hr < 0 ? pointer : identity.pointer;
        if (identity.hr >= 0)
        {
            await callSlot(unknown, SLOT_RELEASE, [], thread);
        }
        return exported.get(byIdentity.get(unknown) ?? 0) ?? null;
    };

    /**
     * @typedef {Object} Proxy
     * @property {number} endpoint
     * @property {number} object
     * @property {number} local     References the program holds.
     * @property {number} remote    Counts held on the exporter.
     * @property {Map<string, any>} records
     * @property {string} [key]  Where the proxy table keeps it.
     * @property {Map<string, { pointer: number, buffer: number }>} midl
     *           The interfaces a proxy/stub DLL's proxy stands for: its
     *           interface pointer, and the IRpcProxyBuffer that owns it.
     * @property {boolean} destroyed
     */

    /** @type {Map<string, Proxy>} */
    const proxies = new Map();
    /** A number for each apartment a proxy of this process's own objects is in. */
    const apartmentKeys = new Map();
    /** @param {unknown} apartmentOfThread */
    const apartmentKey = apartmentOfThread=>{
        if (!apartmentKeys.has(apartmentOfThread))
        {
            apartmentKeys.set(apartmentOfThread, apartmentKeys.size + 1);
        }
        return apartmentKeys.get(apartmentOfThread);
    };
    /** @type {Map<number, Proxy>} */
    const proxyAt = new Map();

    /**
     * The vtable methods of a proxy for one interface, made once per
     * interface: the table they are published through is shared by every
     * proxy of it.
     *
     * @type {Map<string, any[]>}
     */
    const tables = new Map();

    /**
     * @param {string} iid
     * @param {import('../oleaut32/marshal.js').InterfaceDescription} description
     */
    const methodsFor = (iid, description)=>{
        const existing = tables.get(iid);
        if (existing)
        {
            return existing;
        }
        /** @type {any[]} */
        const methods = [
            { sig: 'HRESULT QueryInterface(REFIID riid, void **ppvObject)',
                name: 'QueryInterface',
                invoke: (/** @type {Proxy} */ proxy, /** @type {number[]} */ [riid, out])=>
                    queryProxy(proxy, riid, out) },
            { sig: 'ULONG AddRef(void)',
                name: 'AddRef',
                invoke: (/** @type {Proxy} */ proxy)=>++proxy.local },
            { sig: 'ULONG Release(void)',
                name: 'Release',
                invoke: (/** @type {Proxy} */ proxy)=>releaseProxy(proxy, host.callerThread()) },
        ];
        for (let slot = 3; slot < description.methods.length; slot++)
        {
            const method = description.methods[slot];
            if (!method)
            {
                methods.push({ name: `slot ${slot}`, argBytes: 4, invoke: ()=>E_NOTIMPL });
                continue;
            }
            methods.push({ name: method.name, argBytes: argumentBytes(method, width),
                ...argumentSlots(method, width),
                invoke: (/** @type {Proxy} */ proxy, /** @type {number[]} */ args)=>
                    callProxy(proxy, iid, description.name, method, [...args]) });
        }
        tables.set(iid, methods);
        return methods;
    };

    /**
     * Gives a proxy the interface: a record whose methods the type library
     * describes, or else a proxy the interface's proxy/stub DLL makes.
     *
     * @param {Proxy} proxy @param {string} iid @param {unknown} thread
     * @returns {Promise<boolean>}
     */
    const describeFor = async(proxy, iid, thread)=>{
        if (proxy.records.has(iid) || proxy.midl.has(iid))
        {
            return true;
        }
        const description = await catalog.describe(iid);
        if (description)
        {
            proxy.records.set(iid, Object.freeze({ object: proxy, id: iid,
                methods: methodsFor(iid, description) }));
            return true;
        }
        if (await midlProxy(proxy, iid, thread))
        {
            return true;
        }
        report(`no proxy for interface ${iid}: neither a type library nor a proxy/stub DLL`
            + ' is registered for it');
        return false;
    };

    /**
     * A proxy the interface's proxy/stub DLL makes, aggregated on this proxy
     * manager and connected to a channel to the exporter. Its methods are the
     * DLL's code, which marshals into the channel's buffer.
     *
     * @param {Proxy} proxy @param {string} iid @param {unknown} thread
     * @returns {Promise<boolean>}
     */
    const midlProxy = async(proxy, iid, thread)=>{
        const factory = await host.proxyStub?.factory(iid, thread) ?? 0;
        if (factory === 0 || !await describeFor(proxy, IID_IUNKNOWN, thread))
        {
            return false;
        }
        const outer = host.vtables.publish(proxy, IID_IUNKNOWN);
        // The proxy buffer's and the interface's out-pointers, then the IID.
        const block = outer === 0 ? 0 : host.heap.allocate(2 * POINTER + GUID_BYTES);
        if (block === 0)
        {
            return false;
        }
        proxyAt.set(outer, proxy);
        guest.setPtr(block, 0);
        guest.setPtr(block + POINTER, 0);
        guest.setGuid(block + 2 * POINTER, iid);
        const hr = (await callSlot(factory, SLOT_CREATE_PROXY,
            [outer, block + 2 * POINTER, block, block + POINTER], thread)) | 0;
        const buffer = guest.ptr(block);
        const pointer = guest.ptr(block + POINTER);
        host.heap.free(block);
        if (hr < 0 || buffer === 0 || pointer === 0)
        {
            report(`the proxy/stub DLL of ${iid} made no proxy: 0x${(hr >>> 0).toString(16)}`);
            return false;
        }
        // The interface came with a reference counted on this manager, which
        // holds its own interfaces without one.
        proxy.local--;
        const channel = makeChannel({ proxy, iid });
        const connected = channel.pointer === 0 ? E_OUTOFMEMORY
            : (await callSlot(buffer, SLOT_CONNECT, [channel.pointer], thread)) | 0;
        // The proxy holds the channel now, or nothing does.
        channel.release();
        if (connected < 0)
        {
            await callSlot(buffer, SLOT_RELEASE, [], thread);
            report(`the proxy of ${iid} did not connect: 0x${(connected >>> 0).toString(16)}`);
            return false;
        }
        proxy.midl.set(iid, { pointer, buffer });
        proxyAt.set(pointer, proxy);
        return true;
    };

    /**
     * The pointer a proxy is known by for one interface.
     *
     * @param {Proxy} proxy @param {string} iid
     */
    const pointerFor = (proxy, iid)=>
        proxy.midl.get(iid)?.pointer ?? (host.vtables.publish(proxy, iid));

    /**
     * Where a channel's call goes: to a proxy's exporter, for the channel a
     * proxy sends through; nowhere, for the one a stub answers through.
     *
     * @typedef {{ proxy: Proxy, iid: string } | null} ChannelSide
     */

    /**
     * IRpcChannelBuffer's methods, shared by every channel of this process:
     * each finds where it goes from the channel it was called through.
     */
    const channelMethods = Object.freeze([
        ...IUNKNOWN_METHODS,
        {
            sig: 'HRESULT GetBuffer(RPCOLEMESSAGE *pMessage, REFIID riid)',
            name: 'GetBuffer',
            /** HRESULT GetBuffer(RPCOLEMESSAGE *pMessage, REFIID riid) */
            invoke: (/** @type {any} */ _channel, /** @type {number[]} */ [message])=>{
                const buffer = host.heap.allocate(
                    Math.max(guest.u32(message + MESSAGE.BUFFER_LENGTH), 8));
                if (buffer === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.setPtr(message + MESSAGE.BUFFER, buffer);
                guest.set32(message + MESSAGE.DATA_REPRESENTATION, NDR_LOCAL_DATA_REPRESENTATION);
                return S_OK;
            },
        },
        {
            sig: 'HRESULT SendReceive(RPCOLEMESSAGE *pMessage, ULONG *pStatus)',
            name: 'SendReceive',
            /** HRESULT SendReceive(RPCOLEMESSAGE *pMessage, ULONG *pStatus) */
            invoke: (/** @type {{ side: ChannelSide }} */ channel,
                /** @type {number[]} */ [message, status])=>channel.side
                ? sendReceive(channel.side, message, status)
                : E_NOTIMPL,
        },
        {
            sig: 'HRESULT FreeBuffer(RPCOLEMESSAGE *pMessage)',
            name: 'FreeBuffer',
            /** HRESULT FreeBuffer(RPCOLEMESSAGE *pMessage) */
            invoke: (/** @type {any} */ _channel, /** @type {number[]} */ [message])=>{
                const buffer = guest.ptr(message + MESSAGE.BUFFER);
                if (buffer !== 0)
                {
                    host.heap.free(buffer);
                    guest.setPtr(message + MESSAGE.BUFFER, 0);
                }
                return S_OK;
            },
        },
        {
            sig: 'HRESULT GetDestCtx(DWORD *pdwDestContext, void **ppvDestContext)',
            name: 'GetDestCtx',
            /** HRESULT GetDestCtx(DWORD *pdwDestContext, void **ppvDestContext) */
            invoke: (/** @type {any} */ _channel, /** @type {number[]} */ [context, pointer])=>{
                if (context !== 0)
                {
                    guest.set32(context, MSHCTX_LOCAL);
                }
                if (pointer !== 0)
                {
                    guest.setPtr(pointer, 0);
                }
                return S_OK;
            },
        },
        {
            sig: 'HRESULT IsConnected(void)',
            name: 'IsConnected',
            /** HRESULT IsConnected(void) */
            invoke: (/** @type {{ side: ChannelSide }} */ channel)=>{
                const side = channel.side;
                return side && !side.proxy.destroyed
                    && host.table.endpoint(side.proxy.endpoint)?.alive ? S_OK : 1;
            },
        },
    ]);

    /**
     * An IRpcChannelBuffer in guest memory, made with one reference.
     *
     * @param {ChannelSide} side
     */
    const makeChannel = side=>{
        let refs = 1;
        const channel = {
            side,
            destroyed: false,
            /** @param {string} id */
            interfaceFor: id=>[IID_IUNKNOWN, IID_IRPCCHANNELBUFFER].includes(id) ? record : null,
            addRef: ()=>++refs,
            release: ()=>{
                refs = Math.max(refs - 1, 0);
                channel.destroyed = refs === 0;
                return refs;
            },
            pointer: 0,
        };
        const record = Object.freeze({ object: channel, id: IID_IRPCCHANNELBUFFER,
            methods: channelMethods });
        channel.pointer = host.vtables.publish(channel, IID_IRPCCHANNELBUFFER);
        return channel;
    };

    /**
     * A proxy's call: the bytes its code marshaled go to the exporter, and
     * the bytes the stub there marshaled come back in their place.
     *
     * @param {{ proxy: Proxy, iid: string }} side
     * @param {number} message @param {number} status
     */
    const sendReceive = async({ proxy, iid }, message, status)=>{
        const thread = host.callerThread();
        if (proxy.destroyed)
        {
            return RPC_E_DISCONNECTED;
        }
        const request = guest.ptr(message + MESSAGE.BUFFER);
        // A copy: the request crosses to another apartment and waits there.
        const bytes = guest.snapshot(request, guest.u32(message + MESSAGE.BUFFER_LENGTH));
        const reply = await outgoing(thread, proxy.endpoint, { kind: 'ndr', object: proxy.object,
            iid, method: guest.u32(message + MESSAGE.METHOD), bytes });
        if (reply.disconnected)
        {
            return RPC_E_DISCONNECTED;
        }
        if ((reply.hr | 0) < 0)
        {
            return reply.hr | 0;
        }
        /** @type {Uint8Array} */
        const answer = reply.bytes ?? new Uint8Array(0);
        const buffer = host.heap.allocate(Math.max(answer.length, 8));
        if (buffer === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.setBytes(buffer, answer);
        host.heap.free(request);
        guest.setPtr(message + MESSAGE.BUFFER, buffer);
        guest.set32(message + MESSAGE.BUFFER_LENGTH, answer.length);
        guest.set32(message + MESSAGE.DATA_REPRESENTATION, NDR_LOCAL_DATA_REPRESENTATION);
        if (status !== 0)
        {
            guest.set32(status, 0);
        }
        return S_OK;
    };

    /** @type {ReturnType<typeof makeChannel> | null} */
    let stubChannel = null;

    /**
     * The stub a proxy/stub DLL makes for an exported object's interface,
     * made the first time a call for it arrives.
     *
     * @param {Exported} entry @param {string} iid @param {unknown} thread
     */
    const stubFor = async(entry, iid, thread)=>{
        const known = entry.stubs.get(iid);
        if (known !== undefined)
        {
            return known;
        }
        const factory = await host.proxyStub?.factory(iid, thread) ?? 0;
        const block = factory === 0 ? 0 : host.heap.allocate(POINTER + GUID_BYTES);
        if (block === 0)
        {
            return 0;
        }
        guest.setPtr(block, 0);
        guest.setGuid(block + POINTER, iid);
        const hr = (await callSlot(factory, SLOT_CREATE_STUB,
            [block + POINTER, entry.unknown, block], thread)) | 0;
        const stub = guest.ptr(block);
        host.heap.free(block);
        if (hr < 0 || stub === 0)
        {
            report(`the proxy/stub DLL of ${iid} made no stub: 0x${(hr >>> 0).toString(16)}`);
            return 0;
        }
        entry.stubs.set(iid, stub);
        return stub;
    };

    /**
     * A call a proxy/stub DLL's proxy sent: its bytes put in an RPCOLEMESSAGE
     * here, the DLL's stub invoked on them, and what the stub marshaled
     * through the channel's GetBuffer sent back.
     *
     * @param {Exported} entry @param {any} message @param {unknown} thread
     */
    const invokeStub = async(entry, message, thread)=>{
        const stub = await stubFor(entry, message.iid, thread);
        if (stub === 0)
        {
            return { hr: E_NOINTERFACE };
        }
        stubChannel ??= makeChannel(null);
        /** @type {Uint8Array} */
        const bytes = message.bytes;
        const rpc = host.heap.allocate(MESSAGE.SIZE);
        const request = host.heap.allocate(Math.max(bytes.length, 8));
        if (rpc === 0 || request === 0 || stubChannel.pointer === 0)
        {
            return { hr: E_OUTOFMEMORY };
        }
        guest.fill(rpc, 0, MESSAGE.SIZE);
        guest.setBytes(request, bytes);
        guest.set32(rpc + MESSAGE.DATA_REPRESENTATION, NDR_LOCAL_DATA_REPRESENTATION);
        guest.setPtr(rpc + MESSAGE.BUFFER, request);
        guest.set32(rpc + MESSAGE.BUFFER_LENGTH, bytes.length);
        guest.set32(rpc + MESSAGE.METHOD, message.method);
        const hr = (await callGuarded(stub, SLOT_INVOKE, [rpc, stubChannel.pointer], thread)) | 0;
        // The request stays until the stub is done: what it unmarshaled in
        // place is read from there while the method runs.
        const replied = guest.ptr(rpc + MESSAGE.BUFFER);
        // A copy: the reply outlives its block, given back below.
        const reply = replied !== request && replied !== 0
            ? guest.snapshot(replied, guest.u32(rpc + MESSAGE.BUFFER_LENGTH))
            : new Uint8Array(0);
        if (replied !== request && replied !== 0)
        {
            host.heap.free(replied);
        }
        host.heap.free(request);
        host.heap.free(rpc);
        return hr < 0 ? { hr } : { hr: S_OK, bytes: reply };
    };

    /**
     * @param {number} endpoint @param {number} object
     * @returns {Proxy}
     */
    const makeProxy = (endpoint, object, key = `${endpoint}:${object}`)=>{
        /** @type {Proxy & { interfaceFor: (id: string) => any }} */
        const proxy = {
            endpoint,
            object,
            local: 0,
            remote: 0,
            records: new Map(),
            midl: new Map(),
            destroyed: false,
            interfaceFor: id=>proxy.records.get(formatGuid(
                /** @type {Uint8Array} */ (parseGuid(id) ?? new Uint8Array(16)))) ?? null,
        };
        proxy.key = key;
        proxies.set(key, proxy);
        return proxy;
    };

    /**
     * A pointer of this process for the object a reference names: the object
     * itself when it is ours, a proxy when it is not.
     *
     * @param {Reference} reference @param {string} iid @param {unknown} thread
     * @returns {Promise<number>}
     */
    const importInterface = async(reference, iid, thread)=>{
        const own = reference.endpoint === endpointId;
        const entry = own ? exported.get(reference.object) : null;
        if (own && !entry)
        {
            return 0;
        }
        // An object of this process is itself in its own apartment; from
        // another single-threaded one, it is reached through a proxy and its
        // calls run in its own, on its thread. One of the multithreaded
        // apartment is called directly: COM runs such a call on a thread of
        // its RPC pool, which this process does not have, and the caller's
        // thread is the nearest to it.
        const here = host.apartmentOf?.(thread) ?? null;
        const home = entry ? host.apartmentOf?.(entry.thread) ?? null : null;
        // A type description holds no apartment's state, and within a process
        // is handed over as itself: IDispatch::GetTypeInfo from another
        // apartment (an InstallScript engine's object, asked on its caller's
        // thread) answers the same ITypeInfo.
        if (entry && (home === here || /** @type {any} */ (home)?.multithreaded
            || iid === IID_ITYPEINFO))
        {
            let pointer = entry.interfaces.get(iid) ?? 0;
            if (pointer === 0)
            {
                pointer = (await queryGuest(entry.unknown, iid, thread)).pointer;
            }
            else
            {
                await callSlot(pointer, SLOT_ADD_REF, [], thread);
            }
            await dropExported(entry, 1, thread);
            return pointer;
        }
        const key = own ? `${reference.endpoint}:${reference.object}:${apartmentKey(here)}`
            : `${reference.endpoint}:${reference.object}`;
        const proxy = proxies.get(key) ?? makeProxy(reference.endpoint, reference.object, key);
        proxy.remote++;
        if (!await describeFor(proxy, IID_IUNKNOWN, thread)
            || !await describeFor(proxy, iid, thread))
        {
            if (proxy.local === 0)
            {
                await retire(proxy, thread);
            }
            return 0;
        }
        const pointer = pointerFor(proxy, iid);
        if (pointer === 0)
        {
            return 0;
        }
        proxy.local++;
        proxyAt.set(pointer, proxy);
        return pointer;
    };

    /**
     * QueryInterface through a proxy: an interface it already has is answered
     * here, any other is asked of the real object first.
     *
     * @param {Proxy} proxy @param {number} riid @param {number} out
     */
    const queryProxy = async(proxy, riid, out)=>{
        const thread = host.callerThread();
        if (out === 0)
        {
            return E_POINTER;
        }
        guest.setPtr(out, 0);
        const iid = guest.guid(riid);
        if (!proxy.records.has(iid) && !proxy.midl.has(iid))
        {
            const reply = await outgoing(thread, proxy.endpoint,
                { kind: 'query', object: proxy.object, iid });
            if ((reply.hr | 0) < 0)
            {
                return reply.hr | 0;
            }
            if (!await describeFor(proxy, iid, thread))
            {
                return E_NOINTERFACE;
            }
        }
        const pointer = pointerFor(proxy, iid);
        if (pointer === 0)
        {
            return E_OUTOFMEMORY;
        }
        proxyAt.set(pointer, proxy);
        proxy.local++;
        guest.setPtr(out, pointer);
        return S_OK;
    };

    /** @param {Proxy} proxy @param {unknown} thread */
    const releaseProxy = async(proxy, thread)=>{
        if (proxy.local > 0)
        {
            proxy.local--;
        }
        if (proxy.local > 0)
        {
            return proxy.local;
        }
        await retire(proxy, thread);
        return 0;
    };

    /**
     * A proxy nobody holds: its pointers stop answering, and its counts go
     * back to the exporter. A proxy/stub DLL's proxies are disconnected and
     * released on `thread`; a process that has ended has no thread to do it
     * on and no memory it would matter to.
     *
     * @param {Proxy} proxy @param {unknown} thread
     */
    const retire = async(proxy, thread)=>{
        if (proxy.destroyed)
        {
            return;
        }
        proxy.destroyed = true;
        proxies.delete(proxy.key ?? `${proxy.endpoint}:${proxy.object}`);
        for (const [pointer, owner] of proxyAt)
        {
            if (owner === proxy)
            {
                proxyAt.delete(pointer);
            }
        }
        for (const iid of proxy.records.keys())
        {
            host.vtables.unpublish?.(proxy, iid);
        }
        for (const { buffer } of proxy.midl.values())
        {
            if (thread !== null)
            {
                await callSlot(buffer, SLOT_DISCONNECT, [], thread);
                await callSlot(buffer, SLOT_RELEASE, [], thread);
            }
        }
        proxy.midl.clear();
        if (proxy.remote > 0)
        {
            const count = proxy.remote;
            proxy.remote = 0;
            // A call like any other: the object's release may call back into
            // this apartment -- a destructor telling its caller it is gone --
            // and is answered only if the thread goes on serving meanwhile.
            const released = send(proxy.endpoint, { kind: 'release', object: proxy.object, count });
            await (thread === null ? released : awaitServing(thread, released));
        }
    };

    /**
     * A method called through a proxy: the arguments out, the call made in
     * the exporter's apartment, the [out] values back.
     *
     * @param {Proxy} proxy @param {string} iid @param {string} name
     * @param {import('../oleaut32/marshal.js').MethodDescription} method
     * @param {number[]} args
     */
    const callProxy = async(proxy, iid, name, method, args)=>{
        if (method.unsupported)
        {
            report(`${name}::${method.name} cannot cross to another process:`
                + ` ${method.unsupported}`);
            return E_NOTIMPL;
        }
        const thread = host.callerThread();
        const side = sideOn(thread);
        let request;
        try
        {
            request = await during(thread, `marshaling ${method.name}`,
                marshalRequest(side, method, args));
        }
        catch (e){
            report(`${name}::${method.name}: ${e instanceof Error ? e.message : String(e)}`);
            return E_NOTIMPL;
        }
        const reply = await outgoing(thread, proxy.endpoint,
            { kind: 'call', object: proxy.object, iid, slot: method.slot, request });
        if (reply.disconnected)
        {
            return RPC_E_DISCONNECTED;
        }
        if (reply.reply)
        {
            await unmarshalReply(side, method, args, request, reply.reply);
        }
        return reply.hr | 0;
    };

    /**
     * What a message asks of this process, done on the object's own thread.
     *
     * @param {any} message @param {unknown} thread
     * @returns {Promise<any>}
     */
    const execute = async(message, thread)=>{
        if (message.kind === 'enter')
        {
            return { hr: await message.work(thread) };
        }
        const reply = await executeKind(message, thread);
        if (message.kind === 'call' || message.kind === 'ndr')
        {
            const errorInfo = await takeErrorInfo(thread);
            if (errorInfo)
            {
                return { ...reply, errorInfo };
            }
        }
        return reply;
    };

    /**
     * What each kind of message asks, done.
     *
     * @param {any} message @param {unknown} thread
     * @returns {Promise<any>}
     */
    const executeKind = async(message, thread)=>{
        const entry = exported.get(message.object);
        if (!entry)
        {
            return { hr: RPC_E_DISCONNECTED, disconnected: true };
        }
        switch (message.kind)
        {
            case 'release':
                await dropExported(entry, message.count, thread);
                return { hr: S_OK };
            case 'query': {
                if (entry.interfaces.has(message.iid) || message.iid === IID_IUNKNOWN)
                {
                    return { hr: S_OK };
                }
                const found = await queryGuest(entry.unknown, message.iid, thread);
                if (found.hr >= 0)
                {
                    entry.interfaces.set(message.iid, found.pointer);
                }
                return { hr: found.hr };
            }
            case 'classobject': {
                const found = await queryGuest(entry.unknown, message.iid, thread);
                if (found.hr < 0)
                {
                    return { hr: found.hr };
                }
                return { hr: S_OK,
                    reference: await exportInterface(found.pointer, message.iid, true, thread) };
            }
            case 'activate': {
                const factory = await queryGuest(entry.unknown, IID_ICLASSFACTORY, thread);
                if (factory.hr < 0)
                {
                    return { hr: factory.hr };
                }
                const block = host.heap.allocate(POINTER + GUID_BYTES);
                guest.setPtr(block, 0);
                guest.setGuid(block + POINTER, message.iid);
                const hr = (await callGuarded(factory.pointer, SLOT_CREATE_INSTANCE,
                    [0, block + POINTER, block], thread)) | 0;
                const made = guest.ptr(block);
                host.heap.free(block);
                await callSlot(factory.pointer, SLOT_RELEASE, [], thread);
                if (hr < 0 || made === 0)
                {
                    return { hr: hr < 0 ? hr : E_NOINTERFACE };
                }
                return { hr, reference: await exportInterface(made, message.iid, true, thread) };
            }
            case 'ndr':
                return invokeStub(entry, message, thread);
            case 'call': {
                const pointer = entry.interfaces.get(message.iid)
                    ?? (message.iid === IID_IUNKNOWN ? entry.unknown : 0);
                const description = await catalog.describe(message.iid);
                const method = description?.methods[message.slot];
                if (!pointer || !method)
                {
                    return { hr: E_NOINTERFACE };
                }
                const side = sideOn(thread);
                const call = await unmarshalRequest(side, method, message.request);
                const hr = (await callGuarded(pointer, message.slot, call.words, thread)) | 0;
                return { hr, reply: await marshalReply(side, method, message.request, call) };
            }
            default:
                return { hr: E_NOTIMPL };
        }
    };

    /** @type {Endpoint} */
    const endpoint = {
        process: host.process,
        alive: true,
        deliver(message){
            const entry = exported.get(message.object);
            if (!entry || !endpoint.alive)
            {
                return Promise.resolve({ hr: RPC_E_DISCONNECTED, disconnected: true });
            }
            // Counting needs no guest code, so it needs no apartment either.
            if (message.kind === 'addref')
            {
                entry.refs++;
                return Promise.resolve({ hr: S_OK });
            }
            return enqueue(entry.thread, message);
        },
        async rundown(){
            for (const home of apartments.values())
            {
                // A process that ended in the middle of a call never answers
                // it: the caller is told the server is gone.
                for (const resolve of [...home.queue.splice(0).map(item=>item.resolve),
                    ...home.running])
                {
                    resolve({ hr: RPC_E_DISCONNECTED, disconnected: true });
                }
                home.running.clear();
            }
            for (const proxy of [...proxies.values()])
            {
                await retire(proxy, null);
            }
        },
    };
    const endpointId = host.table.attach(endpoint);

    /** @type {Map<number, number>} this process's registrations, by cookie */
    const registered = new Map();

    return {
        /**
         * Registers a class object for other processes. The table holds one
         * count on it until the registration is revoked.
         *
         * @param {string} clsid @param {number} object @param {number} flags
         * @param {number} cookie
         */
        async registerClass(clsid, object, flags, cookie){
            const thread = host.callerThread();
            await ensureWindow(thread);
            // Not exported as a client's reference is: what an activation
            // hands out is exported then, and goes when that client lets go,
            // so an idle server holds its class object by the registration's
            // one count, as ole_server.c counts it.
            /** @type {Exported} */
            const entry = { id: nextObject++, unknown: wholeAddress(object), interfaces: new Map(),
                stubs: new Map(), refs: 1, thread, borrowed: true };
            exported.set(entry.id, entry);
            registered.set(cookie, entry.id);
            host.table.register({ clsid, endpoint: endpointId, object: entry.id, flags,
                cookie, suspended: (flags & REGCLS_SUSPENDED) !== 0, used: false });
        },

        /** @param {number} cookie */
        async revokeClass(cookie){
            const object = registered.get(cookie);
            if (object === undefined)
            {
                return false;
            }
            registered.delete(cookie);
            host.table.revoke(endpointId, cookie);
            const entry = exported.get(object);
            if (entry)
            {
                await dropExported(entry, 1, host.callerThread());
            }
            return true;
        },

        /** CoResumeClassObjects: this process's suspended registrations become visible. */
        resume: ()=>host.table.resume(endpointId),

        /** CoSuspendClassObjects: this process's registrations stop being handed out. */
        suspend: ()=>host.table.suspend(endpointId),

        /**
         * CoLockObjectExternal: a count on the object held as another
         * process's are, so it stays exported while no process holds it; the
         * last unlock lets it go only when asked to, and otherwise leaves it
         * to the next count given back.
         *
         * @param {number} pointer @param {boolean} lock @param {boolean} lastUnlockReleases
         * @param {unknown} [thread]
         */
        async lockExternal(pointer, lock, lastUnlockReleases, thread = host.callerThread()){
            if (lock)
            {
                await exportInterface(wholeAddress(pointer), IID_IUNKNOWN, false, thread);
                return;
            }
            const entry = await exportedFor(wholeAddress(pointer), thread);
            if (!entry)
            {
                return;
            }
            if (lastUnlockReleases)
            {
                await dropExported(entry, 1, thread);
            }
            else
            {
                entry.refs--;
            }
        },

        /**
         * CoDisconnectObject: every other process's hold on the object goes at
         * once; their proxies answer RPC_E_DISCONNECTED from then on.
         *
         * @param {number} pointer @param {unknown} [thread]
         */
        async disconnect(pointer, thread = host.callerThread()){
            const entry = await exportedFor(wholeAddress(pointer), thread);
            if (entry)
            {
                await dropExported(entry, entry.refs, thread);
            }
        },

        /**
         * Whether `thread` is running a call another process made: what
         * CoGetCallContext answers inside of.
         *
         * @param {unknown} [thread]
         */
        serving: (thread = host.callerThread())=>(apartments.get(thread)?.running.size ?? 0) > 0,

        /**
         * The apartment of `thread` made ready for work other threads hand it:
         * its window made, on that thread, as ole32 makes one when a thread
         * enters a single-threaded apartment.
         *
         * @param {unknown} [thread]
         */
        prepare: (thread = host.callerThread())=>ensureWindow(thread),

        /**
         * Runs `work` in the apartment of `thread`: at once on the caller's
         * own thread, otherwise posted to that apartment as an incoming call
         * is, the caller serving its own apartment until it ran.
         *
         * @param {unknown} thread @param {(thread: unknown) => Promise<number> | number} work
         * @returns {Promise<number>}
         */
        async enter(thread, work){
            const caller = host.callerThread();
            if (thread === caller)
            {
                return work(caller);
            }
            const reply = await awaitServing(caller, enqueue(thread, { kind: 'enter', work }));
            return reply.hr;
        },

        /** Whether a pointer is a proxy of this process's for another's object. @param {number} pointer */
        isProxy: pointer=>proxyAt.has(wholeAddress(pointer)),

        /**
         * An object of a class served by another process: registered already,
         * or started with `command` and waited for.
         *
         * @param {string} clsid @param {string} iid @param {number} out
         * @param {string | { command: string, service: string } | null} command  The
         *        server's command line, or the service that serves it; null for none.
         * @param {'activate' | 'classobject'} kind
         *        An instance, or the class object itself.
         * @returns {Promise<number>}
         */
        async activate(clsid, iid, out, command, kind = 'activate'){
            const thread = host.callerThread();
            let entry = host.table.take(clsid);
            if (!entry)
            {
                if (command === null)
                {
                    return REGDB_E_CLASSNOTREG;
                }
                const request = typeof command === 'string' ? { command, clsid }
                    : { ...command, clsid };
                // A class's LocalService runs once: one StartService started is
                // waited on for its registration rather than started again.
                const launched = 'service' in request && request.service
                    ? host.table.serviceProcess?.(/** @type {any} */ (request), host.process)
                        ?? null
                    : host.table.hooks.launch?.(request, host.process) ?? null;
                if (!launched)
                {
                    report(`the server of ${clsid} (${request.command}) cannot be started here`);
                    return CO_E_SERVER_EXEC_FAILURE;
                }
                if (!await host.table.whenRegistered(clsid, launched.exited))
                {
                    report(`the server of ${clsid} ended without registering it`);
                    return CO_E_SERVER_EXEC_FAILURE;
                }
                entry = host.table.take(clsid);
                if (!entry)
                {
                    return CO_E_SERVER_EXEC_FAILURE;
                }
            }
            const reply = await outgoing(thread, entry.endpoint,
                { kind, object: entry.object, iid });
            if (reply.disconnected)
            {
                return CO_E_SERVER_EXEC_FAILURE;
            }
            if ((reply.hr | 0) < 0)
            {
                return reply.hr | 0;
            }
            const pointer = await importInterface(reply.reference, iid, thread);
            if (pointer === 0)
            {
                return E_NOINTERFACE;
            }
            guest.setPtr(out, pointer);
            return S_OK;
        },

        /**
         * An interface pointer of this process as a reference another process
         * can hold, which carries a reference of its own: what an OBJREF
         * CoMarshalInterface writes stands for.
         *
         * @param {number} pointer @param {string} iid
         * @param {unknown} [thread]  Whose call this is; the caller's by default.
         * @returns {Promise<Reference>}
         */
        exportReference: (pointer, iid, thread = host.callerThread())=>
            exportInterface(wholeAddress(pointer), iid, false, thread),

        /**
         * A reference as a pointer of this process, which takes the reference
         * it carried: what CoUnmarshalInterface answers with. 0 when nothing
         * here can stand for it.
         *
         * @param {Reference} reference @param {string} iid
         * @param {unknown} [thread]
         * @returns {Promise<number>}
         */
        importReference: (reference, iid, thread = host.callerThread())=>
            importInterface(reference, iid, thread),

        /**
         * One more count on what a reference names, for a reference handed on
         * while the holder keeps its own: what the running object table does
         * for each process that asks it for an object.
         *
         * @param {Reference} reference @param {unknown} [thread]
         */
        async addReference(reference, thread = host.callerThread()){
            if (reference.endpoint !== endpointId)
            {
                await send(reference.endpoint, { kind: 'addref', object: reference.object });
                return;
            }
            const entry = exported.get(reference.object);
            if (entry)
            {
                entry.refs++;
            }
            void thread;
        },

        /** This process's endpoint in the run's table. */
        endpoint: ()=>endpointId,

        releaseReference,

        diagnostics: ()=>{
            const queued = [...apartments.values()].flatMap(home=>home.queue);
            return {
                exported: exported.size,
                proxies: proxies.size,
                registered: registered.size,
                // Who keeps whom: a server that does not leave is held through one of
                // its objects by the process whose `holds` names this endpoint and it, or
                // by none, which is a reference nobody gave back.
                endpoint: endpointId,
                heldBy: [...exported.values()].slice(0, LISTED).map(entry=>({ object: entry.id,
                    refs: entry.refs, classObject: entry.borrowed === true,
                    interfaces: [...entry.interfaces.keys()] })),
                holds: [...proxies.values()].slice(0, LISTED).map(proxy=>({
                    endpoint: proxy.endpoint, object: proxy.object, refs: proxy.remote,
                    local: proxy.local, interfaces: [...proxy.records.keys()] })),
                // Calls from other processes not yet run here: one waiting long is
                // a caller stuck on this process.
                queuedCalls: queued.length,
                oldestQueuedMs: queued.length > 0
                    ? Date.now() - Math.min(...queued.map(item=>item.since)) : 0,
                worker: workerStarted,
                // Each apartment that ever had a call: who runs its calls and
                // what it is doing now. A call queued where nothing will run
                // it, or one run for minutes, is the hang read off here.
                apartments: [...apartments.entries()].map(([key, home])=>({
                    apartment: key === MTA_CALLS ? 'mta worker' : threadName(key),
                    window: home.window,
                    outgoing: home.outgoing,
                    looking: home.waiting !== null,
                    queued: home.queue.map(item=>({ what: callName(item.message),
                        forMs: Date.now() - item.since })),
                    running: [...home.runs].map(run=>({ what: run.what,
                        queuedMs: run.queuedFor, forMs: Date.now() - run.since })),
                })),
                // Calls being made and not sent yet, by the step each is on.
                making: [...stages.entries()].map(([thread, stage])=>({
                    thread: threadName(thread), what: stage.what,
                    forMs: Date.now() - stage.since })),
                waitingOn: [...inFlight].map(sent=>({ endpoint: sent.target,
                    alive: host.table.endpoint(sent.target)?.alive ?? false,
                    what: sent.what, forMs: Date.now() - sent.since })),
            };
        },
    };
}
