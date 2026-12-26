#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The count of wasm modules by thread (`tools/lib/wasm-modules.mjs`, `game.mjs --modules`) held to
 * what is known: one worker compiles modules and hands them to another, each lets some go, and
 * what each holds then, its bytes too, is what the script did - as it stands and once collected.
 *
 *     node tools/gates/wasm-modules-gate.mjs        npm run cdp:modules
 */

import { createServer } from 'node:http';
import { launch, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint } from '../lib/cdp.mjs';
import { describeModules, watchModules } from '../lib/wasm-modules.mjs';

/** Modules made, those the maker keeps and those the other thread does; each of its own length. */
const [MADE, MAKER_KEEPS, TAKER_KEEPS] = [40, 10, 25];

const MAKER = `
const leb = n=>{ const out = []; do { const b = n & 127; n >>>= 7; out.push(n ? b | 128 : b); }
    while (n); return out; };
const section = (id, body)=>[id, ...leb(body.length), ...body];
const build = n=>{
    const name = [...new TextEncoder().encode('f' + n)];
    const body = [0, ...new Array(2000 + n).fill(1), 0x41, 1, 0x0b];
    return Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, ...section(1, [1, 0x60, 0, 1, 0x7f]),
        ...section(3, [1, 0]), ...section(7, [1, ...leb(name.length), ...name, 0, 0]),
        ...section(10, [1, ...leb(body.length), ...body])]);
};
globalThis.kept = [];
globalThis.lengths = [];
const taker = new Worker('/taker.js');
taker.onmessage = ()=>postMessage('ready');
for (let n = 0; n < ${MADE}; n++) {
    const bytes = build(n);
    const module = new WebAssembly.Module(bytes);
    if (!(module instanceof WebAssembly.Module) || module.constructor !== WebAssembly.Module)
        throw new Error('a program tells the probe is there');
    kept.push(module);
    lengths.push(bytes.length);
    taker.postMessage({ batch: [{ n, module }] });
}
globalThis.letGo = ()=>{ kept.length = ${MAKER_KEEPS}; return lengths; };
taker.postMessage('letGo');`;

const TAKER = `
globalThis.kept = [];
onmessage = ({ data })=>{
    if (data === 'letGo') { kept.length = ${TAKER_KEEPS}; postMessage('done'); return; }
    const { n, module } = data.batch[0];
    const instance = new WebAssembly.Instance(module);
    if (instance.exports['f' + n]() !== 1) throw new Error('it does not run');
    kept.push([module, instance]);
};`;

const server = createServer((request, response)=>{
    const script = { '/maker.js': MAKER, '/taker.js': TAKER }[request.url ?? ''];
    response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
    response.end(script ?? '<title>modules</title>');
}).listen(0, '127.0.0.1');
await new Promise(resolve=>server.once('listening', resolve));
const browser = await launch();
/** @type {string[]} */
const wrong = [];
/** @param {string} what @param {unknown} got @param {unknown} due */
const same = (what, got, due)=>{
    const ok = JSON.stringify(got) === JSON.stringify(due);
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}: ${JSON.stringify(got)}${
        ok ? '' : `, due ${JSON.stringify(due)}`}`);
    ok || wrong.push(what);
};
const cdp = new CdpEndpoint(browser.browserWs);
try
{
    await cdp.open();
    const port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
    const { targetId } = await cdp.send('Target.createTarget',
        { url: `http://127.0.0.1:${port}/` });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const watch = await watchModules(cdp, sessionId);
    /** @type {string | undefined} */
    let maker;
    cdp.on('Target.attachedToTarget', params=>{
        maker ??= params.targetInfo.url.endsWith('/maker.js') ? params.sessionId : undefined;
    });
    /** @param {string} expression @param {string} [session] */
    const evaluate = async(expression, session = sessionId)=>(await cdp.send('Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true }, session)).result.value;
    await evaluate(`new Promise((resolve, reject)=>{
        globalThis.maker = new Worker('/maker.js');
        maker.onmessage = resolve;
        maker.onerror = e=>reject(new Error(e.message));
    }).then(()=>0)`);
    /** @type {number[]} */
    const lengths = await evaluate('letGo()', maker);
    const bytes = (/** @type {number} */ count)=>
        lengths.slice(0, count).reduce((sum, one)=>sum + one, 0);
    const run = await watch.look();
    const { threads } = run;
    console.log(describeModules(run).join('\n'));
    const of = (/** @type {string} */ name)=>/** @type {any} */ (
        threads.find(one=>one.thread.startsWith(name)));
    same('threads', threads.length, 3);
    const held = (/** @type {number} */ modules, /** @type {number} */ instances)=>
        ({ modules, instances, bytes: bytes(modules), unsized: 0 });
    same('the maker, as it stands', of('maker').before, held(MADE, 0));
    same('the maker, collected', of('maker').after, held(MAKER_KEEPS, 0));
    same('the taker, as it stands', of('taker').before, held(MADE, MADE));
    same('the taker, collected', of('taker').after, held(TAKER_KEEPS, TAKER_KEEPS));
    same('the browser\'s own count', [of('maker').walked, of('taker').walked],
        [{ modules: MAKER_KEEPS, instances: 0 }, { modules: TAKER_KEEPS, instances: TAKER_KEEPS }]);
    same('in all, each once', [run.before, run.after], [{ modules: MADE, bytes: bytes(MADE) },
        { modules: TAKER_KEEPS, bytes: bytes(TAKER_KEEPS) }]);
    same('made and come', [of('maker').made, of('maker').came, of('taker').made, of('taker').came],
        [MADE, 0, 0, MADE]);
}
finally
{
    cdp.close?.();
    await shutdown(browser);
    server.close();
}
console.log(wrong.length === 0 ? 'wasm modules gate: every thread as it is known to be'
    : `wasm modules gate: ${wrong.length} wrong`);
process.exitCode = wrong.length === 0 ? 0 : 1;
