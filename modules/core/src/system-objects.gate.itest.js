/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the run's named objects: seeded programs of three processes
 * over two threads - one beside the run's table, two in a worker sharing its
 * link - against a plain model of what Windows answers. After every step the
 * answers, what every thread's wait says and the state of every named object
 * are the model's.
 *
 * Two threads at once make more than one order right: a wait given up as the
 * object is signalled, a create as the name's last handle closes, a worker
 * ended with a call under way. The gate takes the order the answers show, and
 * fails where no order gives them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { createMemory } from '@bottlify/cellar';
import { objectHandlers } from './system-objects.js';
import { RunNames } from './system/object-names.js';
import { tellOpen } from './system/link-tell.js';
import { createNamedObjects } from './layers/win32/kernel32/named-objects.js';
import { GateProcess, ownOf } from './system-objects.process.fixture.js';
import { ObjectsModel } from './system-objects.model.fixture.js';

/** @typedef {import('./system-objects.process.fixture.js').Step} Step */

const FIXTURE = new URL('./system-objects.gate.worker.fixture.js', import.meta.url);
const SEEDS = Number(process.env.GATE_SEEDS ?? 12);
const FIRST = Number(process.env.GATE_FIRST ?? 1);
const STEPS = 250;
const NAMES = ['Ready', 'Guard', 'Slots', 'Turn'];
const KINDS = ['event', 'mutex', 'semaphore'];
const BESIDE = 'beside';
const ACROSS = ['parent', 'child'];

/** @param {number} seed */
const randomOf = seed=>{
    let state = Math.imul(seed, 0x9e3779b1) | 1;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % below;
    };
};

const turn = ()=>new Promise(resolve=>{ setImmediate(resolve); });

/** The run, the process beside its table, and the two across a link to a worker. */
class Machines {
    /** @param {import('@bottlify/cellar').MemoryHandle} run @param {() => number} threadId */
    constructor(run, threadId){
        this.run = run;
        this.table = new RunNames(run);
        this.threadId = threadId;
        /** @type {any} */
        this.worker = null;
        this.startBeside();
    }

    startBeside(){
        const threads = [this.threadId(), this.threadId()];
        this.beside = new GateProcess(BESIDE, threads,
            ()=>createNamedObjects({ table: this.table, run: this.run }), this.run);
        return threads;
    }

    async startWorker(){
        const { run, table } = this;
        /** @type {import('@bottlify/cellar').Link} */
        let link;
        const { objects, join, dispose } = objectHandlers({ table, run,
            wake: (threadId, token)=>void tellOpen(link, 'kernel', 'wake', [threadId, token]) });
        const worker = new Worker(FIXTURE);
        /** @type {(value?: any) => void} */
        let ready = ()=>{};
        const came = new Promise((resolve, reject)=>{
            ready = resolve;
            worker.once('error', reject);
        });
        ({ link } = await run.attach(worker, { extra: { names: join() },
            handlers: { objects, gate: { ready } } }));
        const serving = link.serve().catch(()=>{});
        await came;
        this.worker = { link, worker, dispose, serving };
    }

    /** @param {string} process */
    async start(process){
        const threads = [this.threadId(), this.threadId()];
        await this.across('start', process, threads);
        return threads;
    }

    /** @param {string} method @param {any[]} args @returns {Promise<any>} */
    across(method, ...args){
        return this.worker.link.call('gate', method, args);
    }

    /** The worker gone as it stands, its processes with it; what the run does then is the caller's. */
    async endWorker(){
        const { worker, serving, dispose } = this.worker;
        await this.run.end(worker);
        await serving;
        dispose();
        this.worker = null;
    }

    /** What every thread sees, and every named object as it is. */
    async look(){
        const across = this.worker ? await this.across('look') : [];
        /** @type {any} */
        const names = {};
        for (const [name, { kind, object, refs }] of this.table)
        {
            if (KINDS.includes(kind))
            {
                names[name] = { kind, refs, waiters: object.waiters.list().map(idOf),
                    ...kind === 'event' ? { signalled: object.signalled }
                        : kind === 'semaphore' ? { count: object.count }
                            : { owner: object.owner ? idOf(object.owner) : null,
                                recursion: object.recursion, abandoned: object.abandoned } };
            }
        }
        const threads = [.../** @type {GateProcess} */ (this.beside).look(), ...across]
            .sort(([one], [other])=>one - other);
        return { threads, names };
    }
}
const idOf = (/** @type {any} */ thread)=>thread.id;

/** One seeded program, and the machines it runs on. */
class Program {
    /** @param {number} seed @param {import('@bottlify/cellar').MemoryHandle} run */
    constructor(seed, run){
        this.random = randomOf(seed);
        this.seed = seed;
        /** @type {string[]} */
        this.log = [];
        let last = 100;
        this.machines = new Machines(run, ()=>++last);
        this.model = new ObjectsModel();
        this.model.start(BESIDE, [...this.beside.threads.keys()]);
        this.nextThread = ()=>++last;
        /** @type {Record<string, number>} */
        this.seen = {};
    }

    get beside(){
        return /** @type {GateProcess} */ (this.machines.beside);
    }

    /** @template T @param {ArrayLike<T>} list @returns {T} */
    pick(list){
        return list[this.random(list.length)];
    }

    /** @param {string} what */
    count(what){
        this.seen[what] = (this.seen[what] ?? 0) + 1;
    }

    async startWorker(){
        await this.machines.startWorker();
        for (const process of ACROSS)
        {
            this.model.start(process, await this.machines.start(process));
        }
    }

    /**
     * Holds the machines to the model after some order of what ran at once.
     *
     * @param {any} got  the answers, null for one never heard
     * @param {((model: ObjectsModel) => any)[]} orders
     */
    async settle(got, orders){
        const now = await this.machines.look();
        /** @type {any[]} */
        const wanted = [];
        for (const order of orders)
        {
            for (let choice = 0, choices = 1; choice < choices; choice++)
            {
                const model = this.model.copy();
                Object.assign(model, { choice, choices: 1 });
                const answers = order(model);
                ({ choices } = model);
                const told = { answers, ...model.look() };
                if (isDeepStrictEqual(told, { answers: got, ...now }))
                {
                    this.model = model;
                    return orders.indexOf(order);
                }
                wanted.push(told);
            }
        }
        assert.fail(`seed ${this.seed}, step ${this.log.length}: no order gives this\n`
            + `${this.log.slice(-Number(process.env.GATE_LOG ?? 14)).join('\n')}\n`
            + `got     ${JSON.stringify({ answers: got, ...now })}\n`
            + wanted.map(one=>`or want ${JSON.stringify(one)}`).join('\n'));
    }

    /**
     * A step the process can take, or null where a few looks find none.
     *
     * @param {string} process @param {string[]} [among] @returns {Step | null}
     */
    step(process, among){
        for (let tries = 0; tries < 8; tries++)
        {
            const step = this.#maybe(process, among);
            if (step)
            {
                return step;
            }
        }
        return null;
    }

    /** @param {string} process @param {string[]} [among] @returns {Step | null} */
    #maybe(process, among){
        const { model, random } = this;
        const op = this.pick(among ?? ['create', 'create', 'create', 'close', 'wait', 'wait',
            'wait', 'poll', 'expire', 'set', 'set', 'reset', 'release', 'unlock', 'unlock',
            'exit']);
        const threads = model.threadsOf(process);
        const idle = threads.filter(id=>!model.blocked(id));
        const open = model.openBy(process);
        const kinds = (/** @type {string} */ kind)=>open.filter(name=>model.kindOf(name) === kind);
        switch (op)
        {
            case 'create': {
                const name = this.pick(NAMES);
                // Mostly what the name is already, or few are ever shared.
                const kind = model.names.has(name) && random(4) ? model.kindOf(name)
                    : this.pick(KINDS);
                const state = kind === 'event'
                    ? { manualReset: random(2) === 0, signalled: random(2) === 0 }
                    : kind === 'semaphore' ? { initial: random(3), maximum: 3 }
                        : { owned: random(2) === 0 };
                return !idle.length ? null
                    : { op, process, name, kind, state, thread: this.pick(idle) };
            }
            case 'close': {
                // A handle its own threads wait by stays open, as a program keeps it.
                const free = open.filter(name=>name !== ownOf(process)
                    && !threads.some(id=>model.waitsOn(id, name)));
                return free.length ? { op, process, name: this.pick(free) } : null;
            }
            case 'wait': {
                if (!idle.length || !open.length)
                {
                    return null;
                }
                const names = [this.pick(open)];
                if (random(3) === 0 && names[0] !== ownOf(process))
                {
                    names.splice(random(2), 0, ownOf(process));
                }
                while (random(2) === 0 && names.length < open.length)
                {
                    names.push(this.pick(open.filter(name=>!names.includes(name))));
                }
                return { op, process, names, thread: this.pick(idle) };
            }
            case 'poll':
                return idle.length && open.length
                    ? { op, process, name: this.pick(open), thread: this.pick(idle) } : null;
            case 'unlock':
                return idle.length && kinds('mutex').length ? { op, process,
                    name: this.pick(kinds('mutex')), thread: this.pick(idle) } : null;
            case 'expire': {
                const waiting = threads.filter(id=>model.blocked(id));
                return waiting.length ? { op, process, thread: this.pick(waiting) } : null;
            }
            case 'exit': {
                const thread = this.pick(threads);
                return random(4) && !model.holds(thread) ? null
                    : { op, process, thread, next: this.nextThread() };
            }
            case 'release':
                return kinds('semaphore').length ? { op, process,
                    name: this.pick(kinds('semaphore')), count: 1 + random(2) } : null;
            default:
                return kinds('event').length
                    ? { op, process, name: this.pick(kinds('event')) } : null;
        }
    }

    /** Whatever signals the object, by a process with a handle to it. @param {string} process @param {string} name @returns {Step} */
    signal(process, name){
        const { model } = this;
        const kind = model.kindOf(name);
        return kind === 'event' ? { op: 'set', process, name }
            : kind === 'semaphore' ? { op: 'release', process, name, count: 1 }
                : { op: 'unlock', process, name, thread: model.ownerOf(name)
                    ?? this.pick(model.threadsOf(process)) };
    }

    /**
     * A wait across the link ended from its own side - its time out, its
     * thread's end, an object of its own process - as the process beside
     * the table signals what it waits for.
     *
     * @returns {[Step, Step] | null}
     */
    givenUp(){
        const { model } = this;
        const open = model.openBy(BESIDE);
        for (const process of ACROSS)
        {
            for (const thread of model.threadsOf(process))
            {
                const names = open.filter(name=>model.waitsOn(thread, name));
                if (names.length && this.random(2) === 0)
                {
                    const own = ownOf(process);
                    const far = model.waitsOn(thread, own) && this.random(3)
                        ? { op: 'set', process, name: own }
                        : this.random(5) === 0
                            ? { op: 'exit', process, thread, next: this.nextThread() }
                            : { op: 'expire', process, thread };
                    const near = this.signal(BESIDE, this.pick(names));
                    return near.op === 'unlock' && !model.threadsOf(BESIDE)
                        .includes(/** @type {number} */ (near.thread)) ? null : [far, near];
                }
            }
        }
        return null;
    }

    /** Steps the process beside the table takes in one go. @returns {Step[]} */
    burst(){
        const steps = [];
        for (let left = 1 + this.random(3); left > 0; left--)
        {
            const step = this.step(BESIDE, ['set', 'set', 'reset', 'release', 'unlock']);
            if (step)
            {
                steps.push(step);
            }
        }
        return steps;
    }

    /** One step alone, or several of one process before anything is looked at. */
    async alone(){
        const process = this.pick([BESIDE, ...ACROSS]);
        const steps = process === BESIDE && this.random(4) === 0 ? this.burst()
            : [this.step(process)].filter(step=>step !== null);
        if (steps.length === 0)
        {
            return;
        }
        this.log.push(JSON.stringify(steps));
        steps.forEach(({ op })=>this.count(op));
        const got = process === BESIDE ? steps.map(step=>this.beside.do(step))
            : await this.machines.across('do', steps);
        await this.settle(got, [model=>steps.map(step=>model.do(step))]);
    }

    /** One across the link and one beside the table at the same time. */
    async race(){
        const process = this.pick(ACROSS);
        const [far, near] = (this.random(3) ? this.givenUp() : null) ?? [this.step(process,
            ['wait', 'create', 'close', 'unlock', 'set', 'poll', 'exit']),
        this.step(BESIDE, ['set', 'set', 'release', 'unlock', 'reset', 'close', 'create'])];
        if (!far || !near)
        {
            return;
        }
        this.log.push(`at once ${JSON.stringify([far, near])}`);
        const asked = this.machines.across('do', [far]);
        for (let left = this.random(4); left > 0; left--)
        {
            await turn();
        }
        const until = performance.now() + this.random(8) / 100;
        while (performance.now() < until)
        {
            // The worker runs on meanwhile.
        }
        const answered = this.beside.do(near);
        const got = [(await asked)[0], answered];
        this.count(`${far.op} at once with ${near.op}`);
        const order = await this.settle(got, [model=>{
            const first = model.do(far);
            return [first, model.do(near)];
        }, model=>{
            const first = model.do(near);
            return [model.do(far), first];
        }]);
        this.count(order === 0 ? 'race either way or far first' : 'race near first');
    }

    /** A process ends by itself, holding what it holds; another takes its place. */
    async end(){
        const process = this.pick([BESIDE, ...ACROSS]);
        this.log.push(`end ${process}`);
        this.count('process ended');
        if (process === BESIDE)
        {
            this.beside.end();
        }
        else
        {
            await this.machines.across('end', process);
        }
        await this.settle(null, [model=>{
            model.end(process);
            return null;
        }]);
        this.model.start(process, process === BESIDE ? this.machines.startBeside()
            : await this.machines.start(process));
        await this.settle(null, [()=>null]);
    }

    /**
     * The worker is ended from outside with a call of its under way, and what
     * the process beside the table does before the run hears of it finds its
     * waits still queued.
     */
    async kill(){
        const far = this.step(this.pick(ACROSS), ['wait', 'set', 'unlock', 'expire', 'poll']);
        const near = this.burst();
        this.log.push(`killed in ${JSON.stringify(far)} before ${JSON.stringify(near)}`);
        this.count('worker killed');
        const asked = far ? this.machines.across('do', [far]).catch(()=>{}) : null;
        if (this.random(2) === 0)
        {
            await turn();
        }
        const answers = near.map(step=>this.beside.do(step));
        await this.machines.endWorker();
        await asked;
        const over = (/** @type {ObjectsModel} */ model)=>model.end(...ACROSS);
        const doNear = (/** @type {ObjectsModel} */ model)=>near.map(step=>model.do(step));
        const orders = [(/** @type {ObjectsModel} */ model)=>{
            const got = doNear(model);
            over(model);
            return got;
        }];
        if (far)
        {
            orders.push(model=>{
                model.do(far);
                const got = doNear(model);
                over(model);
                return got;
            }, model=>{
                const got = doNear(model);
                model.do(far);
                over(model);
                return got;
            });
        }
        await this.settle(answers, orders);
        await this.startWorker();
        await this.settle(null, [()=>null]);
    }

    async run(){
        await this.startWorker();
        for (let step = 0; step < STEPS; step++)
        {
            const what = this.random(100);
            await (what < 60 ? this.alone() : what < 97 ? this.race()
                : what < 99 ? this.end() : this.kill());
        }
    }

    async close(){
        if (this.machines.worker)
        {
            await this.machines.endWorker();
        }
        this.beside.end();
    }
}

test('three processes over two threads answer as one plain model of the run\'s named objects,'
    + ' whatever ends when', { timeout: 300000 }, async()=>{
    /** @type {Record<string, number>} */
    const seen = {};
    const run = await createMemory({ memory: { hot: 32 << 20 } });
    try
    {
        const { used } = run.figures().places.small;
        for (let seed = FIRST; seed < FIRST + SEEDS; seed++)
        {
            const program = new Program(seed, run);
            try
            {
                await program.run();
            }
            finally
            {
                await program.close();
            }
            const { table } = program.machines;
            assert.deepEqual([...table.values()].filter(({ kind })=>KINDS.includes(kind)), [],
                `seed ${seed}: every name went with its last process`);
            assert.equal(run.figures().places.small.used, used,
                `seed ${seed}: every range is the run's again`);
            for (const what in program.seen)
            {
                seen[what] = (seen[what] ?? 0) + program.seen[what];
            }
        }
    }
    finally
    {
        await run.close();
    }
    if (process.env.GATE_SEEN)
    {
        console.log(seen);
    }
    for (const what of ['race near first', 'race either way or far first', 'process ended',
        'worker killed', 'exit', 'wait', 'unlock'])
    {
        assert.ok(seen[what] > 0, `no program had: ${what}`);
    }
});
