/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { soundRun, soundMemory } from '../layers/audio/output/sound.fixture.js';
import { soundDirectory, deviceOf } from '../layers/audio/output/directory.js';
import { openSpeaker } from './speaker.js';

/** A target of events, as far as the speaker listens to one. */
function target(){
    /** @type {Map<string, Set<(event?: any) => void>>} */
    const handlers = new Map();
    return {
        /** @param {string} type @param {(event?: any) => void} handler */
        addEventListener(type, handler){
            handlers.set(type, (handlers.get(type) ?? new Set()).add(handler));
        },
        /** @param {string} type @param {(event?: any) => void} handler */
        removeEventListener(type, handler){
            handlers.get(type)?.delete(handler);
        },
        /** @param {string} type */
        fire(type){
            for (const handler of [...handlers.get(type) ?? []])
            {
                handler({ type });
            }
        },
        count: ()=>[...handlers.values()].reduce((total, set)=>total + set.size, 0),
    };
}

/**
 * A page with a phone's audio: a context that starts only when `resume` is
 * called inside a gesture (`gesture` true), as WebKit on a phone does.
 *
 * @param {{ module?: Promise<void> }} [options]
 */
function phone({ module = Promise.resolve() } = {}){
    const page = target();
    /** @type {any[]} */
    const contexts = [];
    /** @type {any[]} */
    const nodes = [];
    const world = { gesture: true, session: { type: 'auto' }, page, contexts, nodes };
    class FakeContext {
        /** @param {any} options */
        constructor(options){
            Object.assign(this, target());
            this.options = options;
            this.state = 'suspended';
            this.sampleRate = 48000;
            this.resumes = 0;
            this.started = /** @type {number[]} */ ([]);
            this.destination = { name: 'destination' };
            this.audioWorklet = { added: /** @type {string[]} */ ([]),
                addModule: (/** @type {string} */ url)=>{
                    this.audioWorklet.added.push(url);
                    return module;
                } };
            contexts.push(this);
        }

        /** @param {string} state */
        become(state){
            this.state = state;
            /** @type {any} */ (this).fire('statechange');
        }

        resume(){
            this.resumes++;
            if (world.gesture && this.state !== 'closed')
            {
                this.become('running');
            }
            return new Promise(()=>{});
        }

        suspend(){
            this.become('suspended');
            return Promise.resolve();
        }

        close(){
            this.become('closed');
            return Promise.resolve();
        }

        createBuffer(){
            return {};
        }

        createBufferSource(){
            return { connect(){}, start: (/** @type {number} */ at)=>this.started.push(at) };
        }

        createGain(){
            /** @type {any} */ (this).gainNode = {
                gain: { value: 1 }, connect(){}, disconnected: false,
                disconnect(){ this.disconnected = true; },
            };
            return /** @type {any} */ (this).gainNode;
        }
    }
    class FakeNode {
        /** @param {any} context @param {string} name @param {any} options */
        constructor(context, name, options){
            Object.assign(this, target(), { context, name, options, posted: /** @type {any[]} */ ([]),
                connected: 0, disconnected: 0 });
            const self = /** @type {any} */ (this);
            self.port = { postMessage: (/** @type {any} */ message)=>self.posted.push(message) };
            nodes.push(this);
        }

        connect(){
            /** @type {any} */ (this).connected++;
        }

        disconnect(){
            /** @type {any} */ (this).disconnected++;
        }
    }
    const scope = {
        AudioContext: FakeContext,
        AudioWorkletNode: FakeNode,
        navigator: { audioSession: world.session },
        document: page,
    };
    return { world, scope };
}

test('opened in the gesture, the speaker runs, plays as a game, unlocks with silence', async()=>{
    const { world, scope } = phone();
    const speaker = openSpeaker({ worklet: '/engine/worklet.js', scope: /** @type {any} */ (scope) });
    const [context] = world.contexts;
    assert.equal(context.state, 'running', 'resumed before anything was awaited');
    assert.equal(world.session.type, 'playback', 'so the ring switch does not mute it');
    assert.deepEqual(context.started, [0]);
    assert.deepEqual(await speaker.ready(50), { running: true });
    assert.deepEqual(context.audioWorklet.added, ['/engine/worklet.js']);
    await speaker.close();
});

test('a context the browser keeps stopped says so, and starts at the next gesture', async()=>{
    const { world, scope } = phone();
    world.gesture = false;
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const [context] = world.contexts;
    assert.deepEqual(await speaker.ready(20),
        { running: false, reason: 'the audio context stayed suspended' });
    assert.notEqual(context.state, 'closed', 'kept, not closed');

    world.gesture = true;
    world.page.fire('touchend');
    assert.equal(context.state, 'running');
    await speaker.close();
});

test('an interruption nobody asked for is resumed; a suspension asked for is not', async()=>{
    const { world, scope } = phone();
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const [context] = world.contexts;

    world.gesture = false;
    context.become('interrupted');
    assert.equal(context.state, 'interrupted', 'a phone lets it start again only in a gesture');
    world.gesture = true;
    world.page.fire('pointerup');
    assert.equal(context.state, 'running');

    speaker.suspend();
    world.page.fire('click');
    assert.equal(context.state, 'suspended', 'a paused run stays quiet');
    speaker.resume();
    assert.equal(context.state, 'running');
    await speaker.close();
});

test('a worklet that does not load is the reason there is no sound', async()=>{
    const { scope } = phone({ module: Promise.reject(new Error('404')) });
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    assert.deepEqual(await speaker.ready(20),
        { running: false, reason: 'the audio worklet did not load: 404' });
    await speaker.close();
});

test('the worklet reads the track tables, the run\'s and each process\'s', async()=>{
    const directory = soundDirectory(soundRun);
    const app = {
        audio: { format: ()=>({ channels: 2 }) },
        soundOutput: ()=>directory.memory,
    };
    const shared = phone();
    const speaker = openSpeaker({ scope: /** @type {any} */ (shared.scope) });
    assert.deepEqual(speaker.audioOptions(), { drained: true, sampleRate: 48000 });
    speaker.connect(app);
    const [node] = shared.world.nodes;
    const { output, channels } = node.options.processorOptions;
    assert.equal(output.memory, directory.memory);
    assert.equal(channels, 2);
    assert.deepEqual(node.options.outputChannelCount, [2]);
    assert.ok(deviceOf(output).current());
    await speaker.close();
    assert.equal(deviceOf(output).current(), false);
    assert.deepEqual(node.posted, []);
    assert.equal(node.disconnected, 1);
    assert.equal(shared.world.page.count(), 0, 'nor on the page');
});

test('a failed connection gives the device back for another attempt', async()=>{
    const { scope } = phone();
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const directory = soundDirectory(soundRun);
    const app = { audio: { format: ()=>({ channels: 2 }) }, soundOutput: ()=>directory.memory };
    const create = speaker.context.createGain;
    speaker.context.createGain = ()=>{ throw new Error('device gone'); };
    assert.throws(()=>speaker.connect(app), /device gone/);
    speaker.context.createGain = create;
    speaker.connect(app);
    await speaker.close();
    assert.throws(()=>speaker.connect(app), /closed/);
});

test('the volume is the output\'s, before and after it plays', async()=>{
    const { scope } = phone();
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    speaker.volume(0);
    speaker.connect({ audio: { format: ()=>({ channels: 2 }) },
        soundOutput: ()=>soundDirectory(soundRun).memory });
    assert.equal(speaker.context.gainNode.gain.value, 0, 'silent from the first sample');
    speaker.volume(0.5);
    assert.equal(speaker.context.gainNode.gain.value, 0.5);
    await speaker.close();
});

test('worklet loading shares one request with independent deadlines', async()=>{
    /** @type {() => void} */
    let finish = ()=>{};
    /** @type {Promise<void>} */
    const module = new Promise(resolve=>{ finish = resolve; });
    const { scope } = phone({ module });
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const early = speaker.ready(0);
    const late = speaker.ready(Infinity);
    assert.deepEqual(await early,
        { running: false, reason: 'the audio worklet did not load in time' });
    finish();
    assert.deepEqual(await late, { running: true });
    assert.equal(speaker.context.audioWorklet.added.length, 1);
    await speaker.close();
    assert.equal(speaker.context.count(), 0);
});

test('closing settles every ready call even when the worklet never loads', async()=>{
    const { scope } = phone({ module: new Promise(()=>{}) });
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const early = speaker.ready(0xffffffff);
    const late = speaker.ready(Infinity);
    await speaker.close();
    for (const answer of [early, late, speaker.ready()])
    {
        assert.deepEqual(await answer, { running: false, reason: 'the audio context closed' });
    }
    assert.equal(speaker.context.count(), 0);
});

test('a speaker is closed once the app it plays is disposed of, its memory not the page\'s to keep',
    async()=>{
        const { world, scope } = phone();
        const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
        let over = ()=>{};
        const disposed = new Promise(resolve=>{
            over = /** @type {() => void} */ (resolve);
        });
        speaker.connect({ audio: { format: ()=>({ channels: 2 }) }, disposed,
            soundOutput: ()=>soundDirectory(soundRun).memory });
        over();
        await new Promise(resolve=>setTimeout(resolve, 0));
        assert.equal(world.contexts[0].state, 'closed');
        assert.equal(world.nodes[0].disconnected, 1);
    });

test('closing a context retires a stranded block only after rendering ends', async()=>{
    const { scope, world } = phone();
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const directory = soundDirectory(soundRun);
    speaker.connect({ audio: { format: ()=>({ channels: 2 }) },
        soundOutput: ()=>directory.memory });
    const [node] = world.nodes;
    const reader = deviceOf(node.options.processorOptions.output);
    const slot = directory.publish(soundMemory().table);
    assert.ok(reader.begin());
    let finish = ()=>{};
    speaker.context.close = ()=>new Promise(resolve=>{ finish = ()=>resolve(undefined); });
    let count = 0;
    const released = new Promise(done=>directory.withdraw(slot, ()=>done(++count)));
    const closing = speaker.close();
    assert.equal(speaker.close(), closing);
    await Promise.resolve();
    assert.equal(count, 0);
    assert.equal(reader.current(), false);
    finish();
    await closing;
    assert.equal(await released, 1);
    node.fire('processorerror');
    assert.equal(count, 1);
});

test('processor failure ends its block even if the context remains open', async()=>{
    const { scope, world } = phone();
    const events = /** @type {object[]} */ ([]);
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope),
        onProcessorError: event=>events.push(event) });
    const directory = soundDirectory(soundRun);
    speaker.connect({ audio: { format: ()=>({ channels: 2 }) },
        soundOutput: ()=>directory.memory });
    const [node] = world.nodes;
    const reader = deviceOf(node.options.processorOptions.output);
    const slot = directory.publish(soundMemory().table);
    assert.ok(reader.begin());
    const released = new Promise(done=>directory.withdraw(slot, ()=>done(true)));
    const previousGain = speaker.context.gainNode;
    speaker.volume(0.35);
    node.fire('processorerror');
    assert.equal(await released, true);
    assert.equal(reader.current(), false);
    assert.equal(node.disconnected, 1);
    assert.equal(previousGain.disconnected, true);
    assert.equal(speaker.context.gainNode.gain.value, 0.35);
    assert.equal(node.count(), 0);

    const app = { audio: { format: ()=>({ channels: 2 }) }, soundOutput: ()=>directory.memory };
    assert.equal(world.nodes.length, 2);
    assert.deepEqual(await speaker.ready(), { running: true });
    assert.throws(()=>speaker.connect(app), /already plays/);
    const current = deviceOf(world.nodes[1].options.processorOptions.output);
    node.fire('processorerror');
    assert.equal(current.current(), true);
    assert.ok(current.begin());
    current.end();
    world.nodes[1].fire('processorerror');
    assert.equal(world.nodes.length, 2);
    assert.equal(current.current(), false);
    assert.equal(world.nodes[1].disconnected, 1);
    assert.deepEqual(await speaker.ready(),
        { running: false, reason: 'the audio processor stopped' });
    speaker.connect(app);
    assert.deepEqual(await speaker.ready(), { running: true });
    await speaker.close();
    assert.equal(world.nodes[2].disconnected, 1);
    assert.deepEqual(events, [
        { recovered: true, reason: 'the failed audio processor was replaced' },
        { recovered: false, reason: 'the audio processor stopped' },
    ]);
});

test('refusing to close cannot hand back a table still playing', async()=>{
    const { scope, world } = phone();
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const directory = soundDirectory(soundRun);
    speaker.connect({ audio: { format: ()=>({ channels: 2 }) },
        soundOutput: ()=>directory.memory });
    const reader = deviceOf(world.nodes[0].options.processorOptions.output);
    const slot = directory.publish(soundMemory().table);
    assert.ok(reader.begin());
    let count = 0;
    const released = new Promise(done=>directory.withdraw(slot, ()=>done(++count)));
    speaker.context.close = ()=>Promise.reject(new Error('still playing'));
    await speaker.close();
    assert.equal(count, 0);
    reader.end();
    assert.equal(await released, 1);
});

test('a late closed state retires a reader after close was refused', async()=>{
    const { scope, world } = phone();
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const directory = soundDirectory(soundRun);
    speaker.connect({ audio: { format: ()=>({ channels: 2 }) },
        soundOutput: ()=>directory.memory });
    const reader = deviceOf(world.nodes[0].options.processorOptions.output);
    const slot = directory.publish(soundMemory().table);
    assert.ok(reader.begin());
    let count = 0;
    const released = new Promise(done=>directory.withdraw(slot, ()=>done(++count)));
    speaker.context.close = ()=>Promise.reject(new Error('another close pending'));
    await speaker.close();
    speaker.context.become('suspended');
    assert.equal(count, 0);
    speaker.context.become('closed');
    assert.equal(speaker.context.count(), 0);
    assert.equal(world.nodes[0].count(), 0);
    assert.equal(await released, 1);
    world.nodes[0].fire('processorerror');
    assert.equal(count, 1);
});

test('a failed replacement settles readiness and leaves no device behind', async()=>{
    const { scope, world } = phone();
    const speaker = openSpeaker({ scope: /** @type {any} */ (scope) });
    const directory = soundDirectory(soundRun);
    const app = { audio: { format: ()=>({ channels: 2 }) }, soundOutput: ()=>directory.memory };
    speaker.connect(app);
    speaker.context.become('suspended');
    const waiting = speaker.ready();
    const create = speaker.context.createGain;
    speaker.context.createGain = ()=>{ throw new Error('device gone'); };
    world.nodes[0].fire('processorerror');
    assert.deepEqual(await waiting,
        { running: false, reason: 'the audio processor stopped: device gone' });
    assert.equal(world.nodes[1].disconnected, 1);
    speaker.context.createGain = create;
    speaker.connect(app);
    await speaker.close();
    assert.equal(world.nodes.length, 3);
});
