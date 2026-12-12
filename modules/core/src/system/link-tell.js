/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { LinkClosed } from '@bottlify/cellar';

/**
 * Tells the other side of `link` what needs no answer (`link.tell`), where the link still
 * stands: a link closed - its process gone or ending, which a side may learn only as it
 * sends - has nobody to tell, and that is no failure. Whether it was told.
 *
 * @param {Pick<import('@bottlify/cellar').Link, 'tell'>} link
 * @param {string} target @param {string} method @param {any[]} args
 * @returns {boolean}
 */
export function tellOpen(link, target, method, args){
    try
    {
        link.tell(target, method, args);
        return true;
    }
    catch (e){
        if (e instanceof LinkClosed)
        {
            return false;
        }
        throw e;
    }
}
