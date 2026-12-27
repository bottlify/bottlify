/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** GL wire adapter. The game thread answers queries of its own model. Only
 * requests for device results (e.g. readback) travel in the opposite direction. */
import { GL_COMMANDS } from '../../opengl/commands.js';
import { playedOpengl } from '../../remote/opengl.js';

const extras = { glTexImage2D: 1000, glCompressedTexImage2DARB: 1001, glProgramStringARB: 1002,
    glCopyTexImage2D: 1003, swap: 1005, glReadPixels: 1006,
    resize: 1007 };
const floatFrom = { glColor3f: 0, glColor4f: 0, glClearColor: 0, glPolygonOffset: 0,
    glAlphaFunc: 1, glTexGenf: 2, glTexParameterf: 2 };
const slot = name=>GL_COMMANDS.commandSlot(name);
const known = new Map(Object.keys(GL_COMMANDS.COMMANDS).map(n=>[slot(n), n]));
const KB = 1024;

export function rustPlayer(services, module, createDevice){
    return playedOpengl(given=>{
        const { run } = given;
        const contexts = new Set();
        let latest;
        let failure = null;
        const report = ()=>({ rust: latest?.stats(), failure });
        given.liveDump?.devices.add(report);
        const abort = e=>{
            if (!failure)
            {
                failure = String(e.stack ?? e);
                console.error('OpenGL WASM stopped', failure);
                given.divergence?.(failure, 'loss');
            }
            throw e;
        };
        function create(){
            const memory = run.memory;
            const size = 1152 * KB;
            const base = run.place(size, { name: 'gl' });
            const state = base + 64 * KB;
            let cap = 64 * KB;
            let at = base + 1088 * KB;
            let scratch = 0;
            let device;
            let returned;
            let names = 0;
            let buffers = 0;
            const words = new Uint32Array(memory.buffer, state, 262144);
            const floats = new Float32Array(memory.buffer, state, 262144);
            let input;
            let view;
            const grow = bytes=>{
                if (bytes > cap)
                {
                    if (scratch)
                    {
                        run.give(scratch);
                    }
                    cap = Math.ceil(bytes / 65536) * 65536;
                    scratch = at = run.place(cap, { name: 'gl' });
                    input = null;
                }
                if (!input)
                {
                    input = new Uint8Array(memory.buffer, at, cap);
                    view = new Uint32Array(memory.buffer, at, cap / 4);
                }
            };
            grow(0);
            const instance = new WebAssembly.Instance(module, { env: {
                memory, __memory_base: base, __table_base: 0,
                __stack_pointer: new WebAssembly.Global({ value: 'i32', mutable: true }, state),
                emit(op, address, length, mode){
                    const result = device.issue(op, view, (address - at) >>> 2, length, mode);
                    if (op === 12)
                    {
                        returned = result;
                    }
                    return op === 13 ? result : 0;
                },
            } });
            const wasm = instance.exports;
            wasm.__wasm_apply_data_relocs?.();
            const execute = (length, mode)=>{
                if (failure)
                {
                    throw new Error(failure);
                }
                const calls = wasm.play(state, at, length, mode);
                if (calls < 0)
                {
                    const op = -calls - 2;
                    throw new Error('Rejected GL command ' + (known.get(op) ?? op));
                }
                return calls;
            };
            function direct(op, args){
                try
                {
                    const name = known.get(op);
                    const fp = floatFrom[name];
                    const double = name === 'glClearDepth' || name === 'glDepthRange';
                    let k = 2;
                    view[0] = op;
                    for (let i = 0; i < args.length; i++)
                    {
                        const value = args[i];
                        if (Array.isArray(value) || ArrayBuffer.isView(value))
                        {
                            view[k++] = 0;
                            new Float32Array(memory.buffer, at + k * 4, value.length).set(value);
                            k += value.length;
                        }
                        else if (double)
                        {
                            new DataView(memory.buffer, at + k*4, 8).setFloat64(0, value, true);
                            k += 2;
                        }
                        else if (i >= fp)
                        {
                            new Float32Array(memory.buffer, at + k*4, 1)[0] = value;
                            k++;
                        }
                        else
                        {
                            view[k++] = value;
                        }
                    }
                    view[1] = k * 4;
                    returned = undefined;
                    execute(k, 3);
                    return returned;
                }
                catch (e){
                    return abort(e);
                }
            }
            const context = {
                prepare(){},
                attach({ width, height }){
                    if (device)
                    {
                        direct(1007, [width, height]);
                        return;
                    }
                    wasm.init(state, width, height);
                    device = createDevice(given, words, floats, wasm);
                },
                commands(pieces){
                    try
                    {
                        let made = 0;
                        const { records, base: offset, cuts, cutsAt, marks, marksAt,
                            count } = pieces;
                        for (let k = 0; k < count; k++)
                        {
                            const i = cutsAt + k * 2;
                            const start = offset + cuts[i];
                            const end = offset + cuts[i+1];
                            if (start === end)
                            {
                                continue;
                            }
                            if (start < 0 || end < start || end > records.byteLength
                                || (end - start) % 4)
                            {
                                throw new Error('invalid GL piece');
                            }
                            grow(end - start);
                            input.set(records.subarray(start, end));
                            made += execute((end - start) / 4, marks[marksAt+k]);
                        }
                        return made;
                    }
                    catch (e){
                        return abort(e);
                    }
                },
                glProgramEnvParameter4fARB(...args){
                    return direct(slot('glProgramEnvParameter4fvARB'),
                        args.length === 3 ? args : [args[0], args[1], args.slice(2)]);
                },
                glProgramLocalParameter4fARB(...args){
                    return direct(slot('glProgramLocalParameter4fvARB'),
                        args.length === 3 ? args : [args[0], args[1], args.slice(2)]);
                },
                // The direct transport normalises scalar texture calls to vector methods.
                glTexEnvfv(target, key, values){
                    return key === 0x2201
                        ? direct(slot('glTexEnvfv'), [target, key, values])
                        : direct(slot('glTexEnvi'), [target, key, values[0]]);
                },
                glTexGenfv(target, key, values){
                    return direct(slot('glTexGenf'), [target, key, values[0]]);
                },
                glTexParameterfv(target, key, values){
                    return key === 0x1004 ? direct(1004, [target, key, values])
                        : direct(slot('glTexParameterf'), [target, key, values[0]]);
                },
                glGenBuffersARB(count){
                    buffers += count;
                },
                glGenTextures(count){
                    names += count;
                },
                // The reply went to the caller on the recording thread.
                glGetString(){},
                glGetIntegerv(){},
                glGetFloatv(){},
                errorCause(){},
                flushDevice(){ device?.flush(); },
                destroy(){
                    if (contexts.delete(context))
                    {
                        device?.close();
                        if (scratch)
                        {
                            run.give(scratch);
                        }
                        run.give(base);
                        context.destroyed = true;
                    }
                },
                destroyed: false,
                stats: ()=>({ names, buffers, draws: words[62], swaps: words[63],
                    ...device?.stats() }),
            };
            for (const name of known.values())
            {
                if (!(name in context))
                {
                    context[name] = (...args)=>direct(slot(name), args);
                }
            }
            for (const [name, op] of Object.entries(extras))
            {
                context[name] = (...args)=>direct(op, args);
            }
            contexts.add(context);
            latest = context;
            return context;
        }
        return {
            CreateContext: create,
            Swap(context){
                context.swap();
                given.keep?.frame();
                return true;
            },
            Present(){
                const held = given.frameQueued?.(Promise.resolve());
                return held ? held.then(()=>1) : 1;
            },
            ForgetDrawable(){},
            diagnostics: report,
            close(){
                given.liveDump?.devices.delete(report);
                for (const context of contexts)
                {
                    context.destroy();
                }
            },
        };
    }, services);
}
