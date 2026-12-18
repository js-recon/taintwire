import { isFunction, type Node } from "@babel/types";
import type { Names } from "./names.js";
import type { Any } from "./util.js";
import type { Walk } from "./walk.js";

const CALLABLES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

/**
 * Function summary `returnsParamOrFalsy`: a callable whose every return is its parameter i, unchanged, or a falsy
 * literal (null, undefined, void x, false, "", 0) gets `"returnsParamOrFalsy": i` in its `props`, so a query can read
 * `f(x)` as `x` or nothing (a sanitizer that drops a bad value). Ternary branches, `||`/`??` operands, the right side of
 * `&&` (its left is returned only when falsy) and a comma sequence's last element are followed. The parameter must be a
 * plain name that nothing writes or redeclares (also from a nested function), in a function that doesn't read
 * `arguments` and has no direct eval. Async functions and generators never get it.
 * shortcut: a `with` block can make `return p` read a property; not checked (rare, sloppy mode only).
 */
export function summarizeReturns(w: Walk, n: Names) {
    const { returns, scopeOwner, parentScope, uses, f, declarer, nodes, idOf } = w;
    const { refers, binding } = n;
    const changed = new Set<Node>(); // param bindings something writes or redeclares
    for (const [, t] of f.writes) {
        const d = binding(t);
        if (d) changed.add(d);
    }
    for (const [t] of declarer) {
        const d = binding(t);
        if (d && d !== t) changed.add(d);
    }
    // Functions whose `arguments` object may alias a param (the nearest non-arrow function), or that hold a direct eval.
    const opaque = new Set<Node>();
    for (const [use, , scope] of uses) {
        const name = (use as Node & { name: string }).name;
        if ((name !== "arguments" && name !== "eval") || refers.has(use)) continue;
        for (let s = scope; s; s = parentScope.get(s)) {
            const fn = scopeOwner.get(s)!;
            if (!isFunction(fn)) continue;
            opaque.add(fn);
            if (name === "arguments" && fn.type !== "ArrowFunctionExpression") break;
        }
    }
    const rows = new Map([...CALLABLES].flatMap((t) => (nodes.get(t) ?? []).map((r) => [r.id as string, r])));
    for (const fn of new Set(scopeOwner.values())) {
        const fa = fn as Any;
        if (!CALLABLES.has(fn.type) || fa.async || fa.generator || opaque.has(fn)) continue;
        const params: Node[] = fa.params;
        const got = new Set<number>();
        // Whether e can only return a param of fn (added to `got`) or a falsy literal.
        const ok = (e: Any | null | undefined): boolean => {
            if (!e) return true; // `return;`
            switch (e.type) {
                case "Identifier": {
                    if (e.name === "undefined" && !refers.has(e)) return true;
                    const i = params.indexOf(refers.get(e)!);
                    return i >= 0 && !changed.has(params[i]) && (got.add(i), true);
                }
                case "NullLiteral":
                    return true;
                case "BooleanLiteral":
                    return !e.value;
                case "StringLiteral":
                    return e.value === "";
                case "NumericLiteral":
                    return e.value === 0;
                case "UnaryExpression":
                    return e.operator === "void";
                case "ConditionalExpression":
                    return ok(e.consequent) && ok(e.alternate);
                case "LogicalExpression":
                    return (e.operator === "&&" || ok(e.left)) && ok(e.right);
                case "SequenceExpression":
                    return ok(e.expressions.at(-1));
                case "ParenthesizedExpression":
                    return ok(e.expression);
                default:
                    return false;
            }
        };
        const all =
            fa.body.type === "BlockStatement" ? (returns.get(fn) ?? []).map((r) => (r as Any).argument) : [fa.body];
        if (!all.every(ok) || got.size !== 1) continue;
        const row = rows.get(idOf(fn))!;
        row.props = JSON.stringify({ ...JSON.parse(row.props as string), returnsParamOrFalsy: [...got][0] });
    }
}
