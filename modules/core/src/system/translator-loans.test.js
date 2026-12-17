/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLinkMemory, openLink } from '@bottlify/cellar';
import { translatorSender, translatorInbox } from './translator-loans.js';

function setup(){
    const memory = createLinkMemory({ capacity: 4096 });
    const inbox = translatorInbox();
    const from = openLink(memory.a, {});
    const to = openLink(memory.b, { translator: inbox.handlers });
    /** @type {any[]} */
    const ports = [];
    /** @param {number | null} id */
    const sender = id=>translatorSender(from, {
        post(message, transfer){
            assert.deepEqual(Object.keys(message).sort(), ['port', 'token', 'type']);
            assert.equal(message.type, 'translator-port');
            assert.deepEqual(transfer, [message.port]);
            ports.push(structuredClone(message, { transfer }));
        },
    }, id);
    return { from, to, sender, ports, inbox };
}

/** @param {MessagePort} port */
const next = port=>new Promise(resolve=>{
    port.onmessage = event=>resolve(event.data);
});

test('one Cellar link routes out of order ports and ordered recalls to their owners', ()=>{
    const { inbox, from, to, sender, ports } = setup();
    const first = new MessageChannel();
    const beside = new MessageChannel();
    const one = sender(null);
    const two = sender(9);
    one.lend(first.port2, 1);
    two.lend(beside.port2, 2);
    /** @type {any[]} */
    const events = [];
    inbox.start({
        lend(port, token, process){
            events.push(['lend', token, process, port === ports[token - 1].port]);
            port.close();
        },
        recall: (token, process)=>events.push(['recall', token, process]),
    });
    inbox.receive(ports[1]);
    assert.deepEqual(events, []);
    to.pump();
    inbox.receive(ports[0]);
    one.recall(1);
    two.recall(2);
    assert.equal(ports.length, 2);
    to.pump();
    assert.deepEqual(events, [['lend', 2, 9, true], ['lend', 1, null, true],
        ['recall', 1, null], ['recall', 2, 9]]);
    first.port1.close();
    beside.port1.close();
    from.close();
});

test('a recall before startup or delivery returns the port even across a closed link',
    { timeout: 5000 }, async()=>{
        const { from, to, sender, ports, inbox } = setup();
        const owner = sender(3);
        const first = new MessageChannel();
        const late = new MessageChannel();
        const gone = new MessageChannel();
        owner.lend(first.port2, 1);
        inbox.receive(ports[0]);
        owner.recall(1);
        owner.lend(late.port2, 2);
        owner.recall(2);
        to.pump();
        inbox.start({ lend: ()=>assert.fail(), recall: ()=>assert.fail() });
        inbox.receive(ports[1]);
        from.close();
        owner.lend(gone.port2, 3);
        assert.equal(ports.length, 2);
        for (const { port1 } of [first, late, gone])
        {
            assert.deepEqual(await next(port1), { done: true });
            port1.close();
        }
    });
