import { expect, test } from "vitest";
import * as taintwire from "../src/index.js";

// The returnsParamOrFalsy summary of the outermost function in `code` (undefined when it has none).
async function summary(code: string, parser: "cs-mast" | "babel" = "cs-mast") {
    const g = await taintwire.PookieGraph.open(":memory:", { parser });
    try {
        await g.add(code, "s.js");
        const rows = await g.query(
            "MATCH (f) WHERE f.type IN ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'] RETURN f.props AS props ORDER BY f.startOffset LIMIT 1"
        );
        return JSON.parse(rows[0].props as string).returnsParamOrFalsy as number | undefined;
    } finally {
        await g.close();
    }
}

const HAS: Record<string, [string, number]> = {
    direct: ["function f(a) { return a; }", 0],
    second: ["function f(a, b) { return b; }", 1],
    ternaryNull: ["function f(a) { return bad.test(a) ? null : a; }", 0],
    nullFirst: ["function f(a) { return a ? a : null; }", 0],
    sequence: ["function f(a) { if (!a) return a; var x = clean(a); return bad.test(x) ? (log(x), null) : a; }", 0],
    multiple: [
        "function f(a) { if (!a) return; if (a.length > 9) return ''; if (x) return false; if (y) return 0; if (z) return void 0; return a; }",
        0,
    ],
    undefinedName: ["function f(a) { if (x) return undefined; return a; }", 0],
    logical: ["function f(a) { return ok(a) && a; }", 0],
    or: ["function f(a) { return a || null; }", 0],
    arrow: ["const f = (a) => (ok(a) ? a : null);", 0],
    arrowBlock: ["const f = (a) => { return a; };", 0],
    expression: ["var f = function (a, b) { return check(b) ? b : null; };", 1],
    readOnly: ["function f(a) { var d = decodeURIComponent(a); return d.indexOf('<') < 0 ? a : null; }", 0],
    innerArrowReturn: ["function f(a) { [1].map((v) => v + 1); return a; }", 0],
};

const NOT: Record<string, string> = {
    reassigned: "function f(a) { a = a.trim(); return a; }",
    reassignedInBranch: "function f(a) { if (x) a = ''; return a; }",
    updated: "function f(a) { a++; return a; }",
    redeclared: "function f(a) { var a = clean(a); return a; }",
    nestedWrite: "function f(a) { g(() => { a = 1; }); return a; }",
    nestedDecl: "function f(a) { function a() {} return a; }",
    destructuringWrite: "function f(a) { [a] = x; return a; }",
    trim: "function f(a) { return a.trim(); }",
    concat: "function f(a) { return a + ''; }",
    call: "function f(a) { return clean(a); }",
    otherValue: "function f(a) { return x ? a : 'none'; }",
    twoParams: "function f(a, b) { return x ? a : b; }",
    outerParam: "function o(p) { return function f(a) { return p; }; }",
    onlyFalsy: "function f(a) { return null; }",
    noReturn: "function f(a) { g(a); }",
    truthyLiteral: "function f(a) { return x ? a : true; }",
    orLeft: "function f(a) { return x || a; }",
    arguments: "function f(a) { arguments[0] = 'x'; return a; }",
    eval: "function f(a) { eval(s); return a; }",
    async: "async function f(a) { return a; }",
    generator: "function* f(a) { return a; }",
    defaulted: "function f(a = '/home') { return a; }",
    destructured: "function f({ a }) { return a; }",
    rest: "function f(...a) { return a; }",
    shadowed: "function f(a) { { let a = 1; return a; } }",
};

for (const parser of ["cs-mast", "babel"] as const) {
    for (const [name, [code, i]] of Object.entries(HAS))
        test(`${parser}: returnsParamOrFalsy ${name}`, async () => expect(await summary(code, parser)).toBe(i));
    for (const [name, code] of Object.entries(NOT))
        test(`${parser}: no returnsParamOrFalsy ${name}`, async () =>
            expect(await summary(code, parser)).toBeUndefined());
}

test("the summary survives save() and reopen", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "tw-summary-"));
    try {
        const g = await taintwire.PookieGraph.open();
        await g.add("function f(a) { return a ? a : null; }\nf(x);", "s.js");
        await g.save(join(dir, "s.pg"));
        await g.close();
        const h = await taintwire.PookieGraph.open(join(dir, "s.pg"), { readOnly: true });
        const [row] = await h.query("MATCH (:CallExpression)-[:CALLS]->(f) RETURN f.props AS props");
        await h.close();
        expect(JSON.parse(row.props as string).returnsParamOrFalsy).toBe(0);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
