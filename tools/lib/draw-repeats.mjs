/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much of a frame's drawing says again what the draw before it said, or the frame before: what
 * joining draws, binding less, or a recorded bundle could save. Counted at the browser's own calls
 * (`GPURenderPassEncoder`), put there from outside, so any API's draws are counted alike and the
 * engine is the one a player has. The counting takes time of its own: no frame rate of a run
 * counted is a measurement.
 */

import { setTimeout as sleep } from 'node:timers/promises';
import { CdpEndpoint } from './cdp.mjs';

/**
 * @typedef {object} DrawFigures
 * @property {number} frames  recordings (`GPUCommandEncoder.finish`) with a draw in them
 * @property {number} draws
 * @property {Record<string, number>} after  draws by what differs from the draw before in its
 *     pass: each in one, the first that holds
 * @property {Record<string, number>} calls  the browser's calls beside the draws
 * @property {number} again  draws the frame before had too, their uniforms' places aside
 * @property {number} againWhole  the same with every uniform at its place of then
 * @property {number} inOrder  those of `again` in the frame before's very place, from its start
 * @property {number} sameFrames  frames of which every draw was so
 * @property {number} groups  the bind groups each frame bound, told apart, added up
 * @property {Record<string, { writes: number, bytes: number, small: number }>} [writes]  the
 *     queue's writeBuffer calls by the buffer's label, its numbers aside; `small`, those under
 *     4 KiB. Absent where no queue was given
 */

/**
 * Runs in the thread that draws: wraps `scope`'s encoders and answers what takes the wraps off and
 * tells the figures.
 *
 * @param {any} scope
 * @param {any[]} [queues]  the devices' queues, for the writes: the engine's own watch has put its
 *     methods on them, past any wrap of the prototype
 * @returns {() => DrawFigures}
 */
export function countDraws(scope, queues = []){
    const pass = scope.GPURenderPassEncoder.prototype;
    const recording = scope.GPUCommandEncoder.prototype;
    /** @type {[any, string, Function][]} */
    const own = [];
    const wrap = (/** @type {any} */ on, /** @type {string} */ name, /** @type {Function} */ before)=>{
        const method = on[name];
        own.push([on, name, method]);
        on[name] = /** @this {any} */ function(/** @type {any[]} */ ...args){
            before(this, args);
            return method.apply(this, args);
        };
    };
    const ids = new WeakMap();
    let nextId = 1;
    const idOf = (/** @type {any} */ object)=>{
        if (!object)
        {
            return 0;
        }
        ids.has(object) || ids.set(object, nextId++);
        return ids.get(object);
    };
    const states = new WeakMap();
    const stateOf = (/** @type {any} */ encoder)=>{
        states.has(encoder) || states.set(encoder, { pipeline: 0, groups: [], offsets: [],
            vertices: [], starts: [], index: 0, indexStart: 0, rest: 0, last: null });
        return states.get(encoder);
    };
    const figures = { frames: 0, draws: 0, after: /** @type {Record<string, number>} */ ({
        'the first of its pass': 0, 'nothing but its range': 0, 'uniforms\' places alone': 0,
        'places in the same buffers': 0, 'other buffers': 0, 'other bind groups': 0,
        'a rectangle, reference or constant': 0, 'another pipeline': 0 }),
    calls: /** @type {Record<string, number>} */ ({}), again: 0, againWhole: 0, inOrder: 0,
    sameFrames: 0, groups: 0 };
    /** Bound since the last frame ended. @type {Set<number>} */
    const bound = new Set();
    const called = (/** @type {string} */ name)=>{
        figures.calls[name] = (figures.calls[name] ?? 0) + 1;
    };
    wrap(pass, 'setPipeline', (/** @type {any} */ on, /** @type {any[]} */ [pipeline])=>{
        called('setPipeline');
        stateOf(on).pipeline = idOf(pipeline);
    });
    wrap(pass, 'setBindGroup', (/** @type {any} */ on, /** @type {any[]} */ args)=>{
        const [at, group, offsets, from, count] = args;
        called('setBindGroup');
        const state = stateOf(on);
        state.groups[at] = idOf(group);
        bound.add(state.groups[at]);
        state.offsets[at] = offsets
            ? Array.from(from === undefined ? offsets : offsets.subarray(from, from + count)).join()
            : '';
    });
    wrap(pass, 'setVertexBuffer', (/** @type {any} */ on, /** @type {any[]} */ args)=>{
        const [at, buffer, start = 0] = args;
        called('setVertexBuffer');
        const state = stateOf(on);
        state.vertices[at] = idOf(buffer);
        state.starts[at] = start;
    });
    wrap(pass, 'setIndexBuffer', (/** @type {any} */ on, /** @type {any[]} */ args)=>{
        const [buffer, format, start = 0] = args;
        called('setIndexBuffer');
        const state = stateOf(on);
        state.index = `${idOf(buffer)}${format}`;
        state.indexStart = start;
    });
    for (const name of ['setViewport', 'setScissorRect', 'setStencilReference', 'setBlendConstant'])
    {
        wrap(pass, name, (/** @type {any} */ on, /** @type {any[]} */ args)=>{
            called(name);
            stateOf(on)[name] = args.map(arg=>(typeof arg === 'object'
                ? JSON.stringify(Object.values(arg)) : arg)).join();
        });
    }
    /** The frame's draws, and the last one's. @type {{ said: string, whole: string }[]} */
    let frame = [];
    /** @type {typeof frame} */
    let before = [];
    /** @param {string} name @param {any} on @param {any[]} args */
    const drawn = (name, on, args)=>{
        const state = stateOf(on);
        const now = { pipeline: state.pipeline, rest: `${state.setViewport}|${
            state.setScissorRect}|${state.setStencilReference}|${state.setBlendConstant}`,
        groups: state.groups.join(),
        offsets: state.offsets.join(';'), buffers: `${state.vertices}|${state.index}`,
        places: `${state.starts}|${state.indexStart}` };
        const { last } = state;
        const how = last === null ? 'the first of its pass'
            : now.pipeline !== last.pipeline ? 'another pipeline'
                : now.rest !== last.rest ? 'a rectangle, reference or constant'
                    : now.groups !== last.groups ? 'other bind groups'
                        : now.buffers !== last.buffers ? 'other buffers'
                            : now.places !== last.places ? 'places in the same buffers'
                                : now.offsets !== last.offsets ? 'uniforms\' places alone'
                                    : 'nothing but its range';
        figures.after[how]++;
        figures.draws++;
        state.last = now;
        const said = `${now.pipeline}/${now.rest}/${now.groups}/${now.buffers}/${now.places}/${name}${
            args.map(arg=>(typeof arg === 'object' ? idOf(arg) : arg))}`;
        frame.push({ said, whole: `${said}/${now.offsets}` });
    };
    ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect'].forEach(name=>
        wrap(pass, name, (/** @type {any} */ on, /** @type {any[]} */ args)=>drawn(name, on, args)));
    // Not at `submit`: other instruments of a run put their own on the queue, past any wrap here.
    wrap(recording, 'finish', ()=>{
        if (frame.length === 0)
        {
            return;
        }
        figures.frames++;
        figures.groups += bound.size;
        bound.clear();
        /** @type {Map<string, number>} */
        const had = new Map();
        for (const { said, whole } of before)
        {
            had.set(said, (had.get(said) ?? 0) + 1);
            had.set(`=${whole}`, (had.get(`=${whole}`) ?? 0) + 1);
        }
        const take = (/** @type {string} */ key)=>{
            const left = had.get(key) ?? 0;
            left > 0 && had.set(key, left - 1);
            return Number(left > 0);
        };
        let ordered = 0;
        while (ordered < frame.length && frame[ordered].said === before[ordered]?.said)
        {
            ordered++;
        }
        figures.inOrder += ordered;
        figures.sameFrames += Number(ordered === frame.length && ordered === before.length);
        for (const { said, whole } of frame)
        {
            figures.again += take(said);
            figures.againWhole += take(`=${whole}`);
        }
        before = frame;
        frame = [];
    });
    /** @type {NonNullable<DrawFigures['writes']>} */
    const writes = {};
    /** @param {any} on @param {any[]} args */
    const wrote = (on, args)=>{
        const [buffer, , data, from = 0, size] = args;
        const unit = ArrayBuffer.isView(data) ? (/** @type {any} */ (data).BYTES_PER_ELEMENT ?? 1)
            : 1;
        const bytes = size === undefined ? data.byteLength - from * unit : size * unit;
        const label = (buffer.label || 'no label').replace(/\d+/g, 'N');
        const one = writes[label] ??= { writes: 0, bytes: 0, small: 0 };
        one.writes++;
        one.bytes += bytes;
        one.small += Number(bytes < 4096);
    };
    queues.forEach(queue=>wrap(queue, 'writeBuffer', wrote));
    if (queues.length > 0)
    {
        /** @type {DrawFigures} */ (figures).writes = writes;
    }
    return ()=>{
        own.splice(0).reverse().forEach(([on, name, method])=>{
            on[name] = method;
        });
        return figures;
    };
}

/**
 * Has a thread's queues put where the counter finds them: nothing but the engine's own code holds
 * them, and the browser is asked for every object of their kind.
 *
 * @param {CdpEndpoint} cdp @param {string} session
 */
async function queuesOf(cdp, session){
    try
    {
        const { result } = await cdp.send('Runtime.evaluate',
            { expression: 'self.GPUQueue?.prototype' }, session);
        const { objects } = await cdp.send('Runtime.queryObjects',
            { prototypeObjectId: result.objectId }, session);
        await cdp.send('Runtime.callFunctionOn', { objectId: objects.objectId,
            functionDeclaration: 'function(){ self.__queues = [...this]; }' }, session);
    }
    catch {
        // A thread with no queue counts no writes, and says none.
    }
}

/**
 * The figures of every thread of the page that draws, over `seconds`. A connection of its own, so
 * what else is attached keeps its settings.
 *
 * @param {string} browserWs @param {string} pageUrl @param {number} seconds
 * @returns {Promise<{ thread: string, figures: DrawFigures }[]>}
 */
export async function drawsOf(browserWs, pageUrl, seconds){
    const cdp = new CdpEndpoint(browserWs);
    await cdp.open();
    try
    {
        const { targetInfos } = await cdp.send('Target.getTargets');
        const page = targetInfos.find((/** @type {any} */ one)=>one.type === 'page'
            && one.url === pageUrl);
        if (!page)
        {
            throw new Error(`no page ${pageUrl}`);
        }
        const { sessionId } = await cdp.send('Target.attachToTarget',
            { targetId: page.targetId, flatten: true });
        const attach = (/** @type {string} */ session)=>cdp.send('Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, session)
            .catch(()=>{});
        /** @type {[string, string][]} */
        const threads = [['page', sessionId]];
        cdp.on('Target.attachedToTarget', ({ sessionId: own, targetInfo })=>{
            if (targetInfo.type === 'worker')
            {
                threads.push([targetInfo.title || targetInfo.url, own]);
                attach(own);
            }
        });
        await attach(sessionId);
        await sleep(1000);
        const each = (/** @type {string} */ expression)=>Promise.all(threads.map(([, own])=>
            // One in a blocking wait answers when it wakes, or not in time.
            Promise.race([cdp.send('Runtime.evaluate', { expression, returnByValue: true }, own)
                .then((/** @type {any} */ { result })=>result?.value ?? null, ()=>null),
            sleep(3000, null)])));
        await Promise.all(threads.map(([, own])=>Promise.race([queuesOf(cdp, own), sleep(3000)])));
        await each(`self.GPURenderPassEncoder && !self.__drawsCounted
            && (self.__drawsCounted = (${countDraws})(self, self.__queues), delete self.__queues)`);
        await sleep(seconds * 1000);
        const told = await each(`(()=>{
            const told = self.__drawsCounted?.();
            delete self.__drawsCounted;
            return told ?? null;
        })()`);
        return threads.map(([thread], at)=>({ thread, figures: told[at] }))
            .filter(({ figures })=>figures?.draws > 0);
    }
    finally
    {
        cdp.close();
    }
}

/** The most labels told, by their writes. */
const LABELS = 12;

/** @param {DrawFigures} figures @returns {string[]} */
function describeWrites({ writes, frames }){
    if (writes === undefined)
    {
        return ['  writeBuffer: not measured, no queue was found'];
    }
    const labels = Object.entries(writes).sort((a, b)=>b[1].writes - a[1].writes);
    const line = (/** @type {string} */ name, /** @type {typeof labels} */ of)=>{
        const sum = (/** @type {'writes' | 'bytes' | 'small'} */ what)=>
            of.reduce((all, [, one])=>all + one[what], 0) / frames;
        return `${name}: ${sum('writes').toFixed(1)}, ${(sum('bytes') / 1024).toFixed(1)} KB,`
            + ` ${sum('small').toFixed(1)} of them under 4 KB`;
    };
    return [line('  writeBuffer a recording', labels),
        ...labels.slice(0, LABELS).map(one=>line(`    ${one[0]}`, [one])),
        ...labels.length > LABELS ? [line('    the rest', labels.slice(LABELS))] : []];
}

/** @param {{ thread: string, figures: DrawFigures }[]} threads @returns {string[]} */
export function describeDraws(threads){
    if (threads.length === 0)
    {
        return ['not measured: no thread of the page drew while it was looked at'];
    }
    return threads.flatMap(({ thread, figures })=>{
        const { frames, draws } = figures;
        if (frames === 0)
        {
            return [`${thread}: not measured: ${draws} draws, and no recording of them ended`];
        }
        const share = (/** @type {number} */ count)=>`${(count / draws * 100).toFixed(1)} %`;
        return [`${thread}: ${frames} recordings, ${(draws / frames).toFixed(1)} draws`
            + ` and ${(figures.groups / frames).toFixed(1)} bind groups each`,
        '  a draw differs from the one before it in',
        ...Object.entries(figures.after).map(([how, count])=>
            `    ${share(count).padStart(7)}  ${how}`),
        '  calls beside a draw: ' + Object.entries(figures.calls).map(([name, count])=>
            `${name} ${(count / draws).toFixed(2)}`).join(', '),
        `  of the recording before: ${share(figures.again)} said again wherever,`
            + ` ${share(figures.inOrder)} in its very place from the start,`
            + ` ${share(figures.againWhole)} with every uniform's place too;`
            + ` ${figures.sameFrames} recordings the same throughout`,
        ...describeWrites(figures)];
    });
}
