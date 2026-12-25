/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a test asks of a fixture is done or refused: an option dropped in silence has the test
 * judge something else and stay green.
 */

/** @param {string} fixture @param {Record<string, unknown>} left  the options it knows nothing of */
export function knownOnly(fixture, left){
    const names = Object.keys(left);
    if (names.length > 0)
    {
        throw new Error(`${fixture}: no such option: ${names.join(', ')}`);
    }
}

/** The runners are precise unless told, and a region that is precise, or has no stack named,
 * tests its stack whatever is asked.
 * @param {{ precise?: unknown, looseStacks?: unknown, stackRun?: boolean }} asked */
export function looseAsked({ precise = true, looseStacks = false, stackRun = true }){
    if (looseStacks === true && (precise !== false || !stackRun))
    {
        throw new Error('a loose stack asked for where every access is tested');
    }
}
