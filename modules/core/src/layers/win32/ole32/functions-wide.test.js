/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ole32's own objects - the running object table, a context, the marshalers - and its thread's
 * record, with every address past 4 GiB.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { processAt, wrongAddresses } from '../../graphics/seam/wide.fixture.js';
import { blockLayouts } from '../kernel32/teb.js';
import { createOleFunctions } from './functions.js';
import { createClassTable } from './remote.js';
import { guestOf, madeBy, methodsOf, oleEnv, programOf, slotOf } from './wide-ole.fixture.js';

/** @typedef {import('../../graphics/seam/wide.fixture.js').WideProcess} WideProcess */

const PAST_4_GIB = 2 ** 32 + 0x20000000;
const ABOVE_2_GIB = 0x90000000;
const COINIT_APARTMENTTHREADED = 2;
const THREAD_ID = 0x1234;
const IID = {
    MARSHAL: '{00000003-0000-0000-C000-000000000046}',
    THREADING_INFO: '{000001CE-0000-0000-C000-000000000046}',
    CONTEXT_CALLBACK: '{000001DA-0000-0000-C000-000000000046}',
    CONTEXT: '{000001C0-0000-0000-C000-000000000046}',
};

/** @type {WeakMap<WideProcess, any>} */
const made = new WeakMap();
/**
 * ole32 in `process`, its thread in a single-threaded apartment.
 *
 * @param {WideProcess} process
 */
const ole32 = async process=>{
    const known = made.get(process);
    if (known)
    {
        return known;
    }
    const { ole } = oleEnv(process);
    const { guest, call } = programOf(process);
    const { teb: TEB } = blockLayouts(guest.pointerSize);
    const tebAddress = process.allocateFar(TEB.SIZE);
    guest.set32(tebAddress + TEB.THREAD_ID, THREAD_ID);
    const thread = { id: THREAD_ID, tebAddress };
    const functions = createOleFunctions(/** @type {any} */ ({ guest, heap: ole.heap,
        registry: ole.registry, vtables: ole.vtables, pointerSize: guest.pointerSize, call,
        currentThread: ()=>thread, callerThread: ()=>thread,
        bstr: { free: ()=>{}, copy: ()=>0 } }));
    const answer = { functions, thread, TEB };
    made.set(process, answer);
    assert.equal(await functions.CoInitializeEx.handler([0, COINIT_APARTMENTTHREADED]), 0);
    return answer;
};
/** @param {WideProcess} process @param {string} text */
const guid = (process, text)=>{
    const at = process.allocateFar(16);
    guestOf(process).setGuid(at, text);
    return at;
};
/**
 * What an export hands out through its last argument.
 *
 * @param {string} name @param {(process: WideProcess) => number[]} args
 */
const from = (name, args)=>async(/** @type {WideProcess} */ process)=>
    madeBy(process, (await ole32(process)).functions[name], ...args(process));
const freeThreaded = async(/** @type {WideProcess} */ process)=>{
    const unknown = await from('CoCreateFreeThreadedMarshaler', ()=>[0])(process);
    const { ole } = oleEnv(process);
    return ole.publish(process.vtables.objectAt(unknown), IID.MARSHAL);
};
const context = (/** @type {string} */ iid)=>
    from('CoGetObjectContext', process=>[guid(process, iid)]);
const interfaceOf = (/** @type {string} */ called, /** @type {(process: any) => any} */ make,
    /** @type {import('./wide-ole.fixture.js').Calls} */ more = {})=>
    methodsOf(processAt(8, PAST_4_GIB), called, make, more);

const INTERFACES = [
    interfaceOf('IRunningObjectTable', from('GetRunningObjectTable', ()=>[0]), { before: {
        GetTimeOfLastChange: async(process, table, part)=>assert.equal(await process.call(table,
            slotOf(process, table, 'Register'), [0, process.base, part(0),
                process.allocateFar(8)]), 0),
    } }),
    interfaceOf('IContext', context(IID.CONTEXT)),
    interfaceOf('IComThreadingInfo', context(IID.THREADING_INFO)),
    interfaceOf('IContextCallback', context(IID.CONTEXT_CALLBACK)),
    interfaceOf('IMarshal', from('CoGetStandardMarshal', process=>
        [guid(process, IID.MARSHAL), process.allocateFar(8), 0, 0, 0])),
    interfaceOf('IMarshal of the free-threaded', freeThreaded),
];
const of = (/** @type {string} */ one, /** @type {string[]} */ ...names)=>
    names.map(argument=>`${one}.${argument}`);
/** Arguments no method reads, and why. @type {Record<string, string>} */
const UNREAD = Object.fromEntries(/** @type {[string, string[]][]} */ ([
    ['a context holds no properties, which is said', of('IContext', 'SetProperty rpolicyId',
        'SetProperty pUnk', 'RemoveProperty rPolicyId', 'GetProperty guid', 'GetProperty pFlags',
        'GetProperty ppUnk', 'EnumContextProps ppEnumContextProps')],
    ['the answer is the same for any object and interface', ['IMarshal',
        'IMarshal of the free-threaded'].flatMap(one=>of(one, 'GetUnmarshalClass riid',
        'GetUnmarshalClass pv', 'GetUnmarshalClass pvDestContext', 'GetMarshalSizeMax riid',
        'GetMarshalSizeMax pv', 'GetMarshalSizeMax pvDestContext'))],
    ['reserved: a program passes NULL', ['IMarshal.MarshalInterface pvDestContext',
        'IMarshal of the free-threaded.MarshalInterface pvDestContext']],
    ['read once the stream holds a packet, as in the test of one', [
        'IMarshal.UnmarshalInterface riid',
        'IMarshal of the free-threaded.UnmarshalInterface riid']],
    ['what the callback is called as is not looked at', of('IContextCallback',
        'ContextCallback riid', 'ContextCallback pUnk')],
]).flatMap(([why, which])=>which.map(argument=>[argument, why])));

test('no method of ole32\'s own objects cuts an address past 4 GiB', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 8,
        PAST_4_GIB)).wrong, []);
});

test('nor does one above 2 GiB in a 32-bit process', async()=>{
    assert.deepEqual((await wrongAddresses(await Promise.all(INTERFACES), UNREAD, 4,
        ABOVE_2_GIB)).wrong, []);
});

for (const [width, base, ole, flags] of /** @type {[4 | 8, number, number, number][]} */ ([
    [4, ABOVE_2_GIB, 0xf80, 12], [8, PAST_4_GIB, 0x1758, 20]]))
{
    test(`the thread's block points at ole32's record, and its id is a spy's, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const { functions, thread, TEB } = await ole32(process);
            const block = guest.snapshot(thread.tebAddress, TEB.SIZE);
            const OLETLS_APARTMENTTHREADED = 0x80;
            const record = guest.ptr(thread.tebAddress + ole);
            assert.equal(guest.u32(record + flags), OLETLS_APARTMENTTHREADED);
            block.fill(0, ole, ole + width);
            block.fill(0, TEB.THREAD_ID, TEB.THREAD_ID + 4);
            assert.ok(block.every(byte=>byte === 0), 'no other field of the block is written');

            const cookie = process.allocateFar(8);
            const spy = process.allocateFar(8);
            assert.equal(await functions.CoRegisterInitializeSpy.handler([spy, cookie]), 0);
            assert.deepEqual([guest.u32(cookie), guest.u32(cookie + 4)], [0, THREAD_ID]);
            process.end();
        });

    test(`the free-threaded marshaler's packet holds the whole pointer, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const marshaler = await freeThreaded(process);
            const stream = await from('CreateStreamOnHGlobal', ()=>[0, 1])(process);
            const object = process.allocateFar(8);
            const iid = guid(process, IID.CONTEXT);
            const call = async(/** @type {number} */ on, /** @type {string} */ name,
                /** @type {number[]} */ ...args)=>
                (await process.call(on, slotOf(process, on, name), args)) | 0;
            assert.equal(await call(marshaler, 'MarshalInterface', stream, iid, object,
                3, 0, 0), 0);
            assert.equal(await call(stream, 'Seek', 0, 0, 0, 0), 0);
            const out = process.allocateFar(8);
            assert.equal(await call(marshaler, 'UnmarshalInterface', stream, iid, out), 0);
            assert.equal(guest.ptr(out), object);
            process.end();
        });
}

for (const [width, base] of /** @type {[4 | 8, number][]} */ ([[4, ABOVE_2_GIB],
    [8, PAST_4_GIB]]))
{
    test(`a call's security is answered inside of it, its strings pointers, ${width * 8}-bit`,
        async()=>{
            const process = processAt(width, base);
            const guest = guestOf(process);
            const { ole } = oleEnv(process);
            const { guest: program, call } = programOf(process);
            const table = createClassTable();
            /** What the program's object does of a call on it. @type {() => Promise<void>} */
            let inside = async()=>{};
            const thread = { id: THREAD_ID };
            const functions = createOleFunctions(/** @type {any} */ ({ guest: program,
                heap: ole.heap, registry: ole.registry, vtables: ole.vtables, pointerSize: width,
                currentThread: ()=>thread, callerThread: ()=>thread,
                bstr: { free: ()=>{}, copy: ()=>0 }, com: { process: {}, table },
                apartmentWindow: {
                    create: (/** @type {(message: number) => unknown} */ handler)=>{
                        deliver = handler;
                        return 7;
                    },
                    post: (/** @type {number} */ _, /** @type {number} */ message)=>
                        void setTimeout(()=>deliver(message), 0),
                },
                call: async(/** @type {number} */ entry, /** @type {any[]} */ args)=>{
                    await inside();
                    return call(entry, args);
                } }));
            /** @type {(message: number) => unknown} */
            let deliver = ()=>0;
            assert.equal(await functions.CoInitializeEx.handler([0, COINIT_APARTMENTTHREADED]),
                0);
            const CLSID = '{91814EC0-B5F0-11D2-80B9-00104B1F6CEA}';
            const [out, cookie] = [process.allocateFar(8), process.allocateFar(4)];
            const wanted = guid(process, '{0000013E-0000-0000-C000-000000000046}');
            const [CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE] = [4, 1];
            assert.equal(await functions.CoRegisterClassObject.handler([guid(process, CLSID),
                process.allocateFar(8), CLSCTX_LOCAL_SERVER, REGCLS_MULTIPLEUSE, cookie]), 0);
            assert.equal(await functions.CoGetCallContext.handler([wanted, out]) >>> 0,
                0x80010117, 'RPC_E_CALL_COMPLETE outside of a call');
            const registered = /** @type {any} */ (table.take(CLSID));
            let asked = 0;
            inside = async()=>{
                asked++;
                assert.equal(await functions.CoGetCallContext.handler([wanted, out]), 0);
                const security = guest.ptr(out);
                const outs = Array.from({ length: 7 }, ()=>process.allocateFar(16));
                outs.forEach(at=>guest.fill(at, 0xee, 16));
                assert.equal(await process.call(security,
                    slotOf(process, security, 'QueryBlanket'), outs), 0);
                // The principal's name and the identity are pointers, null whole; the rest dwords.
                assert.deepEqual(outs.map((at, index)=>(index === 2 || index === 5
                    ? guest.ptr(at) : guest.u32(at))), [10, 0, 0, 2, 2, 0, 0]);
                assert.deepEqual(outs.map((at, index)=>guest.u8(at
                    + (index === 2 || index === 5 ? width : 4))), Array(7).fill(0xee));
            };
            const { hr } = await table.endpoint(registered.endpoint)?.deliver({ kind: 'query',
                object: registered.object, iid: '{12345678-0000-0000-C000-000000000046}' }) ?? {};
            assert.equal(hr, 0);
            assert.ok(asked > 0);
            process.end();
        });
}
