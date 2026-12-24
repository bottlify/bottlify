/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The words of a seqlock as one side keeps them: a whole copy it reads its
 * values from, made again only when the block changed. A look never blocks
 * and makes nothing; where a write was under way at each of its tries, the
 * last whole copy stands.
 *
 * @param {ReturnType<typeof import('@bottlify/cellar').openSeqlock>} seqlock
 */
export function copyOf(seqlock){
    // Two copies taking turns: a read goes into the one not handed out, and
    // becomes the one handed out only where it is whole.
    let words = new Int32Array(seqlock.words);
    let spare = new Int32Array(seqlock.words);
    let seen = -1;
    const look = ()=>{
        if (seqlock.generation() !== seen)
        {
            const read = seqlock.tryRead(spare);
            if (read >= 0)
            {
                seen = read;
                const whole = spare;
                spare = words;
                words = whole;
            }
        }
        return words;
    };
    look();
    return { look };
}
