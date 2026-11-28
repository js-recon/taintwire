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
    for (const s of scopes
        .filter((s) => s.kind === "global" && order.has(s.file!))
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
 * not every value it ever gets (`t = f(t)`; a string later replaced by a function). Only straight-line writes are
 * precise: an assignment (or a declarator's initializer) that runs unconditionally in the function body itself, as a
 * statement, an element of a comma sequence, the right side of another assignment, or an if/return/throw test. Writes
 * in branches, loops, try blocks or nested functions, defaults and ++/-- stay merged in the binding's declaration, as
 * before; so do bindings of the global or module scope and bindings a nested function reads or writes.
 *
 * A precise write W feeds only the reads after it up to the next precise write, and not the declaration. A read gets
 * the last precise write that ends before it starts, plus the declaration when no precise write comes before it or an
 * imprecise write comes after that one (a loop or branch may have changed the value). A read inside W's own right side
 * comes before W ends, so W never feeds it. The function body runs top to bottom once per call, so a read before
 * every precise write can't see any of them: the declaration (parameters, imprecise writes) is all it gets.
 *
 * Returns the precise stored values (the AssignmentExpression or the initializer) and, per read, its feeding nodes.
 */
function reachingDefs(w: Walk, binding: (t: Node) => Node | undefined, readsOf: Map<Node, Node[]>, scopeOfUse: Map<Node, string | undefined>) {
    const { f, declScope, parentScope, parentOf, scopeOwner, scopes } = w;
    const kindOf = new Map(scopes.map((s) => [s.id!, s.kind]));
    const precise = new Set<Node>();
    const fed = new Map<Node, Node[]>();
    // stored value -> [target, the write node], per binding
    const stores = new Map<Node, { v: Node; t: Node; op: Node | undefined }[]>();
    for (const [v, t] of f.stores) {
        const d = binding(t);
        if (!d) continue;
        const op = v.type === "AssignmentExpression" ? v : parentOf.get(t)?.type === "VariableDeclarator" ? parentOf.get(t) : undefined;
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
    // Does the write run unconditionally in the body of fn? Walk up through comma sequences and assignment right
    // sides to a statement (or an if/return/throw test, a declaration) directly in fn's body block.
    const straightLine = (op: Node, fn: Node) => {
        let n: Node = op;
        for (;;) {
            const p = parentOf.get(n);
            if (!p) return false;
            if (p.type === "SequenceExpression" || (p.type === "AssignmentExpression" && (p as { right: Node }).right === n) || p.type === "VariableDeclaration" || p.type === "ParenthesizedExpression") {
                n = p;
                continue;
            }
            const stmt = p.type === "ExpressionStatement" || (p.type === "IfStatement" && (p as { test: Node }).test === n) || p.type === "ReturnStatement" || p.type === "ThrowStatement";
            const at = stmt ? p : n.type === "VariableDeclaration" ? n : undefined;
            if (!at) return false;
            const body = parentOf.get(at);
            return !!body && body.type === "BlockStatement" && parentOf.get(body) === fn;
        }
    };
    for (const [d, ss] of stores) {
        const top = declScope.get(d);
        if (!top || kindOf.get(top) !== "function") continue;
        const fn = scopeOwner.get(top)!;
        const rs = readsOf.get(d) ?? [];
        // only bindings with more than one value to tell apart: two stores, or a parameter and a store
        if (ss.length < 2 && !(fn as { params?: Node[] }).params?.includes(d)) continue;
        if (![...rs, ...ss.map((x) => x.t)].every((u) => sameFunction(scopeOfUse.get(u) ?? declScope.get(u), top))) continue;
        const exact = ss.filter((x) => x.op && straightLine(x.op, fn)).sort((a, b) => a.op!.end! - b.op!.end!);
        if (!exact.length) continue;
        const loose = ss.filter((x) => !exact.includes(x)).map((x) => (x.op ?? x.v).start!);
        for (const x of exact) precise.add(x.v);
        for (const r of rs) {
            let last: (typeof exact)[number] | undefined;
            for (const x of exact) if (x.op!.end! <= r.start!) last = x;
            if (!last) continue; // the declaration feeds it, as before
            fed.set(r, loose.some((o) => o > last.op!.end!) ? [last.v, d] : [last.v]);
        }
    }
    return { precise, fed };
}
