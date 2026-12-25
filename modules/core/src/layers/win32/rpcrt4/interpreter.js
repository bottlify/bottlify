/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter of an `-Oicf` proxy and stub: a procedure's format string
 * says where each argument is on the stack and what it is, and the NDR engine
 * is taken through them, as an `-Os` stub's own code does it. MIDL has no
 * other kind for a 64-bit process. A failure of a proxy's call is thrown to
 * its caller, which answers it as an HRESULT. Only the interpreter's second
 * version is here (NT 4 SP3 on); pipes and asynchronous calls are refused.
 */

import * as layouts from './layouts.js';
import { CORRELATION_BYTES, ROBUST_CORRELATION_BYTES } from './ndr.js';
import { FC, POINTER, POINTER_TYPES } from './ndr-format.js';
import { RPC_STATUS, RpcException } from './rpc-status.js';

/** A procedure's interpreter flags, its second byte. */
const OI_HAS_RPCFLAGS = 0x08;
const OI_V2 = 0x20;

/** INTERPRETER_OPT_FLAGS, and the extension's INTERPRETER_OPT_FLAGS2. */
const OPT_HAS_PIPES = 0x08;
const OPT_ASYNC = 0xa0;
const OPT_HAS_EXTENSIONS = 0x40;
const OPT2_NEW_CORRELATION = 0x01;

/** The bytes a handle's description takes, where a procedure's first argument is one. */
const HANDLE_BYTES = new Map([[0x30, 6], [0x31, 6], [0x32, 4]]);

/** PARAM_ATTRIBUTES. */
const PARAM = Object.freeze({
    IN: 0x08,
    OUT: 0x10,
    RETURN: 0x20,
    BASE_TYPE: 0x40,
    BY_VALUE: 0x80,
    SIMPLE_REF: 0x100,
});

/** The base types a procedure's answer is not read as: they are not in EAX, or not whole.
 * @type {Set<number>} */
const WIDE_ANSWERS = new Set([FC.HYPER, FC.FLOAT, FC.DOUBLE]);

/** What the guarded call of a method that raised answers: RPC_E_SERVERFAULT. */
const SERVER_FAULT = 0x80010105;

/**
 * An argument: where it is on the stack, its description (a base type's one
 * character) and that one's first character. `byValue`: the stack holds the
 * value itself, not where it is; `simpleRef`: a pointer that is never NULL,
 * `format` what it points at.
 *
 * @typedef {{ offset: number, format: number, fc: number, in: boolean, out: boolean,
 *     base: boolean, byValue: boolean, simpleRef: boolean }} Parameter
 */

/**
 * @typedef {Object} Procedure
 * @property {number} number
 * @property {number} stackBytes      The arguments' bytes, `this` included.
 * @property {number} correlation     A correlation descriptor's bytes in its formats.
 * @property {Parameter[]} parameters
 * @property {Parameter | null} result
 */

/**
 * How a client's call travels: a proxy's channel.
 *
 * @typedef {Object} Carrier
 * @property {(message: number) => Promise<void>} getBuffer  Room for what was sized.
 * @property {(message: number) => Promise<void>} sendReceive
 * @property {(message: number) => Promise<void>} freeBuffer
 */

/**
 * @typedef {Object} InterpreterHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {ReturnType<typeof import('./ndr.js').createNdr>} ndr
 * @property {ReturnType<typeof import('./messages.js').createMessages>} messages
 * @property {(entry: number, args: (number | bigint)[], thread: unknown) => Promise<number>} call
 *     A method called so that an exception in it answers RPC_E_SERVERFAULT.
 */

/** @param {InterpreterHost} host */
export function createInterpreter(host){
    const { guest, ndr, messages } = host;
    const width = /** @type {4 | 8} */ (guest.pointerSize);
    const RPC_BYTES = layouts.RPC_MESSAGE.sizeOf(width);
    const STUB_BYTES = layouts.STUB_MESSAGE.sizeOf(width) + layouts.STUB_MESSAGE_ROOM;
    const FORMAT_TYPES = layouts.STUB_DESC.offsetOf('FORMAT_TYPES', width);

    /**
     * What a format string says, read at each call: a proxy DLL unloads
     * (NdrDllCanUnloadNow), and another's strings may lie where its own did.
     *
     * @param {number} format  The procedure's format string.
     * @param {number} descriptor  Its MIDL_STUB_DESC.
     * @returns {Procedure}
     */
    const procedureAt = (format, descriptor)=>{
        const handle = guest.u8(format);
        const flags = guest.u8(format + 1);
        let at = format + 2 + ((flags & OI_HAS_RPCFLAGS) !== 0 ? 4 : 0);
        const number = guest.u16(at);
        const stackSize = guest.u16(at + 2);
        at += 4;
        if (handle === 0)
        {
            at += HANDLE_BYTES.get(guest.u8(at)) ?? 0;
        }
        if ((flags & OI_V2) === 0)
        {
            throw ndr.unsupported('a procedure of the first NDR interpreter (-Oi)');
        }
        const options = guest.u8(at + 4);
        const count = guest.u8(at + 5);
        at += 6;
        if ((options & (OPT_HAS_PIPES | OPT_ASYNC)) !== 0)
        {
            throw ndr.unsupported('a procedure with pipes, or an asynchronous one');
        }
        let correlation = CORRELATION_BYTES;
        if ((options & OPT_HAS_EXTENSIONS) !== 0)
        {
            correlation = (guest.u8(at + 1) & OPT2_NEW_CORRELATION) !== 0
                ? ROBUST_CORRELATION_BYTES : CORRELATION_BYTES;
            at += guest.u8(at);
        }
        const types = guest.ptr(descriptor + FORMAT_TYPES);
        /** @type {Parameter[]} */
        const parameters = [];
        /** @type {Parameter | null} */
        let result = null;
        for (let index = 0; index < count; index++, at += 6)
        {
            const attributes = guest.u16(at);
            const base = (attributes & PARAM.BASE_TYPE) !== 0;
            const described = base ? at + 4 : types + guest.u16(at + 4);
            const parameter = {
                offset: guest.u16(at + 2),
                format: described,
                fc: guest.u8(described),
                in: (attributes & PARAM.IN) !== 0,
                out: (attributes & PARAM.OUT) !== 0,
                base,
                byValue: (attributes & PARAM.BY_VALUE) !== 0,
                simpleRef: (attributes & PARAM.SIMPLE_REF) !== 0,
            };
            if ((attributes & PARAM.RETURN) === 0)
            {
                parameters.push(parameter);
            }
            else if (base && !WIDE_ANSWERS.has(parameter.fc))
            {
                result = parameter;
            }
            else
            {
                throw ndr.unsupported('a procedure that returns more than a dword');
            }
        }
        return { number, stackBytes: result?.offset ?? stackSize, correlation, parameters,
            result };
    };

    /** Whether the stack slot is the value: a number, or a structure passed whole.
     * @param {Parameter} parameter */
    const isInSlot = parameter=>parameter.byValue || (parameter.base && !parameter.simpleRef);

    /**
     * What the engine's passes are given for an argument: where its value is,
     * or the pointer itself.
     *
     * @param {Parameter} parameter @param {number} frame
     */
    const valueOf = (parameter, frame)=>{
        const slot = frame + parameter.offset;
        if (isInSlot(parameter))
        {
            return slot;
        }
        const pointer = guest.ptr(slot);
        if (pointer === 0 && parameter.simpleRef)
        {
            throw new RpcException(RPC_STATUS.X_NULL_REF_POINTER,
                `a null [ref] argument at stack offset ${parameter.offset}`);
        }
        return pointer;
    };

    /**
     * Blocks for one call - its messages, its frame - zeroed, freed together.
     *
     * @param {number[]} sizes
     * @param {(blocks: number[]) => Promise<number>} body
     */
    const withBlocks = async(sizes, body)=>{
        /** @type {number[]} */
        const blocks = [];
        try
        {
            for (const size of sizes)
            {
                const at = host.allocate(size);
                if (at === 0)
                {
                    throw new RpcException(RPC_STATUS.S_OUT_OF_MEMORY);
                }
                guest.fill(at, 0, size);
                blocks.push(at);
            }
            return await body(blocks);
        }
        finally
        {
            blocks.forEach(at=>host.free(at));
        }
    };

    /**
     * Sizes and then writes what `parameters` hold into a buffer `room` gets.
     *
     * @param {import('./ndr.js').NdrCall} call
     * @param {{ parameter: Parameter, memory: number }[]} values
     * @param {() => Promise<void>} room
     */
    const send = async(call, values, room)=>{
        messages.setStub(call.message, { BUFFER_LENGTH: 0 });
        for (const { parameter, memory } of values)
        {
            await ndr.bufferSize(call, memory, parameter.format);
        }
        await room();
        for (const { parameter, memory } of values)
        {
            await ndr.marshall(call, memory, parameter.format);
        }
    };

    /**
     * A client's call: the arguments at `frame` sent, the [out] ones and the
     * result read back. A failure is thrown, the [out] arguments cleared and the
     * [in, out] ones left the caller's, as COM's memory management rules have both.
     *
     * @param {{ descriptor: number, format: number, frame: number, thread: unknown,
     *     carrier: (message: number, rpc: number) => Carrier }} request
     * @returns {Promise<number>}
     */
    const clientCall = ({ descriptor, format, frame, thread, carrier })=>
        withBlocks([STUB_BYTES, RPC_BYTES, 8], async([message, rpc, answer])=>{
            const procedure = procedureAt(format, descriptor);
            const { parameters, result } = procedure;
            const call = { message, thread };
            messages.request(rpc, descriptor, procedure.number);
            messages.initialize(message, rpc, descriptor, true);
            messages.setStub(message, { STACK_TOP: frame });
            ndr.begin(message, procedure.correlation);
            const carried = carrier(message, rpc);
            const outs = parameters.filter(parameter=>parameter.out);
            /** @param {Parameter[]} cleared */
            const clear = async cleared=>{
                for (const parameter of cleared)
                {
                    await ndr.clearOut(call, parameter.format, guest.ptr(frame + parameter.offset));
                }
            };
            const outOnly = outs.filter(parameter=>!parameter.in);
            try
            {
                // What the caller's variables held is no value of the call's.
                await clear(outOnly.filter(parameter=>!parameter.base));
                await send(call, parameters.filter(parameter=>parameter.in)
                    .map(parameter=>({ parameter, memory: valueOf(parameter, frame) })),
                ()=>carried.getBuffer(message));
                await carried.sendReceive(message);
                for (const parameter of outs)
                {
                    if (parameter.base)
                    {
                        ndr.simple(call, valueOf(parameter, frame), parameter.fc, 'unmarshall');
                    }
                    else
                    {
                        await ndr.unmarshall(call, frame + parameter.offset, parameter.format,
                            false);
                    }
                }
                if (result)
                {
                    ndr.simple(call, answer, result.fc, 'unmarshall');
                }
                return guest.i32(answer);
            }
            catch (e){
                if (e instanceof RpcException)
                {
                    await clear(outOnly);
                }
                throw e;
            }
            finally
            {
                await carried.freeBuffer(message);
                ndr.end(message);
            }
        });

    /**
     * The arguments of a frame as a guest call takes them: its dwords, or its
     * quadwords, a floating-point one the same bits its register is loaded with.
     *
     * @param {number} frame @param {number} bytes
     * @returns {(number | bigint)[]}
     */
    const argumentsAt = (frame, bytes)=>Array.from({ length: bytes / width }, (_, index)=>
        (width === 4 ? guest.u32(frame + index * 4) : guest.u64(frame + index * 8)));

    /**
     * Room for an [out] argument the method fills: what its pointer points
     * at, and the argument that pointer.
     *
     * @param {import('./ndr.js').NdrCall} call @param {Parameter} parameter @param {number} slot
     */
    const giveRoom = async(call, parameter, slot)=>{
        const { fc, format } = parameter;
        const refers = !parameter.simpleRef && POINTER_TYPES.has(fc);
        const deref = refers && (guest.u8(format + 1) & POINTER.DEREF) !== 0;
        const bytes = deref ? width : ndr.roomToFill(call, refers ? ndr.pointeeOf(format) : format);
        guest.setPtr(slot, await ndr.allocate(call, bytes));
    };

    /**
     * A server's call: the request's arguments laid out, the method run, the
     * reply left in the RPC message, all made for the call freed. `thunk` is a
     * [call_as] method's, called on the stub message in the method's place.
     *
     * @param {{ descriptor: number, format: number, rpc: number, channel: number,
     *     target: number, method: number, thunk: number, thread: unknown,
     *     getBuffer: (message: number) => Promise<void> }} request
     * @returns {Promise<number>}
     */
    const serverCall = async({ descriptor, format, rpc, channel, target, method, thunk, thread,
        getBuffer })=>{
        const procedure = procedureAt(format, descriptor);
        const { parameters, result, stackBytes } = procedure;
        return withBlocks([STUB_BYTES, stackBytes + 16, width], async([message, frame, cell])=>{
            const call = { message, thread };
            messages.initialize(message, rpc, descriptor, false);
            messages.setStub(message, { REUSE_BUFFER: 1, CHANNEL: channel, STACK_TOP: frame });
            messages.takeBuffer(message);
            ndr.begin(message, procedure.correlation);
            guest.setPtr(frame, target);
            try
            {
                for (const parameter of parameters.filter(one=>one.in))
                {
                    const slot = frame + parameter.offset;
                    if (parameter.base && !parameter.simpleRef)
                    {
                        ndr.simple(call, slot, parameter.fc, 'unmarshall');
                        continue;
                    }
                    if (parameter.byValue)
                    {
                        guest.setPtr(cell, slot);
                    }
                    await ndr.unmarshall(call, parameter.byValue ? cell : slot, parameter.format,
                        false);
                }
                for (const parameter of parameters.filter(one=>one.out && !one.in))
                {
                    await giveRoom(call, parameter, frame + parameter.offset);
                }
                const answered = thunk === 0
                    ? await host.call(method, argumentsAt(frame, stackBytes), thread)
                    : await host.call(thunk, [message], thread);
                if ((answered >>> 0) === SERVER_FAULT)
                {
                    throw new RpcException(SERVER_FAULT, 'the method raised an exception');
                }
                const answer = frame + stackBytes;
                if (thunk === 0)
                {
                    guest.set32(answer, answered);
                }
                const values = parameters.filter(parameter=>parameter.out)
                    .map(parameter=>({ parameter, memory: valueOf(parameter, frame) }));
                await send(call, result ? [...values, { parameter: result, memory: answer }]
                    : values, ()=>getBuffer(message));
                messages.setRpc(rpc, { BUFFER_LENGTH:
                    messages.stub(message, 'BUFFER') - messages.rpc(rpc, 'BUFFER') });
                return 0;
            }
            finally
            {
                await freeArguments(call, parameters, frame);
                ndr.end(message);
            }
        });
    };

    /**
     * What the call's arguments hold, and the blocks they are in.
     *
     * @param {import('./ndr.js').NdrCall} call @param {Parameter[]} parameters
     * @param {number} frame
     */
    const freeArguments = async(call, parameters, frame)=>{
        for (const parameter of parameters)
        {
            const slot = frame + parameter.offset;
            const memory = isInSlot(parameter) ? slot : guest.ptr(slot);
            await ndr.free(call, memory, parameter.format);
            if (!isInSlot(parameter))
            {
                await ndr.releaseMade(call, memory);
            }
        }
    };

    /**
     * How the bridge takes a stubless method's arguments: `this`, and then a
     * dword at a time, or at 64 bits each argument's slot as two, a
     * floating-point one from its register.
     *
     * @param {Procedure} procedure
     */
    const declarationOf = ({ stackBytes, parameters })=>{
        if (width === 4)
        {
            return { argBytes: stackBytes };
        }
        const slots = stackBytes / 8 - 1;
        /** @type {Record<number, 'f64'>} */
        const floats = {};
        for (const { base, simpleRef, fc, offset } of parameters)
        {
            if (base && !simpleRef && (fc === FC.FLOAT || fc === FC.DOUBLE))
            {
                floats[offset / 4 - 1] = 'f64';
            }
        }
        return { argBytes: 4 + slots * 8, addresses: [0], floats,
            quadwords: Array.from({ length: slots }, (_, index)=>1 + index * 2)
                .filter(word=>!floats[word]) };
    };

    return {
        procedureAt,
        clientCall,
        serverCall,
        declarationOf,

        /**
         * Runs `body` with a frame of a stubless method's arguments, as the
         * caller's stack would have them.
         *
         * @param {number[]} args  As `declarationOf` has them taken.
         * @param {(frame: number) => Promise<number>} body
         */
        withFrame: (args, body)=>{
            const words = args.length;
            return withBlocks([width === 4 ? words * 4 : 8 + (words - 1) * 4], ([frame])=>{
                guest.setPtr(frame, args[0]);
                for (let index = 1; index < words; index++)
                {
                    guest.set32(frame + width + (index - 1) * 4, args[index]);
                }
                return body(frame);
            });
        },
    };
}
