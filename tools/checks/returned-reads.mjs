/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import ts from 'typescript';

/**
 * Count possible reads at callers as well as identifying the underlying
 * allocation in the inventory. Two calls to the same helper are two uses.
 * Count both possible branches, not executions. Only local bodies are
 * indexed. A helper imported from another file is not expanded here.
 * Do not interpret these counts as bytes or add them to allocation sites.
 *
 * @param {ts.SourceFile} source @param {ts.TypeChecker} checker
 * @returns {Map<ts.CallExpression, number>}
 */
export function readUses(source, checker){
    /** @type {Map<ts.Declaration, ts.Expression[]>} */
    const returns = new Map();
    /** @type {Map<ts.Declaration, ts.NodeArray<ts.ParameterDeclaration>>} */
    const parameters = new Map();
    /** @type {Set<ts.Declaration>} */
    const written = new Set();
    /** @param {ts.Node} node */
    const declaration = node=>checker.getSymbolAtLocation(node)?.valueDeclaration;
    /** A write to a field or an element leaves the binding intact.
     * @param {ts.Node} target */
    const write = target=>{
        if (ts.isArrayLiteralExpression(target))
        {
            target.elements.forEach(write);
            return;
        }
        if (ts.isObjectLiteralExpression(target))
        {
            target.properties.forEach(write);
            return;
        }
        if (ts.isParenthesizedExpression(target) || ts.isSpreadElement(target)
            || ts.isSpreadAssignment(target))
        {
            write(target.expression);
            return;
        }
        if (ts.isPropertyAssignment(target))
        {
            write(target.initializer);
            return;
        }
        const decl = ts.isShorthandPropertyAssignment(target)
            ? checker.getShorthandAssignmentValueSymbol(target)?.valueDeclaration
            : ts.isIdentifier(target) ? declaration(target) : null;
        if (decl)
        {
            written.add(decl);
        }
    };
    /** @type {ts.CallExpression[]} */
    const calls = [];
    /** @param {ts.Node} node @param {ts.Expression[]} [out] */
    const collect = (node, out)=>{
        if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
            && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment)
        {
            write(node.left);
        }
        if (ts.isForOfStatement(node) || ts.isForInStatement(node))
        {
            if (ts.isVariableDeclarationList(node.initializer))
            {
                node.initializer.declarations.forEach(decl=>write(decl.name));
            }
            else
            {
                write(node.initializer);
            }
        }
        if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)
            && declaration(node.name) !== node)
        {
            write(node.name);
        }
        if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
            && (node.operator === ts.SyntaxKind.PlusPlusToken
                || node.operator === ts.SyntaxKind.MinusMinusToken))
        {
            write(node.operand);
        }
        if (ts.isFunctionLike(node))
        {
            out = [];
            if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node))
            {
                returns.set(node, out);
                parameters.set(node, node.parameters);
            }
            else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node))
            {
                let parent = node.parent;
                while (ts.isParenthesizedExpression(parent))
                {
                    parent = parent.parent;
                }
                if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent)
                    || ts.isPropertyDeclaration(parent))
                {
                    returns.set(parent, out);
                    parameters.set(parent, node.parameters);
                }
                if (!ts.isBlock(node.body))
                {
                    out.push(node.body);
                }
            }
        }
        if (ts.isReturnStatement(node) && node.expression)
        {
            out?.push(node.expression);
        }
        if (ts.isCallExpression(node))
        {
            calls.push(node);
        }
        ts.forEachChild(node, child=>collect(child, out));
    };
    collect(source);
    /** @type {Set<ts.CallExpression>} */
    const forwarded = new Set();
    /** @param {ts.Node} node */
    const owner = node=>{
        while (node.parent && !ts.isFunctionLike(node))
        {
            node = node.parent;
        }
        return node;
    };
    /** @param {ts.Node} node */
    const constant = node=>{
        const decl = declaration(node);
        return decl && ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent)
            && !written.has(decl) ? decl.initializer : undefined;
    };
    /**
     * Only statically absent destinations count. A parameter forwarded by a
     * local wrapper can be missing at one caller and supplied at another.
     * @param {ts.Expression | undefined} arg @param {Set<ts.Declaration>} absent
     * @param {Set<ts.Declaration>} [seen]
     * @returns {boolean}
     */
    const missing = (arg, absent, seen)=>{
        while (arg && ts.isParenthesizedExpression(arg))
        {
            arg = arg.expression;
        }
        if (!arg || ts.isVoidExpression(arg) || ts.isOmittedExpression(arg))
        {
            return true;
        }
        if (ts.isConditionalExpression(arg))
        {
            return missing(arg.whenTrue, absent, seen) || missing(arg.whenFalse, absent, seen);
        }
        if (!ts.isIdentifier(arg))
        {
            return false;
        }
        const decl = declaration(arg);
        if (!decl)
        {
            return arg.text === 'undefined';
        }
        if (written.has(decl) || seen?.has(decl))
        {
            return false;
        }
        if (ts.isVariableDeclaration(decl) && ts.isVariableDeclarationList(decl.parent))
        {
            seen ??= new Set();
            seen.add(decl);
            const result = missing(decl.initializer, absent, seen);
            seen.delete(decl);
            return result;
        }
        return absent.has(decl);
    };
    /**
     * @param {ts.Expression} expr
     * @param {Set<ts.Expression>} parents
     * @param {Set<ts.Declaration>} absent
     * @returns {number}
     */
    const count = (expr, parents, absent)=>{
        if (ts.isParenthesizedExpression(expr) || ts.isAwaitExpression(expr))
        {
            return count(expr.expression, parents, absent);
        }
        if (ts.isConditionalExpression(expr))
        {
            return count(expr.whenTrue, parents, absent) + count(expr.whenFalse, parents, absent);
        }
        if (ts.isBinaryExpression(expr) && (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken
            || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))
        {
            return count(expr.left, parents, absent) + count(expr.right, parents, absent);
        }
        if (ts.isIdentifier(expr) && !parents.has(expr))
        {
            const init = constant(expr);
            // A captured value was materialized once, outside this call.
            if (init && owner(init) === owner(expr))
            {
                parents.add(expr);
                const n = count(init, parents, absent);
                parents.delete(expr);
                return n;
            }
        }
        if (!ts.isCallExpression(expr) || parents.has(expr))
        {
            return 0;
        }
        if (parents.size)
        {
            forwarded.add(expr);
        }
        const target = expr.expression;
        let id = ts.isPropertyAccessExpression(target) ? target.name : target;
        if (ts.isIdentifier(id))
        {
            const init = constant(id);
            if (init && ts.isIdentifier(init))
            {
                id = init;
            }
        }
        if (ts.isIdentifier(id) && (id.text === 'readBytes' || id.text === 'readMemory'
            || (id.text === 'snapshot' && missing(expr.arguments[2], absent))))
        {
            return 1;
        }
        const fn = declaration(id);
        const results = fn && returns.get(fn);
        if (!fn || !results?.length || written.has(fn))
        {
            return 0;
        }
        const omitted = new Set(absent);
        const params = parameters.get(fn) ?? [];
        for (let i = 0; i < params.length; i++)
        {
            const param = params[i];
            if (expr.arguments[i] && ts.isSpreadElement(expr.arguments[i]))
            {
                break;
            }
            if (!param.dotDotDotToken && missing(expr.arguments[i], absent)
                && missing(param.initializer, omitted))
            {
                omitted.add(param);
            }
        }
        parents.add(expr);
        let total = 0;
        for (const result of results)
        {
            total += count(result, parents, omitted);
        }
        parents.delete(expr);
        return total;
    };
    /** @type {Map<ts.CallExpression, number>} */
    const uses = new Map();
    // Only the outer caller owns the use. A returned call is still listed
    // in the regular inventory, including for exported or unused helpers.
    for (const call of calls)
    {
        const copies = count(call, new Set(), new Set());
        if (copies)
        {
            uses.set(call, copies);
        }
    }
    for (const call of forwarded)
    {
        uses.delete(call);
    }
    return uses;
}

/** @param {string} text */
export function fileReadUses(text){
    const file = 'reads.js';
    const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
    const host = ts.createCompilerHost(options);
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    host.getSourceFile = name=>name === file ? source : undefined;
    const program = ts.createProgram([file], options, host);
    return readUses(source, program.getTypeChecker());
}
