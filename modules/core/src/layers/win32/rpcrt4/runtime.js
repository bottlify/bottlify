/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * rpcrt4 under a MIDL proxy/stub DLL: the runtime its generated code calls,
 * and the COM objects a DLL built from dlldata.c hands out through it. An
 * `-Os` DLL has code for each method, 32-bit only; an `-Oicf` one, all there
 * is at 64 bits, has format strings (`interpreter.js`), and its proxy
 * vtables' empty entries and its stubs without a dispatch table are ours.
 *
 * The DLL is the program's and its code runs in the guest. What it gets from
 * here is laid out where it looks, because the generated code reads it:
 *
 * - The class factory is the DLL's own CStdPSFactoryBuffer, which
 *   NdrDllGetClassObject fills in -- IPSFactoryBuffer vtable, count, the
 *   ProxyFileInfo list -- and hands out.
 * - A proxy is a CStdProxyBuffer: the IRpcProxyBuffer vtable, then the
 *   pointer to the DLL's proxy vtable, which is the interface pointer a
 *   program is given. From that pointer on the fields are the count, the
 *   outer unknown, the channel and the factory, which is where NdrProxy*
 *   finds the channel and IUnknown_*_Proxy the outer unknown.
 * - A stub is a CStdStubBuffer whose vtable is the DLL's IRpcStubBuffer
 *   vtable (these CStdStubBuffer_* entry points, behind the DLL's thunks),
 *   and whose third word is the server object the generated stubs call.
 *
 * A proxy method's RpcTryExcept and RpcTryFinally are frames on the guest's
 * own exception chain. When a call made here fails -- the channel, an
 * unmarshal, an allocation -- the status is raised on the calling thread as
 * RpcRaiseException raises it, and the generated code's handlers take it.
 * Those calls have usually waited on something by then, so the raise is made
 * from the calling thread's own stack rather than from this handler's.
 */

import { formatGuid } from '../../../system/guid.js';
import { OBJREF_BYTES, decodeObjref } from '../ole32/objref.js';
import { PROXY_PHASE, createNdr } from './ndr.js';
import { RPC_STATUS, RpcException } from './rpc-status.js';
import * as layouts from './layouts.js';
import { createInterpreter } from './interpreter.js';
import { createMessages } from './messages.js';
import {
    factoryClass, readProxyFiles, registerProxyFiles, unregisterProxyFiles,
} from './proxyfile.js';
import { callArgument, wholeAddress } from '../common/pointers.js';
import { partsOf, shapeOf, signed } from '../../../system/signature.js';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_NOINTERFACE = 0x80004002 | 0;
const E_POINTER = 0x80004003 | 0;
const E_FAIL = 0x80004005 | 0;
const E_UNEXPECTED = 0x8000ffff | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const CLASS_E_CLASSNOTAVAILABLE = 0x80040111 | 0;
const CO_E_OBJNOTCONNECTED = 0x800401fd | 0;
const RPC_S_PROCNUM_OUT_OF_RANGE = 1745;

const IID_IUNKNOWN = '{00000000-0000-0000-C000-000000000046}';
const IID_IPSFACTORYBUFFER = '{D5F569D0-593B-101A-B569-08002B2DBF7A}';
const IID_IRPCPROXYBUFFER = '{D5F56A34-593B-101A-B569-08002B2DBF7A}';
const IID_IRPCSTUBBUFFER = '{D5F56AFC-593B-101A-B569-08002B2DBF7A}';

/** IUnknown's slots, and IRpcChannelBuffer's after them. */
const SLOT = Object.freeze({
    QUERY_INTERFACE: 0,
    ADD_REF: 1,
    RELEASE: 2,
    GET_BUFFER: 3,
    SEND_RECEIVE: 4,
    FREE_BUFFER: 5,
});

/** A procedure format's interpreter flag of an object's method. */
const OI_OBJECT = 0x04;

/** The phase a stub starts in. */
const STUB_UNMARSHAL = 0;

/**
 * ole32's side of an interface pointer crossing: an OBJREF made for it, and
 * a pointer made from one.
 *
 * @typedef {Object} ObjrefMarshaler
 * @property {(pointer: number, iid: string, thread: unknown)
 *     => Promise<{ hr: number, objref: Uint8Array | null }>} marshal
 * @property {(objref: Uint8Array, iid: string, thread: unknown)
 *     => Promise<{ hr: number, pointer: number }>} unmarshal
 */

/**
 * @typedef {Object} RuntimeHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate  Task memory, as CoTaskMemAlloc.
 * @property {(address: number) => void} free
 * @property {(entry: number, args: (number | bigint)[], thread: unknown)
 *     => Promise<number> & { high?: number }} call
 *           A stdcall into guest code on `thread`; `high`, once resolved, the
 *           high half of a 64-bit routine's answer.
 * @property {(entry: number, args: (number | bigint)[], thread: unknown) => Promise<number>}
 *     [guardedCall]  The same, answering RPC_E_SERVERFAULT when the routine raises.
 * @property {() => unknown} callerThread  Whose call is being handled.
 * @property {(name: string, fn: Partial<import('../../../system/signature.js').Shape>
 *     & { sig?: string, handler: (args: number[]) => any }) => number} register
 *           A guest address that runs a host routine.
 * @property {(code: number) => any} raise
 *           RaiseException(code, EXCEPTION_NONCONTINUABLE) from a handler that
 *           has not waited on anything.
 * @property {(code: number, thread: unknown) => Promise<any>} raiseLater
 *           The same from one that has: what the handler answers, so that its
 *           thread goes on in the raise.
 * @property {import('./proxyfile.js').ProxyHive} [hive]
 * @property {(module: number) => string | null} [modulePath]
 * @property {() => ObjrefMarshaler | null} [marshaler]
 * @property {(detail: string) => void} [divergence]
 */

/**
 * @param {RuntimeHost} host
 */
export function createRuntime(host){
    const report = (/** @type {string} */ detail)=>host.divergence?.(detail);

    const { guest } = host;
    const { u32, set32: w32, ptr, setPtr, guid: guidAt } = guest;
    const width = /** @type {4 | 8} */ (guest.pointerSize);
    const FACTORY = layouts.FACTORY.at(width);
    const PROXY = layouts.PROXY.at(width);
    const STUB = layouts.STUB.at(width);
    const STUB_VTBL = layouts.STUB_VTBL.at(width);
    const PROXY_INFO = layouts.PROXY_INFO.at(width);
    const SERVER_INFO = layouts.SERVER_INFO.at(width);
    const messages = createMessages(guest);

    /** A proxy's IRpcProxyBuffer from its interface pointer, which it is just before. */
    const PROXY_BUFFER = -width;

    /**
     * A routine of the guest's, its address arguments whole.
     *
     * @param {number} entry @param {(number | bigint)[]} args @param {unknown} thread
     */
    const call = (entry, args, thread)=>host.call(entry, args.map(callArgument), thread);
    /** The same where an exception in it is answered. @type {typeof call} */
    const guardedCall = (entry, args, thread)=>(host.guardedCall ?? host.call)(entry,
        args.map(callArgument), thread);

    /**
     * A routine that answers an address, whole.
     *
     * @param {number} entry @param {number[]} args @param {unknown} thread
     */
    const callForAddress = async(entry, args, thread)=>{
        const answer = call(entry, args, thread);
        const low = (await answer) >>> 0;
        return width === 8 ? (answer.high ?? 0) * 2 ** 32 + low : low;
    };

    /**
     * A function's spec with each address it is handed made whole before its
     * handler has it, with where it was called from.
     *
     * @template {{ handler: (args: number[], caller?: any) => any }} T
     * @param {T} spec
     * @returns {T}
     */
    const wholeAddressed = spec=>{
        const addresses = shapeOf(/** @type {any} */ (spec)).addresses ?? [];
        return { ...spec, handler: (/** @type {number[]} */ args, /** @type {any} */ caller)=>{
            for (const at of addresses)
            {
                args[at] = wholeAddress(args[at] ?? 0);
            }
            return spec.handler(args, caller);
        } };
    };

    /**
     * A method of a guest object, whoever implements it.
     *
     * @param {number} pointer @param {number} slot @param {number[]} args @param {unknown} thread
     */
    const callSlot = (pointer, slot, args, thread)=>
        call(guest.method(pointer, slot), [pointer, ...args], thread);

    /**
     * QueryInterface on a guest object for an IID the guest already holds,
     * answering the pointer or 0.
     *
     * @param {number} pointer @param {number} riid @param {unknown} thread
     */
    const query = async(pointer, riid, thread)=>{
        const out = host.allocate(width);
        if (out === 0)
        {
            return { hr: E_OUTOFMEMORY, pointer: 0 };
        }
        setPtr(out, 0);
        const hr = (await callSlot(pointer, SLOT.QUERY_INTERFACE, [riid, out], thread)) | 0;
        const found = ptr(out);
        host.free(out);
        return { hr, pointer: hr < 0 ? 0 : found };
    };

    /**
     * Runs a routine that may fail with an RPC status, raising that status on
     * the calling thread when it does, whether it fails at once or later.
     *
     * @param {unknown} thread @param {() => Promise<number>} work
     */
    const raising = async(thread, work)=>{
        try
        {
            return await work();
        }
        catch (e){
            if (e instanceof RpcException)
            {
                // What was wrong is known only here; the guest sees a bare status.
                report(`raised RPC status ${e.code}: ${e.message}`);
                return host.raiseLater(e.code, thread);
            }
            throw e;
        }
    };

    // --- the format-string engine, over this process ---------------------------

    const ndr = createNdr({
        guest: host.guest,
        // Through the stub descriptor's routines, which are the DLL's -- the
        // NdrOleAllocate it imported, as a rule, but not necessarily.
        allocate: ({ message, thread }, bytes)=>{
            const routine = messages.stub(message, 'ALLOCATE');
            return routine === 0 ? host.allocate(bytes) : callForAddress(routine, [bytes], thread);
        },
        free: ({ message, thread }, address)=>{
            const routine = messages.stub(message, 'FREE');
            return routine === 0 ? host.free(address) : call(routine, [address], thread);
        },
        marshalInterface: async({ thread }, pointer, iid)=>{
            const marshaler = host.marshaler?.() ?? null;
            if (!marshaler)
            {
                report('an interface pointer cannot cross: ole32 does not marshal here');
                throw new RpcException(RPC_STATUS.S_CANNOT_SUPPORT);
            }
            const made = await marshaler.marshal(pointer, formatGuid(iid), thread);
            if (made.hr < 0 || !made.objref)
            {
                throw new RpcException(made.hr >>> 0);
            }
            return made.objref;
        },
        unmarshalInterface: async({ thread }, objref, iid)=>{
            const marshaler = host.marshaler?.() ?? null;
            if (!marshaler)
            {
                report('an interface pointer cannot cross: ole32 does not unmarshal here');
                throw new RpcException(RPC_STATUS.S_CANNOT_SUPPORT);
            }
            const carried = iid ?? decodeObjref(objref)?.iid ?? null;
            if (!carried)
            {
                throw new RpcException(RPC_STATUS.X_BAD_STUB_DATA,
                    'an OBJREF that does not decode');
            }
            const made = await marshaler.unmarshal(objref, formatGuid(carried), thread);
            if (made.hr < 0)
            {
                throw new RpcException(made.hr >>> 0);
            }
            return made.pointer;
        },
        releaseInterface: ({ thread }, pointer)=>callSlot(pointer, SLOT.RELEASE, [], thread),
        callRoutine: ({ thread }, routine, args)=>call(routine, args, thread),
        interfaceBytes: OBJREF_BYTES,
        divergence: report,
    });

    /**
     * Stub messages whose buffer came from the channel and has not gone back.
     *
     * @type {Set<number>}
     */
    const buffered = new Set();

    /**
     * An engine entry point: (message, memory, format) in, a status raised on
     * the calling thread if it fails.
     *
     * @param {(call: import('./ndr.js').NdrCall, memory: number, format: number)
     *     => Promise<void>} pass
     * @param {number} [answer]  What the entry point returns.
     */
    const engineCall = (pass, answer = 0)=>({
        sig: 'void NdrPass(PMIDL_STUB_MESSAGE pStubMsg, unsigned char *pMemory, '
            + 'PFORMAT_STRING pFormat)',
        /** @param {number[]} args */
        handler: ([message, memory, format])=>{
            const thread = host.callerThread();
            return raising(thread, async()=>{
                await pass({ message, thread }, memory, format);
                return answer;
            });
        },
    });

    /** An unmarshal entry point. */
    const unmarshalCall = {
        sig: 'unsigned char *NdrUnmarshall(PMIDL_STUB_MESSAGE pStubMsg, '
            + 'unsigned char **ppMemory, PFORMAT_STRING pFormat, unsigned char fMustAlloc)',
        /** @param {number[]} args */
        handler: ([message, ppMemory, format, mustAlloc])=>{
            const thread = host.callerThread();
            return raising(thread, async()=>{
                await ndr.unmarshall({ message, thread }, ppMemory, format,
                    (mustAlloc & 0xff) !== 0);
                return 0;
            });
        },
    };

    /** The engine's four passes, as each family of entry points names them. */
    const family = {
        BufferSize: engineCall(ndr.bufferSize),
        Marshall: engineCall(ndr.marshall),
        Unmarshall: unmarshalCall,
        Free: engineCall(ndr.free),
    };

    // --- the objects handed out ------------------------------------------------

    /**
     * A vtable of host routines, built once: every object of the kind
     * shares it, and each routine finds its object from `this`.
     *
     * @param {{ sig: string, handler: (args: number[]) => any }[]} methods
     */
    const hostVtable = methods=>{
        let table = 0;
        return ()=>{
            if (table !== 0)
            {
                return table;
            }
            const made = host.allocate(methods.length * width);
            if (made === 0)
            {
                return 0;
            }
            methods.forEach((method, index)=>setPtr(made + index * width, registered(method)));
            table = made;
            return table;
        };
    };
    /**
     * A guest address that runs a function of ours, under its signature's name.
     *
     * @param {{ sig: string, handler: (args: number[]) => any }} spec
     */
    const registered = spec=>host.register(partsOf(spec.sig).name, wholeAddressed(spec));

    /**
     * The interface a factory's DLL describes under an IID, or null.
     *
     * @param {number} factory @param {number} riid
     */
    const describedBy = (factory, riid)=>{
        const iid = guidAt(riid);
        return readProxyFiles(guest, ptr(factory + FACTORY.FILES))
            .find(entry=>entry.iid === iid) ?? null;
    };

    /** @param {number} factory */
    const holdFactory = factory=>w32(factory + FACTORY.REFS, u32(factory + FACTORY.REFS) + 1);
    /** @param {number} factory */
    const dropFactory = factory=>{
        const refs = u32(factory + FACTORY.REFS);
        w32(factory + FACTORY.REFS, refs > 0 ? refs - 1 : 0);
        return refs > 0 ? refs - 1 : 0;
    };

    /**
     * IUnknown's three for an object whose count is a word of its own, and
     * which answers to the IIDs given.
     *
     * @param {string} name  The interface's.
     * @param {number} refs  Where the count is, from `this`.
     * @param {string[]} answers
     * @param {(self: number) => any} [destroy]  When the count reaches zero.
     */
    const unknownMethods = (name, refs, answers, destroy)=>[
        { sig: `HRESULT ${name}::QueryInterface(${name} *This, REFIID riid, void **ppv)`,
            handler: (/** @type {number[]} */ [self, riid, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                if (!answers.includes(guidAt(riid)))
                {
                    setPtr(out, 0);
                    return E_NOINTERFACE;
                }
                w32(self + refs, u32(self + refs) + 1);
                setPtr(out, self);
                return S_OK;
            } },
        { sig: `ULONG ${name}::AddRef(${name} *This)`,
            handler: (/** @type {number[]} */ [self])=>{
                w32(self + refs, u32(self + refs) + 1);
                return u32(self + refs);
            } },
        { sig: `ULONG ${name}::Release(${name} *This)`,
            handler: (/** @type {number[]} */ [self])=>{
                const left = Math.max(u32(self + refs) - 1, 0);
                w32(self + refs, left);
                return left === 0 && destroy ? destroy(self) : left;
            } },
    ];

    // IRpcProxyBuffer, at a CStdProxyBuffer's start; `this` is the buffer.
    // It shares its count with the interface when the proxy has no outer
    // object, and is then the interface's own unknown.
    const proxyBufferVtable = hostVtable([
        {
            sig: 'HRESULT IRpcProxyBuffer::QueryInterface(IRpcProxyBuffer *This, REFIID riid, '
                + 'void **ppv)',
            handler: ([buffer, riid, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                const pointer = buffer - PROXY_BUFFER;
                const iid = guidAt(riid);
                let found = 0;
                if ([IID_IUNKNOWN, IID_IRPCPROXYBUFFER].includes(iid))
                {
                    found = buffer;
                }
                else if (iid === guidAt(proxyIid(pointer)))
                {
                    found = pointer;
                }
                setPtr(out, found);
                if (found === 0)
                {
                    return E_NOINTERFACE;
                }
                w32(pointer + PROXY.REFS, u32(pointer + PROXY.REFS) + 1);
                return S_OK;
            },
        },
        ...unknownMethods('IRpcProxyBuffer', PROXY.REFS - PROXY_BUFFER, [], buffer=>{
            const thread = host.callerThread();
            return disconnectProxy(buffer - PROXY_BUFFER, thread).then(()=>{
                dropFactory(ptr(buffer - PROXY_BUFFER + PROXY.FACTORY));
                host.free(buffer);
                return 0;
            });
        }).slice(1),
        { sig: 'HRESULT IRpcProxyBuffer::Connect(IRpcProxyBuffer *This, '
            + 'IRpcChannelBuffer *pRpcChannelBuffer)',
        handler: ([buffer, channel])=>{
            const thread = host.callerThread();
            const pointer = buffer - PROXY_BUFFER;
            return disconnectProxy(pointer, thread).then(async()=>{
                setPtr(pointer + PROXY.CHANNEL, channel);
                if (channel !== 0)
                {
                    await callSlot(channel, SLOT.ADD_REF, [], thread);
                }
                return S_OK;
            });
        } },
        { sig: 'void IRpcProxyBuffer::Disconnect(IRpcProxyBuffer *This)',
            handler: ([buffer])=>disconnectProxy(buffer - PROXY_BUFFER, host.callerThread())
                .then(()=>0) },
    ]);

    /** Where the DLL keeps the IID a proxy is for: just before its vtable. @param {number} proxy */
    const proxyIid = proxy=>ptr(ptr(proxy + PROXY.VTABLE) - width);

    /**
     * A proxy lets go of its channel.
     *
     * @param {number} pointer  The interface pointer. @param {unknown} thread
     */
    const disconnectProxy = async(pointer, thread)=>{
        const channel = ptr(pointer + PROXY.CHANNEL);
        setPtr(pointer + PROXY.CHANNEL, 0);
        if (channel !== 0)
        {
            await callSlot(channel, SLOT.RELEASE, [], thread);
        }
    };

    // IPSFactoryBuffer, over the DLL's own CStdPSFactoryBuffer.
    const factoryVtable = hostVtable([
        ...unknownMethods('IPSFactoryBuffer', FACTORY.REFS, [IID_IUNKNOWN, IID_IPSFACTORYBUFFER]),
        {
            sig: 'HRESULT IPSFactoryBuffer::CreateProxy(IPSFactoryBuffer *This, '
                + 'IUnknown *pUnkOuter, REFIID riid, IRpcProxyBuffer **ppProxy, void **ppv)',
            handler: ([factory, outer, riid, ppProxy, ppv])=>{
                const thread = host.callerThread();
                for (const out of [ppProxy, ppv])
                {
                    if (out !== 0)
                    {
                        setPtr(out, 0);
                    }
                }
                if (ppProxy === 0 || ppv === 0)
                {
                    return E_POINTER;
                }
                const entry = describedBy(factory, riid);
                if (!entry)
                {
                    return E_NOINTERFACE;
                }
                if (!fillProxyVtable(entry))
                {
                    return E_NOTIMPL;
                }
                const vtable = proxyBufferVtable();
                const bytes = PROXY.SIZE - PROXY_BUFFER;
                const buffer = vtable === 0 ? 0 : host.allocate(bytes);
                if (buffer === 0)
                {
                    return E_OUTOFMEMORY;
                }
                const pointer = buffer - PROXY_BUFFER;
                guest.fill(buffer, 0, bytes);
                setPtr(buffer, vtable);
                setPtr(pointer + PROXY.VTABLE, entry.proxyVtbl);
                w32(pointer + PROXY.REFS, 1);
                // Without an outer unknown the proxy is its own: the buffer.
                setPtr(pointer + PROXY.OUTER, outer || buffer);
                setPtr(pointer + PROXY.FACTORY, factory);
                holdFactory(factory);
                setPtr(ppProxy, buffer);
                setPtr(ppv, pointer);
                // The interface is handed out with a reference, which an
                // aggregated proxy counts on its outer object.
                if (outer === 0)
                {
                    w32(pointer + PROXY.REFS, 2);
                    return S_OK;
                }
                return callSlot(outer, SLOT.ADD_REF, [], thread).then(()=>S_OK);
            },
        },
        {
            sig: 'HRESULT IPSFactoryBuffer::CreateStub(IPSFactoryBuffer *This, REFIID riid, '
                + 'IUnknown *pUnkServer, IRpcStubBuffer **ppStub)',
            handler: ([factory, riid, server, ppStub])=>{
                const thread = host.callerThread();
                if (ppStub === 0)
                {
                    return E_POINTER;
                }
                setPtr(ppStub, 0);
                const entry = describedBy(factory, riid);
                if (!entry)
                {
                    return E_NOINTERFACE;
                }
                const stub = host.allocate(STUB.SIZE);
                if (stub === 0)
                {
                    return E_OUTOFMEMORY;
                }
                guest.fill(stub, 0, STUB.SIZE);
                setPtr(stub + STUB.VTABLE, entry.stubVtbl + STUB_VTBL.SIZE);
                w32(stub + STUB.REFS, 1);
                setPtr(stub + STUB.FACTORY, factory);
                holdFactory(factory);
                if (server === 0)
                {
                    setPtr(ppStub, stub);
                    return S_OK;
                }
                return query(server, entry.iidAt, thread).then(found=>{
                    if (found.hr < 0)
                    {
                        dropFactory(factory);
                        host.free(stub);
                        return found.hr;
                    }
                    setPtr(stub + STUB.SERVER, found.pointer);
                    setPtr(ppStub, stub);
                    return S_OK;
                });
            },
        },
    ]);

    /** Whether a proxy vtable's entry is the -1 MIDL leaves for a stubless method.
     * @param {number} at */
    const isStubless = at=>guest.i32(at) === -1 && guest.i32(at + width - 4) === -1;

    /**
     * Puts a routine of ours in each entry a stubless proxy's vtable leaves to
     * rpcrt4. False for an interface with a procedure that cannot be called,
     * said by name.
     *
     * @param {import('./proxyfile.js').ProxiedInterface} entry
     */
    const fillProxyVtable = entry=>{
        for (let slot = 3; slot < entry.methods; slot++)
        {
            const at = entry.proxyVtbl + slot * width;
            if (!isStubless(at))
            {
                continue;
            }
            const descriptor = ptr(entry.proxyInfo + PROXY_INFO.STUB_DESC);
            const format = procedureFormat(entry.proxyInfo, PROXY_INFO, slot);
            try
            {
                const declared = interpreter.declarationOf(
                    interpreter.procedureAt(format, descriptor));
                setPtr(at, host.register(`${entry.name}::${slot}`, { ...declared,
                    handler: args=>interpreter.withFrame(args, frame=>
                        proxyCall(descriptor, format, frame, host.callerThread())) }));
            }
            catch (e){
                if (!(e instanceof RpcException))
                {
                    throw e;
                }
                report(`no proxy for ${entry.name} ${entry.iid}: ${e.message}`);
                return false;
            }
        }
        return true;
    };

    /**
     * A method's procedure format string, by the offsets a stubless proxy's or
     * an interpreted stub's information has, indexed by vtable slot.
     *
     * @param {number} info @param {typeof PROXY_INFO} table
     * @param {number} slot
     */
    const procedureFormat = (info, table, slot)=>ptr(info + table.PROC_FORMAT)
        + guest.u16(ptr(info + table.FORMAT_OFFSETS) + slot * 2);

    /** The HRESULT an RPC status or an exception code is. @param {number} code */
    const resultOf = code=>((code & 0x80000000) !== 0 || code === 0 ? code | 0
        : (0x80070000 | (code & 0xffff)) | 0);

    /**
     * A call through a proxy whose arguments are at `frame`, interpreted: the
     * method's answer, or the HRESULT of what failed.
     *
     * @param {number} descriptor @param {number} format @param {number} frame
     * @param {unknown} thread
     */
    const proxyCall = (descriptor, format, frame, thread)=>{
        const proxy = ptr(frame);
        return interpreter.clientCall({ descriptor, format, frame, thread, carrier: message=>{
            messages.setStub(message, { CHANNEL: channelOf(proxy) });
            return { getBuffer: ()=>proxyGetBuffer(proxy, message, thread),
                sendReceive: ()=>proxySendReceive(proxy, message, thread),
                freeBuffer: ()=>proxyFreeBuffer(proxy, message, thread) };
        } }).catch(e=>{
            if (!(e instanceof RpcException))
            {
                throw e;
            }
            report(`a proxy's call failed with ${e.code}: ${e.message}`);
            return resultOf(e.code);
        });
    };

    /**
     * A call a stub was handed, interpreted: the method its interface has at
     * the message's procedure number, called on the server object. Thrown when
     * it fails.
     *
     * @param {number} stub @param {number} channel @param {number} rpc @param {unknown} thread
     * @returns {Promise<number>}
     */
    const stubCall = async(stub, channel, rpc, thread)=>{
        const info = ptr(stubHeader(stub) + STUB_VTBL.SERVER_INFO);
        const slot = messages.rpc(rpc, 'PROC_NUM');
        const thunks = ptr(info + SERVER_INFO.THUNK_TABLE);
        const target = ptr(stub + STUB.SERVER);
        return interpreter.serverCall({ descriptor: ptr(info + SERVER_INFO.STUB_DESC),
            format: procedureFormat(info, SERVER_INFO, slot), rpc, channel, target,
            method: guest.method(target, slot),
            thunk: thunks === 0 ? 0 : ptr(thunks + slot * width), thread,
            getBuffer: message=>stubGetBuffer(stub, channel, message, thread) });
    };

    /**
     * IRpcStubBuffer's methods as rpcrt4 has them, in vtable order. MIDL
     * leaves a stub vtable's entries zero where rpcrt4 is to put its own --
     * every one but Release for an interface that delegates to its base's
     * (CStdStubBuffer_DELEGATING_METHODS) -- and they are filled in from
     * these as the DLL's factory is made (cpsf.c init_psfactory).
     */
    const STUB_METHODS = /** @type {const} */ (['CStdStubBuffer_QueryInterface',
        'CStdStubBuffer_AddRef', 'CStdStubBuffer_Release', 'CStdStubBuffer_Connect',
        'CStdStubBuffer_Disconnect', 'CStdStubBuffer_Invoke', 'CStdStubBuffer_IsIIDSupported',
        'CStdStubBuffer_CountRefs', 'CStdStubBuffer_DebugServerQueryInterface',
        'CStdStubBuffer_DebugServerRelease']);
    /** @type {number[] | null} */
    let stubMethods = null;

    /** @param {number} vtable  A DLL's IRpcStubBuffer vtable, its zero entries filled in. */
    const fillStubVtable = vtable=>{
        stubMethods ??= STUB_METHODS.map(name=>registered(exported[name]));
        stubMethods.forEach((address, slot)=>{
            if (ptr(vtable + slot * width) === 0)
            {
                setPtr(vtable + slot * width, address);
            }
        });
    };

    /** The CInterfaceStubVtbl header before a stub's vtable. @param {number} stub */
    const stubHeader = stub=>ptr(stub + STUB.VTABLE) - STUB_VTBL.SIZE;
    /** @param {number} stub  The IID of the interface a stub is for, where the DLL keeps it. */
    const stubIid = stub=>ptr(stubHeader(stub) + STUB_VTBL.IID);

    /**
     * The last reference to a stub has gone: its server object, its factory
     * and its memory with it.
     *
     * @param {number} stub @param {number} factory @param {unknown} thread
     */
    const releaseStub = async(stub, factory, thread)=>{
        const left = Math.max(u32(stub + STUB.REFS) - 1, 0);
        w32(stub + STUB.REFS, left);
        if (left > 0)
        {
            return left;
        }
        const server = ptr(stub + STUB.SERVER);
        setPtr(stub + STUB.SERVER, 0);
        if (server !== 0)
        {
            await callSlot(server, SLOT.RELEASE, [], thread);
        }
        if (factory !== 0)
        {
            dropFactory(factory);
        }
        host.free(stub);
        return 0;
    };

    /**
     * The channel a proxy's call goes through, or a raise for a proxy nobody
     * connected.
     *
     * @param {number} proxy
     */
    const channelOf = proxy=>{
        const channel = ptr(proxy + PROXY.CHANNEL);
        if (channel === 0)
        {
            throw new RpcException(CO_E_OBJNOTCONNECTED >>> 0, 'a proxy with no channel');
        }
        return channel;
    };

    /**
     * A stub message made ready for one call, its referents and buffer new.
     *
     * @param {number} message @param {number} rpc @param {number} descriptor
     * @param {boolean} client
     */
    const initialize = (message, rpc, descriptor, client)=>{
        messages.initialize(message, rpc, descriptor, client);
        ndr.begin(message);
        buffered.delete(message);
    };

    // --- a call's steps, thrown out of where they fail --------------------------

    /**
     * A buffer from the channel for what the message has sized.
     *
     * @param {number} channel @param {number} iid @param {number} message
     * @param {unknown} thread
     */
    const channelBuffer = async(channel, iid, message, thread)=>{
        const rpc = messages.stub(message, 'RPC_MESSAGE');
        messages.setRpc(rpc, { BUFFER_LENGTH: messages.stub(message, 'BUFFER_LENGTH') });
        const hr = (await callSlot(channel, SLOT.GET_BUFFER, [rpc, iid], thread)) | 0;
        if (hr < 0)
        {
            throw new RpcException(hr >>> 0, 'the channel gave no buffer');
        }
        messages.takeBuffer(message);
    };

    /** @param {number} proxy @param {number} message @param {unknown} thread */
    const proxyGetBuffer = async(proxy, message, thread)=>{
        messages.setStub(message, { STUB_PHASE: PROXY_PHASE.GETBUFFER });
        await channelBuffer(channelOf(proxy), proxyIid(proxy), message, thread);
        buffered.add(message);
        messages.setStub(message, { STUB_PHASE: PROXY_PHASE.MARSHAL });
    };

    /** @param {number} proxy @param {number} message @param {unknown} thread */
    const proxySendReceive = async(proxy, message, thread)=>{
        messages.setStub(message, { STUB_PHASE: PROXY_PHASE.SENDRECEIVE });
        const rpc = messages.stub(message, 'RPC_MESSAGE');
        // What was written, and not the whole of what was sized.
        messages.setRpc(rpc, { BUFFER_LENGTH:
            messages.stub(message, 'BUFFER') - messages.rpc(rpc, 'BUFFER') });
        const status = host.allocate(4);
        if (status === 0)
        {
            throw new RpcException(RPC_STATUS.S_OUT_OF_MEMORY);
        }
        w32(status, 0);
        const hr = (await callSlot(channelOf(proxy), SLOT.SEND_RECEIVE, [rpc, status],
            thread)) | 0;
        host.free(status);
        // Past the send either way: the exception filter a proxy
        // wraps its call in takes what is raised from here.
        messages.setStub(message, { STUB_PHASE: PROXY_PHASE.UNMARSHAL });
        messages.takeBuffer(message);
        if (hr < 0)
        {
            throw new RpcException(hr >>> 0, 'the call did not come back');
        }
    };

    /**
     * Gives a proxy's buffer back to the channel, if the call took one.
     *
     * @param {number} proxy @param {number} message @param {unknown} thread
     */
    const proxyFreeBuffer = async(proxy, message, thread)=>{
        const channel = ptr(proxy + PROXY.CHANNEL);
        const rpc = messages.stub(message, 'RPC_MESSAGE');
        if (buffered.delete(message) && channel !== 0 && messages.rpc(rpc, 'BUFFER') !== 0)
        {
            await callSlot(channel, SLOT.FREE_BUFFER, [rpc], thread);
        }
    };

    /** @param {number} stub @param {number} channel @param {number} message
     * @param {unknown} thread */
    const stubGetBuffer = (stub, channel, message, thread)=>
        channelBuffer(channel, stubIid(stub), message, thread);

    const interpreter = createInterpreter({ guest, allocate: host.allocate, free: host.free, ndr,
        messages, call: guardedCall });

    const exported = {
        NdrProxyInitialize: {
            sig: 'void NdrProxyInitialize(void *This, PRPC_MESSAGE pRpcMsg, '
                + 'PMIDL_STUB_MESSAGE pStubMsg, PMIDL_STUB_DESC pStubDescriptor, '
                + 'unsigned int ProcNum)',
            /** @param {number[]} args */
            handler: ([proxy, rpc, message, descriptor, procedure])=>{
                messages.request(rpc, descriptor, procedure);
                initialize(message, rpc, descriptor, true);
                const channel = ptr(proxy + PROXY.CHANNEL);
                messages.setStub(message, { STUB_PHASE: PROXY_PHASE.CALCSIZE, CHANNEL: channel });
                // Nothing is called before this raise: the registers are the
                // caller's still.
                return channel === 0 ? host.raise(CO_E_OBJNOTCONNECTED >>> 0) : 0;
            },
        },

        NdrProxyGetBuffer: {
            sig: 'void NdrProxyGetBuffer(void *This, PMIDL_STUB_MESSAGE pStubMsg)',
            /** @param {number[]} args */
            handler: ([proxy, message])=>{
                const thread = host.callerThread();
                return raising(thread, ()=>proxyGetBuffer(proxy, message, thread).then(()=>0));
            },
        },

        NdrProxySendReceive: {
            sig: 'void NdrProxySendReceive(void *This, PMIDL_STUB_MESSAGE pStubMsg)',
            /** @param {number[]} args */
            handler: ([proxy, message])=>{
                const thread = host.callerThread();
                return raising(thread, ()=>proxySendReceive(proxy, message, thread).then(()=>0));
            },
        },

        /** Called from every proxy's RpcFinally, whether or not a buffer was ever taken. */
        NdrProxyFreeBuffer: {
            sig: 'void NdrProxyFreeBuffer(void *This, PMIDL_STUB_MESSAGE pStubMsg)',
            /** @param {number[]} args */
            handler: ([proxy, message])=>(buffered.has(message)
                ? proxyFreeBuffer(proxy, message, host.callerThread()).then(()=>0) : 0),
        },

        /**
         * An exception code that is already an HRESULT is the answer; an RPC
         * status is one as a Win32 error.
         */
        NdrProxyErrorHandler: {
            sig: 'HRESULT NdrProxyErrorHandler(DWORD dwExceptionCode)',
            /** @param {number[]} args */
            handler: ([code])=>resultOf(code >>> 0),
        },

        NdrClearOutParameters: {
            sig: 'void NdrClearOutParameters(PMIDL_STUB_MESSAGE pStubMsg, '
                + 'PFORMAT_STRING pFormat, void *ArgAddr)',
            /** @param {number[]} args */
            handler: ([message, format, argument])=>{
                const thread = host.callerThread();
                return raising(thread, async()=>{
                    await ndr.clearOut({ message, thread }, format, argument);
                    return 0;
                });
            },
        },

        /**
         * Every buffer here is in the local representation, which needs no
         * conversion; one that is not cannot be read.
         */
        NdrConvert: {
            sig: 'void NdrConvert(PMIDL_STUB_MESSAGE pStubMsg, PFORMAT_STRING pFormat)',
            /** @param {number[]} args */
            handler: ([message])=>convert(message),
        },
        NdrConvert2: {
            sig: 'void NdrConvert2(PMIDL_STUB_MESSAGE, PFORMAT_STRING, long NumberParams)',
            /** @param {number[]} args */
            handler: ([message])=>convert(message),
        },

        NdrStubInitialize: {
            sig: 'unsigned char *NdrStubInitialize(PRPC_MESSAGE pRpcMsg, '
                + 'PMIDL_STUB_MESSAGE pStubMsg, PMIDL_STUB_DESC pStubDescriptor, '
                + 'IRpcChannelBuffer *pRpcChannelBuffer)',
            /** @param {number[]} args */
            handler: ([rpc, message, descriptor, channel])=>{
                initialize(message, rpc, descriptor, false);
                messages.setStub(message, { REUSE_BUFFER: 1, CHANNEL: channel,
                    STUB_PHASE: STUB_UNMARSHAL });
                messages.takeBuffer(message);
                return 0;
            },
        },

        NdrStubGetBuffer: {
            sig: 'void NdrStubGetBuffer(IRpcStubBuffer *This, '
                + 'IRpcChannelBuffer *pRpcChannelBuffer, PMIDL_STUB_MESSAGE pStubMsg)',
            /** @param {number[]} args */
            handler: ([stub, channel, message])=>{
                const thread = host.callerThread();
                return raising(thread,
                    ()=>stubGetBuffer(stub, channel, message, thread).then(()=>0));
            },
        },

        RpcRaiseException: {
            sig: 'void RpcRaiseException(RPC_STATUS exception)',
            /** @param {number[]} args */
            handler: ([code])=>host.raise(code >>> 0),
        },

        /** Task memory. */
        NdrOleAllocate: {
            sig: 'void *NdrOleAllocate(size_t Size)',
            /** @param {number[]} args */
            handler: ([size])=>host.allocate(size >>> 0),
        },
        NdrOleFree: {
            sig: 'void NdrOleFree(void *NodeToFree)',
            /** @param {number[]} args */
            handler: ([node])=>{
                if (node !== 0)
                {
                    host.free(node);
                }
                return 0;
            },
        },

        NdrPointerBufferSize: family.BufferSize,
        NdrPointerMarshall: family.Marshall,
        NdrPointerUnmarshall: family.Unmarshall,
        NdrPointerFree: family.Free,
        NdrSimpleStructBufferSize: family.BufferSize,
        NdrSimpleStructMarshall: family.Marshall,
        NdrSimpleStructUnmarshall: family.Unmarshall,
        NdrSimpleStructFree: family.Free,
        NdrConformantStringBufferSize: family.BufferSize,
        NdrConformantStringMarshall: family.Marshall,
        NdrConformantStringUnmarshall: family.Unmarshall,
        NdrConformantArrayBufferSize: family.BufferSize,
        NdrConformantArrayMarshall: family.Marshall,
        NdrConformantArrayUnmarshall: family.Unmarshall,
        NdrConformantArrayFree: family.Free,
        NdrConformantVaryingArrayBufferSize: family.BufferSize,
        NdrConformantVaryingArrayMarshall: family.Marshall,
        NdrConformantVaryingArrayUnmarshall: family.Unmarshall,
        NdrConformantVaryingArrayFree: family.Free,
        NdrFixedArrayBufferSize: family.BufferSize,
        NdrFixedArrayMarshall: family.Marshall,
        NdrFixedArrayUnmarshall: family.Unmarshall,
        NdrFixedArrayFree: family.Free,
        NdrComplexStructBufferSize: family.BufferSize,
        NdrComplexStructMarshall: family.Marshall,
        NdrComplexStructUnmarshall: family.Unmarshall,
        NdrComplexStructFree: family.Free,
        NdrComplexArrayBufferSize: family.BufferSize,
        NdrComplexArrayMarshall: family.Marshall,
        NdrComplexArrayUnmarshall: family.Unmarshall,
        NdrComplexArrayFree: family.Free,
        NdrInterfacePointerBufferSize: family.BufferSize,
        NdrInterfacePointerMarshall: family.Marshall,
        NdrInterfacePointerUnmarshall: family.Unmarshall,
        NdrInterfacePointerFree: family.Free,
        NdrUserMarshalBufferSize: family.BufferSize,
        NdrUserMarshalMarshall: family.Marshall,
        NdrUserMarshalUnmarshall: family.Unmarshall,
        NdrUserMarshalFree: family.Free,

        NdrSimpleTypeMarshall: signed(
            'void NdrSimpleTypeMarshall(PMIDL_STUB_MESSAGE pStubMsg, '
                + 'unsigned char *pMemory, unsigned char FormatChar)',
            simpleType('marshall')),
        NdrSimpleTypeUnmarshall: signed(
            'void NdrSimpleTypeUnmarshall(PMIDL_STUB_MESSAGE, '
                + 'unsigned char *, unsigned char)',
            simpleType('unmarshall')),

        /**
         * What an `-Oicf` DLL's proxy with code of its own calls - a [call_as]
         * method's, or one past the stubless ones - with its arguments' place on
         * a 32-bit stack, or, at 64 bits, themselves: the first two in R8 and R9,
         * whose home slots stand right below the rest, so written there they are
         * the frame. A program's own RPC stub calls it too, and is not served.
         */
        NdrClientCall2: {
            sig: 'CLIENT_CALL_RETURN NdrClientCall2(PMIDL_STUB_DESC pStubDescriptor, '
                + 'PFORMAT_STRING pFormat, ...)',
            convention: 'cdecl',
            ...width === 4 ? { argBytes: 12, addresses: [0, 1, 2] }
                : { argBytes: 20, addresses: [0, 1, 2], quadwords: [3] },
            /** @param {number[]} args @param {{ callerStack: number }} caller */
            handler: ([descriptor, format, first, secondLow, secondHigh], caller)=>{
                if ((guest.u8(format + 1) & OI_OBJECT) === 0)
                {
                    report('NdrClientCall2: an RPC stub that is no COM proxy is not interpreted');
                    return host.raise(RPC_STATUS.S_CANNOT_SUPPORT);
                }
                const thread = host.callerThread();
                if (width === 4)
                {
                    return proxyCall(descriptor, format, first, thread);
                }
                // Past the return address and the home slots of RCX and RDX.
                const frame = caller.callerStack + 3 * 8;
                setPtr(frame, first);
                w32(frame + 8, secondLow);
                w32(frame + 12, secondHigh);
                return proxyCall(descriptor, format, frame, thread);
            },
        },
        /** The stub routine an `-Oicf` DLL's dispatch table names for every method. */
        NdrStubCall2: {
            sig: 'long NdrStubCall2(void *pThis, void *pChannel, PRPC_MESSAGE pRpcMsg, '
                + 'DWORD *pdwStubPhase)',
            /** @param {number[]} args */
            handler: ([stub, channel, rpc])=>{
                const thread = host.callerThread();
                return raising(thread, ()=>stubCall(stub, channel, rpc, thread));
            },
        },
        /**
         * A delegating stub's entry for a method of its base interface, which
         * passes the call on to the base interface's stub. CreateStub here
         * builds no base stub, so there is nowhere to pass it: said, and raised.
         */
        NdrStubForwardingFunction: {
            sig: 'void NdrStubForwardingFunction(IRpcStubBuffer *This, '
                + 'IRpcChannelBuffer *pChannel, PRPC_MESSAGE pmsg, DWORD *pdwStubPhase)',
            handler: ()=>{
                report('NdrStubForwardingFunction: a delegating stub has no base stub to pass'
                    + ' the call to');
                return host.raise(RPC_STATUS.S_CANNOT_SUPPORT);
            },
        },

        IUnknown_QueryInterface_Proxy: {
            sig: 'HRESULT IUnknown_QueryInterface_Proxy(IUnknown *This, REFIID riid, void **ppv)',
            /** @param {number[]} args */
            handler: ([proxy, riid, out])=>callSlot(ptr(proxy + PROXY.OUTER),
                SLOT.QUERY_INTERFACE, [riid, out], host.callerThread()),
        },
        IUnknown_AddRef_Proxy: {
            sig: 'ULONG IUnknown_AddRef_Proxy(IUnknown *This)',
            /** @param {number[]} args */
            handler: ([proxy])=>callSlot(ptr(proxy + PROXY.OUTER), SLOT.ADD_REF, [],
                host.callerThread()),
        },
        IUnknown_Release_Proxy: {
            sig: 'ULONG IUnknown_Release_Proxy(IUnknown *This)',
            /** @param {number[]} args */
            handler: ([proxy])=>callSlot(ptr(proxy + PROXY.OUTER), SLOT.RELEASE, [],
                host.callerThread()),
        },

        CStdStubBuffer_QueryInterface: {
            sig: 'HRESULT CStdStubBuffer_QueryInterface(IRpcStubBuffer *This, REFIID riid, '
                + 'void **ppv)',
            /** @param {number[]} args */
            handler: ([stub, riid, out])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                if (![IID_IUNKNOWN, IID_IRPCSTUBBUFFER].includes(guidAt(riid)))
                {
                    setPtr(out, 0);
                    return E_NOINTERFACE;
                }
                w32(stub + STUB.REFS, u32(stub + STUB.REFS) + 1);
                setPtr(out, stub);
                return S_OK;
            },
        },
        CStdStubBuffer_AddRef: {
            sig: 'ULONG CStdStubBuffer_AddRef(IRpcStubBuffer *This)',
            /** @param {number[]} args */
            handler: ([stub])=>{
                w32(stub + STUB.REFS, u32(stub + STUB.REFS) + 1);
                return u32(stub + STUB.REFS);
            },
        },
        /**
         * The DLL's own CStdStubBuffer_Release calls the first with its
         * factory; the second finds the factory in the stub.
         */
        NdrCStdStubBuffer_Release: {
            sig: 'ULONG NdrCStdStubBuffer_Release(IRpcStubBuffer *This, IPSFactoryBuffer *pPSF)',
            /** @param {number[]} args */
            handler: ([stub, factory])=>releaseStub(stub, factory, host.callerThread()),
        },
        CStdStubBuffer_Release: {
            sig: 'ULONG CStdStubBuffer_Release(IRpcStubBuffer *This)',
            /** @param {number[]} args */
            handler: ([stub])=>releaseStub(stub, ptr(stub + STUB.FACTORY),
                host.callerThread()),
        },
        /**
         * What the DLL's CStdStubBuffer2_Release calls for an interface whose
         * stub delegates to its base interface's. CreateStub here builds no
         * base stub to delegate to, so the stub is released as any other.
         */
        NdrCStdStubBuffer2_Release: {
            sig: 'ULONG NdrCStdStubBuffer2_Release(IRpcStubBuffer *This, IPSFactoryBuffer *pPSF)',
            /** @param {number[]} args */
            handler: ([stub, factory])=>releaseStub(stub, factory, host.callerThread()),
        },
        CStdStubBuffer_Connect: {
            sig: 'HRESULT CStdStubBuffer_Connect(IRpcStubBuffer *This, IUnknown *pUnkServer)',
            /** @param {number[]} args */
            handler: ([stub, server])=>{
                const thread = host.callerThread();
                if (server === 0)
                {
                    return E_UNEXPECTED;
                }
                return query(server, stubIid(stub), thread).then(async found=>{
                    if (found.hr < 0)
                    {
                        return found.hr;
                    }
                    const previous = ptr(stub + STUB.SERVER);
                    setPtr(stub + STUB.SERVER, found.pointer);
                    if (previous !== 0)
                    {
                        await callSlot(previous, SLOT.RELEASE, [], thread);
                    }
                    return S_OK;
                });
            },
        },
        CStdStubBuffer_Disconnect: {
            sig: 'void CStdStubBuffer_Disconnect(IRpcStubBuffer *This)',
            /** @param {number[]} args */
            handler: ([stub])=>{
                const server = ptr(stub + STUB.SERVER);
                setPtr(stub + STUB.SERVER, 0);
                return server === 0 ? 0 : callSlot(server, SLOT.RELEASE, [],
                    host.callerThread()).then(()=>0);
            },
        },
        /**
         * The method's stub routine from the DLL's dispatch table, which is
         * indexed by method number: MIDL points it three entries before its
         * first, IUnknown's methods having none. A DLL with no table has its
         * methods interpreted.
         */
        CStdStubBuffer_Invoke: {
            sig: 'HRESULT CStdStubBuffer_Invoke(IRpcStubBuffer *This, RPCOLEMESSAGE *prpcmsg, '
                + 'IRpcChannelBuffer *pRpcChannelBuffer)',
            /** @param {number[]} args */
            handler: ([stub, rpc, channel])=>{
                const thread = host.callerThread();
                const header = stubHeader(stub);
                const method = messages.rpc(rpc, 'PROC_NUM');
                if (method < 3 || method >= u32(header + STUB_VTBL.DISPATCH_TABLE_COUNT))
                {
                    return (0x80070000 | RPC_S_PROCNUM_OUT_OF_RANGE) | 0;
                }
                if (ptr(stub + STUB.SERVER) === 0)
                {
                    return CO_E_OBJNOTCONNECTED;
                }
                const table = ptr(header + STUB_VTBL.DISPATCH_TABLE);
                if (table === 0)
                {
                    return stubCall(stub, channel, rpc, thread).then(()=>S_OK, e=>{
                        if (!(e instanceof RpcException))
                        {
                            throw e;
                        }
                        report(`a stub's call failed with ${e.code}: ${e.message}`);
                        return resultOf(e.code);
                    });
                }
                const routine = ptr(table + method * width);
                const phase = host.allocate(4);
                if (phase === 0)
                {
                    return E_OUTOFMEMORY;
                }
                w32(phase, STUB_UNMARSHAL);
                return call(routine, [stub, channel, rpc, phase], thread).then(()=>{
                    host.free(phase);
                    return S_OK;
                });
            },
        },
        CStdStubBuffer_IsIIDSupported: {
            sig: 'IRpcStubBuffer *CStdStubBuffer_IsIIDSupported(IRpcStubBuffer *This, REFIID riid)',
            /** @param {number[]} args */
            handler: ([stub, riid])=>{
                if (guidAt(riid) !== guidAt(stubIid(stub)))
                {
                    return 0;
                }
                w32(stub + STUB.REFS, u32(stub + STUB.REFS) + 1);
                return stub;
            },
        },
        /** The server object it holds. */
        CStdStubBuffer_CountRefs: {
            sig: 'ULONG CStdStubBuffer_CountRefs(IRpcStubBuffer *This)',
            /** @param {number[]} args */
            handler: ([stub])=>(ptr(stub + STUB.SERVER) === 0 ? 0 : 1),
        },
        CStdStubBuffer_DebugServerQueryInterface: {
            sig: 'HRESULT CStdStubBuffer_DebugServerQueryInterface(IRpcStubBuffer *This, '
                + 'void **ppv)',
            /** @param {number[]} args */
            handler: ([stub, out])=>{
                const server = ptr(stub + STUB.SERVER);
                if (out !== 0)
                {
                    setPtr(out, server);
                }
                return server === 0 ? E_UNEXPECTED : S_OK;
            },
        },
        CStdStubBuffer_DebugServerRelease: {
            sig: 'void CStdStubBuffer_DebugServerRelease(IRpcStubBuffer *This, void *pv)',
            handler: ()=>0,
        },

        /**
         * The factory is the DLL's own CStdPSFactoryBuffer, filled in the
         * first time. It is handed out for the DLL's class, and for the IID
         * of any interface the DLL carries: that is how a DLL built without a
         * class names its factory.
         */
        NdrDllGetClassObject: {
            sig: 'HRESULT NdrDllGetClassObject(REFCLSID rclsid, REFIID riid, void **ppv, '
                + 'const ProxyFileInfo **pProxyFileList, const CLSID *pclsid, '
                + 'CStdPSFactoryBuffer *pPSFactoryBuffer)',
            /** @param {number[]} args */
            handler: ([rclsid, riid, out, list, pclsid, factory])=>{
                if (out === 0)
                {
                    return E_POINTER;
                }
                setPtr(out, 0);
                const interfaces = readProxyFiles(guest, list);
                const clsid = factoryClass(guest, interfaces, pclsid);
                const asked = guidAt(rclsid);
                if (clsid === null
                    || (asked !== clsid && !interfaces.some(entry=>entry.iid === asked)))
                {
                    return CLASS_E_CLASSNOTAVAILABLE;
                }
                if (![IID_IUNKNOWN, IID_IPSFACTORYBUFFER].includes(guidAt(riid)))
                {
                    return E_NOINTERFACE;
                }
                if (ptr(factory + FACTORY.VTABLE) === 0)
                {
                    const vtable = factoryVtable();
                    if (vtable === 0)
                    {
                        return E_OUTOFMEMORY;
                    }
                    setPtr(factory + FACTORY.VTABLE, vtable);
                    w32(factory + FACTORY.REFS, 0);
                    setPtr(factory + FACTORY.FILES, list);
                    for (const entry of interfaces)
                    {
                        fillStubVtable(entry.stubVtbl + STUB_VTBL.SIZE);
                    }
                }
                holdFactory(factory);
                setPtr(out, factory);
                return S_OK;
            },
        },
        NdrDllCanUnloadNow: {
            sig: 'HRESULT NdrDllCanUnloadNow(CStdPSFactoryBuffer *pPSFactoryBuffer)',
            /** @param {number[]} args */
            handler: ([factory])=>u32(factory + FACTORY.REFS) === 0 ? S_OK : S_FALSE,
        },

        NdrDllRegisterProxy: {
            sig: 'HRESULT NdrDllRegisterProxy(HMODULE hDll, '
                + 'const ProxyFileInfo **pProxyFileList, const CLSID *pclsid)',
            /** @param {number[]} args */
            handler: ([module, list, pclsid])=>{
                const interfaces = readProxyFiles(guest, list);
                const clsid = factoryClass(guest, interfaces, pclsid);
                const path = host.modulePath?.(module) ?? null;
                if (!host.hive || clsid === null || path === null)
                {
                    report('NdrDllRegisterProxy: nothing to register, or nowhere to register it');
                    return E_FAIL;
                }
                registerProxyFiles(host.hive, interfaces, clsid, path);
                return S_OK;
            },
        },
        NdrDllUnregisterProxy: {
            sig: 'HRESULT NdrDllUnregisterProxy(HMODULE, const ProxyFileInfo **, const CLSID *)',
            /** @param {number[]} args */
            handler: ([, list, pclsid])=>{
                const interfaces = readProxyFiles(guest, list);
                const clsid = factoryClass(guest, interfaces, pclsid);
                if (!host.hive || clsid === null)
                {
                    return E_FAIL;
                }
                unregisterProxyFiles(host.hive, interfaces, clsid);
                return S_OK;
            },
        },
    };
    return /** @type {typeof exported} */ (Object.fromEntries(Object.entries(exported)
        .map(([name, spec])=>[name, wholeAddressed(/** @type {any} */ (spec))])));

    /**
     * @param {'marshall' | 'unmarshall'} direction
     */
    function simpleType(direction){
        return {
            /** @param {number[]} args */
            handler: (/** @type {number[]} */ [message, memory, fc])=>{
                try
                {
                    ndr.simple({ message }, memory, fc & 0xff, direction);
                    return 0;
                }
                catch (e){
                    if (e instanceof RpcException)
                    {
                        return host.raise(e.code);
                    }
                    throw e;
                }
            },
        };
    }

    /** @param {number} message */
    function convert(message){
        const rpc = messages.stub(message, 'RPC_MESSAGE');
        const representation = messages.rpc(rpc, 'DATA_REPRESENTATION') & 0xffff;
        if (representation === layouts.NDR_LOCAL_DATA_REPRESENTATION)
        {
            return 0;
        }
        report(`NdrConvert: data representation 0x${representation.toString(16)} is not`
            + ' converted');
        return host.raise(RPC_STATUS.S_CANNOT_SUPPORT);
    }
}
