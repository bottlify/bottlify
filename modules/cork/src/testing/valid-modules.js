/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * valid-modules - a wasm module the engine calls invalid fails the test it is met in. The runtime
 * leaves such code to the interpreter, which answers right: a test went green over an emitter most
 * of whose modules were refused. Asked at the engine's own calls, so no test has to look.
 */

/** Whether modules are made invalid on purpose here (`refused-module.test.js`). */
let expected = false;
export const expectInvalid = ()=>{
    expected = true;
};

/** Whether the bytes begin as a module does: others are a test's of what is none.
 * @param {any} bytes */
const isModule = bytes=>{
    const view = ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset,
        bytes.byteLength) : new Uint8Array(bytes);
    return view[0] === 0 && view[1] === 0x61 && view[2] === 0x73 && view[3] === 0x6d;
};

/** Thrown past whoever caught the refusal, for the runner to lay it on the test that runs.
 * @param {unknown} error @param {any} bytes */
const told = (error, bytes)=>{
    if (error instanceof WebAssembly.CompileError && !expected && isModule(bytes))
    {
        const { stack } = new Error();
        queueMicrotask(()=>{
            throw new Error(`the wasm engine calls a module invalid: ${error.message}\n${stack}`);
        });
    }
};

/** Watches this thread's compiles. */
export function watchModules(){
    const wasm = /** @type {any} */ (WebAssembly);
    for (const name of ['compile', 'instantiate'])
    {
        const own = wasm[name];
        wasm[name] = (/** @type {any[]} */ ...asked)=>{
            const answer = own.apply(wasm, asked);
            answer.catch((/** @type {unknown} */ error)=>told(error, asked[0]));
            return answer;
        };
    }
    wasm.Module = new Proxy(wasm.Module, { construct(own, asked, by){
        try
        {
            return Reflect.construct(own, asked, by);
        }
        catch (e){
            told(e, asked[0]);
            throw e;
        }
    } });
}
