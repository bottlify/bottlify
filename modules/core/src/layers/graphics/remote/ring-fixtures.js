/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A recording carried to its played twin through a root's two rings
 * (`ring.js`), both ends in one thread and driven by the test rather than by
 * their bells: every batch the sender publishes is played, and every answer
 * read back, before the call that sent it returns -- or, `held`, the batches
 * played only when the test pumps. What
 * crosses is what crosses to the graphics worker; only when is the test's.
 * Tests only.
 */

import { createReceiver, createSender } from './channel.js';
import { CALLS_BYTES, REPLIES_BYTES, RING_ALIGN, createRingMemory } from './ring.js';
import { createDoorbell } from '@bottlify/cellar';

/**
 * A root's two rings in buffers of their own, their bells laid as `placeRings` lays them:
 * one doorbell rung as room is freed in the ring of calls and as a record is written back.
 * A test driving both sides in one thread waits for room in the ring back too, served by
 * reading it: rung as its room is freed as well.
 *
 * @param {{ calls?: number, replies?: number }} [capacity]
 */
export function ownRings({ calls = CALLS_BYTES, replies = REPLIES_BYTES } = {}){
    const bell = createDoorbell();
    return { calls: createRingMemory({ capacity: calls, align: RING_ALIGN, roomBell: bell }),
        replies: createRingMemory({ capacity: replies, align: RING_ALIGN, bell,
            roomBell: bell }) };
}

/**
 * A played root's write-back for a test that reads nothing back: anything the
 * played device writes outside a call fails the test rather than going nowhere.
 *
 * @param {number} address @param {Uint8Array} bytes
 */
export const nothingWrittenBack = (address, bytes)=>{
    throw new Error(`a played device wrote back ${bytes.length} bytes at 0x${address.toString(16)}`
        + ' in a test that reads nothing back');
};

/**
 * @param {Parameters<typeof createReceiver>[0]['played']} played
 * @param {Omit<Parameters<typeof createSender>[0], 'rings' | 'serve'> & {
 *     calls?: number, replies?: number,
 *     receiver?: Omit<Parameters<typeof createReceiver>[0], 'played' | 'rings' | 'serve'>,
 *     held?: boolean, served?: boolean }} [options]
 *     the rings' sizes, the receiver's own options, `held`: nothing played until
 *     `pump` is called, and `served`: what is said back read as its bell rings,
 *     an answer the played device settles later too, until `close`
 */
export function carriedTo(played, options = {}){
    const { calls = CALLS_BYTES, replies = REPLIES_BYTES, receiver: receiverOptions = {},
        held = false, served = false, ...senderOptions } = options;
    const rings = ownRings({ calls, replies });
    // One thread: a side waiting for room reads the other's records itself.
    const receiver = createReceiver({ played, rings, serve: false, whileFull: ()=>{
        sender.take();
    }, ...receiverOptions });
    /** Plays what was sent and reads what was said back, until neither side has more. */
    const pump = ()=>{
        for (;;)
        {
            const moved = receiver.take() + sender.take();
            if (moved === 0)
            {
                return;
            }
        }
    };
    const after = held ? ()=>{} : pump;
    const sender = createSender({ rings, serve: served, whileFull: pump,
        later: send=>{
            send();
            after();
        },
        ...senderOptions });
    /** The sender as a recording writes to it, each send played at once unless held. */
    const transport = Object.create(sender, {
        called: { value: /** @type {typeof sender.called} */ ((wait, name, result, arrived)=>{
            const answer = sender.called(wait, name, result, arrived);
            after();
            return answer;
        }) },
        recorded: { value: ()=>{
            sender.recorded();
            after();
        } },
        ran: { value: ()=>{
            sender.ran();
            after();
        } },
        flush: { value: ()=>{
            sender.flush();
            after();
        } },
        // The played side is this thread: what a fence waits for is played here.
        fence: { value: ()=>{
            sender.flush();
            pump();
        } },
    });
    return {
        /** @type {ReturnType<typeof createSender>} */
        sender: transport,
        receiver,
        pump,
        close(){
            sender.close();
            receiver.close();
        },
    };
}
