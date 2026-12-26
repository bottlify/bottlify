/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A number on a kind of state or on an object, raised by the writer of a value where it
 * differs. A reader keeps what it made of the state with the number it was made at, and makes it
 * again once the two differ; nobody sets a mark back, as it has several readers.
 */
export class Mark {
    /** Of 32 bits, and goes round: past them it would be a fraction, made on the heap. */
    version = 0;

    raise(){
        this.version = this.version + 1 | 0;
    }
}

/** A mark of a part, whose raises are the whole's too: a reader of the whole asks it first. */
export class GroupMark extends Mark {
    /** @param {Mark} whole */
    constructor(whole){
        super();
        this.whole = whole;
    }

    raise(){
        super.raise();
        this.whole.raise();
    }
}
