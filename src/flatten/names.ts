import { isFunction, type Node } from "@babel/types";
import { hashOf } from "../parse.js";
import { pushTo } from "./util.js";
import type { Walk } from "./walk.js";

// Window properties that already exist: assigning one (`location = u`, `onload = f`) sets the host property, it doesn't
// create a variable, so it must not feed later reads of that name.
const HOST_GLOBAL =
    /^(on.*|location|name|status|document|window|self|top|parent|opener|frames|origin|history|navigator|closed|length|event|globalThis|undefined|NaN|Infinity)$/;

/** Resolve names once every binding is known: REFERS_TO, READS, WRITES, FLOWS_TO, and each binding's definitions. */
export function resolveNames(w: Walk, files: string[] = []) {
    const { idOf, edge, parentScope, bindings, declScope, selfNames, uses, notRef, f, declarer, scopes, parentOf, scopeOwner } = w;
    // Classic scripts on one page share the global scope: a name no scope of its own file binds is the top-level binding
    // of another file, the last one in `files` order winning, as for var/function in a browser. An eval's virtual file isn't
    // in `files`: its top level is the eval's scope, not the page's.
    // shortcut: links top-level var/let/const/function only, not window.x = … property globals; add when a site needs it
    const order = new Map(files.map((file, i) => [file, i]));
    const globals = new Map<string, Node>();
    // A CommonJS file (`require("x")`, `module.exports`, `exports.y` at its top level) is a module: its names are its own.
    // Behind a test (`if (typeof module !== "undefined") module.exports = X`) the file is a page script as well, and a page
    // that declares `require` itself (RequireJS) runs its callers as scripts.
    const pageRequire = scopes.some((s) => s.kind === "global" && bindings.get(s.id!)?.has("require"));
    const commonjs = new Set<string>();
    for (const [use, op, scope] of uses) {
        const name = (use as Node & { name: string }).name;
        const moduleUse =
            name === "require"
                ? op.type === "CallExpression" && op.callee === use && op.arguments[0]?.type === "StringLiteral"
                : op.type === "MemberExpression" &&
                  op.object === use &&
                  (name === "exports" ||
                      (name === "module" && op.property.type === "Identifier" && op.property.name === "exports"));
        if (!moduleUse || !scope || parentScope.get(scope) || bindings.get(scope)?.has(name)) continue;
        if (name === "require" && pageRequire) continue;
        let p = parentOf.get(op);
        while (p && !/^(?:IfStatement|ConditionalExpression|LogicalExpression|TryStatement)$/.test(p.type))
            p = parentOf.get(p);
        if (!p) commonjs.add(scope);
    }
    for (const s of scopes
        .filter((s) => s.kind === "global" && order.has(s.file!) && !commonjs.has(s.id!))
        .sort((a, b) => order.get(a.file!)! - order.get(b.file!)!))
        for (const [name, decl] of bindings.get(s.id!) ?? []) globals.set(name, decl);
    // REFERS_TO: the nearest enclosing scope that binds the name, else another file's global. Unresolved names (host APIs) get no edge.
    const refers = new Map<Node, Node>();
    const unboundReads = new Map<string, Node[]>();
    const scopeOfUse = new Map<Node, string | undefined>();
    const readsOf = new Map<Node, Node[]>(); // binding -> its reads; FLOWS_TO decl -> use is added after reachingDefs()
    for (const [use, op, scope] of uses) {
        scopeOfUse.set(use, scope);
        if (declScope.has(use) || notRef.has(use)) continue;
        const name = (use as Node & { name: string }).name;
        let decl: Node | undefined;
        for (let s = scope; s && !decl; s = parentScope.get(s)) decl = bindings.get(s)?.get(name);
        decl ??= globals.get(name);
        if (!decl) {
            if (!f.writeOnly.has(use)) pushTo(unboundReads, name, use);
            continue;
        }
        refers.set(use, decl);
        edge("REFERS_TO", use, decl);
        // An export specifier names the binding without reading it.
        if (f.writeOnly.has(use) || op.type === "ExportSpecifier") continue;
        edge("READS", op, decl, { access: idOf(use), access_signature: hashOf(use) });
        pushTo(readsOf, decl, use);
    }
    // A target's binding: the declaration summarising it, or the one it refers to.
    const binding = (t: Node) =>
        declScope.has(t) ? bindings.get(declScope.get(t)!)!.get((t as Node & { name: string }).name) : refers.get(t);
    for (const [op, t] of f.writes) {
        const d = binding(t);
        if (d) edge("WRITES", op, d, { access: idOf(t), access_signature: hashOf(t) });
    }
    for (const [a, b] of f.flows) edge("FLOWS_TO", a, b);
    const { precise, fed } = reachingDefs(w, binding, readsOf, scopeOfUse);
    for (const [d, rs] of readsOf) for (const r of rs) for (const v of fed.get(r) ?? [d]) edge("FLOWS_TO", v, r);
    for (const [v, t] of f.stores) {
        const d = binding(t);
        if (d && precise.has(v)) continue; // reaches only the reads after it (fed above), not the binding
        if (d) edge("FLOWS_TO", v, d);
        // Sloppy-mode `x = v` with no declaration anywhere creates a page global (common in inline event handlers):
        // flow v to every unbound read of x. No REFERS_TO, so a host global (no REFERS_TO) still reads as one.
        else if (t.type === "Identifier" && !HOST_GLOBAL.test(t.name))
            for (const r of unboundReads.get(t.name) ?? []) edge("FLOWS_TO", v, r);
    }

    // A binding's definitions: each value written to it (null if unknown), and what its declarations bind. A function
    // declaration or a named function expression binds that function; params, catch params, imports and classes bind
    // values this pass can't see.
    const defs = new Map<Node, (Node | null)[]>();
    const def = (d: Node | undefined, v: Node | null) => d && pushTo(defs, d, v);
    for (const [t, v] of f.defs) def(binding(t), v);
    for (const [t, by] of declarer) {
        if (by.type === "VariableDeclarator") continue; // an initializer is a write, above
        if (selfNames.has(t) && binding(t) !== t) continue; // a shadowed function-expression name: no use reaches it
        def(binding(t), isFunction(by) && t === (by as { id?: Node | null }).id ? by : null);
    }
    return { refers, binding, defs };
}
export type Names = ReturnType<typeof resolveNames>;

/**
 * Reaching definitions for a function's local bindings, so a read sees the value the binding holds at that point and
 * not every value it ever gets (`t = f(t)`; a string later replaced by a function). A write is precise when it runs
 * unconditionally within a block of the function (`{ ... }`, the body included): it is a statement of that block, an
 * element of a comma sequence, the right side of another assignment, an if/return/throw test, or a declaration's
 * initializer. Bindings of the global or module scope, bindings a nested function reads or writes, and bindings with a
 * single value (one write and no parameter) keep the merged model: every write flows to the declaration, which flows to
 * every read.
 *
 * A precise write W reaches the reads inside its block that start after it ends: control can't get there without
 * passing W. A read gets the last such write W*, plus the declaration when another write may come between: one that
 * ends after W* and starts before the read, or one later in a loop around the read. Every write still flows to the
 * declaration, except a precise write in the function body itself: the body runs once per call, so a read before it
 * can't see it and every read after it is reached directly. A read inside W's own right side comes before W ends, so
 * W never feeds it.
 *
 * Returns the stored values that skip the declaration and, per read, the nodes that feed it.
 */
function reachingDefs(w: Walk, binding: (t: Node) => Node | undefined, readsOf: Map<Node, Node[]>, scopeOfUse: Map<Node, string | undefined>) {
    const { f, declScope, parentScope, parentOf, scopeOwner, scopes } = w;
    const kindOf = new Map(scopes.map((s) => [s.id!, s.kind]));
    const LOOPS = new Set(["ForStatement", "WhileStatement", "DoWhileStatement", "ForInStatement", "ForOfStatement"]);
    const precise = new Set<Node>();
    const fed = new Map<Node, Node[]>();
    type Store = { v: Node; t: Node; op: Node; block?: Node };
    const stores = new Map<Node, Store[]>();
    for (const [v, t] of f.stores) {
        const d = binding(t);
        if (!d) continue;
        const op = v.type === "AssignmentExpression" ? v : parentOf.get(t)?.type === "VariableDeclarator" ? parentOf.get(t)! : v;
        pushTo(stores, d, { v, t, op });
    }
    // Is the scope chain from s up to the binding's scope free of functions (the use is in the function itself)?
    const sameFunction = (s: string | undefined, top: string) => {
        for (let x = s; x; x = parentScope.get(x)) {
            if (x === top) return true;
            if (kindOf.get(x) === "function") return false;
        }
        return false;
    };
    // The block the write runs unconditionally in, if any: walk up through comma sequences and assignment right sides
    // to a statement (or an if/return/throw test, a declaration) whose parent is a block.
    const blockOf = (op: Node): Node | undefined => {
        if (op.type !== "AssignmentExpression" && op.type !== "VariableDeclarator") return undefined;
        let n: Node = op;
        for (;;) {
            const p = parentOf.get(n);
            if (!p) return undefined;
            if (p.type === "SequenceExpression" || (p.type === "AssignmentExpression" && (p as { right: Node }).right === n) || p.type === "VariableDeclaration" || p.type === "ParenthesizedExpression") {
                n = p;
                continue;
            }
            const stmt = p.type === "ExpressionStatement" || (p.type === "IfStatement" && (p as { test: Node }).test === n) || p.type === "ReturnStatement" || p.type === "ThrowStatement";
            const at = stmt ? p : n.type === "VariableDeclaration" ? n : undefined;
            const block = at && parentOf.get(at);
            return block?.type === "BlockStatement" ? block : undefined;
        }
    };
    const inside = (n: Node, c: Node) => n.start! >= c.start! && n.end! <= c.end!;
    // The loops around n, up to the function fn.
    const loopsOf = (n: Node, fn: Node) => {
        const out: Node[] = [];
        for (let x = parentOf.get(n); x && x !== fn; x = parentOf.get(x)) if (LOOPS.has(x.type)) out.push(x);
        return out;
    };
    for (const [d, ss] of stores) {
        const top = declScope.get(d);
        if (!top || kindOf.get(top) !== "function") continue;
        const fn = scopeOwner.get(top)!;
        const rs = readsOf.get(d) ?? [];
        // only bindings with more than one value to tell apart: two stores, or a parameter and a store
        if (ss.length < 2 && !(fn as { params?: Node[] }).params?.includes(d)) continue;
        if (![...rs, ...ss.map((x) => x.t)].every((u) => sameFunction(scopeOfUse.get(u) ?? declScope.get(u), top))) continue;
        for (const x of ss) x.block = blockOf(x.op);
        const exact = ss.filter((x) => x.block).sort((a, b) => a.op.end! - b.op.end!);
        if (!exact.length) continue;
        const body = (fn as { body?: Node }).body;
        for (const x of exact) if (x.block === body) precise.add(x.v);
        for (const r of rs) {
            let last: Store | undefined;
            for (const x of exact) if (x.op.end! <= r.start! && inside(r, x.block!)) last = x;
            if (!last) continue; // the declaration feeds it, as before
            const loops = loopsOf(r, fn);
            const between = ss.some((x) => x !== last && x.op.end! > last.op.end! && (x.op.start! < r.start! || loops.some((l) => inside(x.op, l))));
            fed.set(r, between ? [last.v, d] : [last.v]);
        }
    }
    return { precise, fed };
}
