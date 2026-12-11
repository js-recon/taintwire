// Reaching definitions for a function's local bindings (names.ts reachingDefs): a read sees the straight-line write
// before it, not every value the binding ever gets.
import { afterAll, beforeAll, expect, test } from "vitest";
import * as taintwire from "../src/index.js";
import { reaches } from "./test-utils.js";

const SRC: Record<string, string> = {
    // a parameter overwritten by a value built from it: the call's argument reaches the right side's read of t, the
    // URL in exec() doesn't (the write comes after the read)
    selfRhs: `function param(t) {
    t = t + "|" + location.search;
    return t;
}
param("otreset");`,
    // a stored string replaced by a function before the timer: the timer gets the function
    reassigned: `function sync(d, b) {
    var e, r;
    if (e = d.localStorage.getItem(b), r !== e) r = e;
    e = function () { return 1; }, ok ? setTimeout(e, 10) : e();
}`,
    // a write in a branch: both values may reach
    branch: `function br(c) {
    var v = location.hash;
    if (c) { v = "x"; }
    document.body.innerHTML = v;
}`,
    // a write in a loop after the read: the next iteration reads it
    loop: `function lp(n) {
    var v = "a";
    for (var i = 0; i < n; i++) { document.body.innerHTML = v; v = location.hash; }
}`,
    // a binding a nested function writes: merged, as before
    captured: `function cap() {
    var v = location.hash;
    v = "x";
    (function () { v = location.search; })();
    document.body.innerHTML = v;
}`,
    // a chain of straight-line writes keeps the taint
    chain: `function ch() {
    var u = location.hash;
    u = u.slice(1);
    location.href = u;
}`,
    // a write in a nested block (else if) reaches the reads after it inside that block, and the declaration
    nested: `function nb(s, k, a) {
    var e;
    if (a) {
        e = s.getItem(k);
    } else if (k) {
        if (e = s.getItem(k), e !== a) a = e;
        e = function () { return 1; }, x = e;
    }
    document.title = e;
}`,
    // the kill: the URL value is replaced before the sink
    killed: `function kl() {
    var u = location.hash;
    u = "/home";
    location.href = u;
}`,
    // A parameter written on one path only (the minified default-argument idiom), read through another binding
    defaultParam: `function param(name, url) {
    url || (url = window.location.href);
    var m = url;
    return m;
}
var v = param("ver");
s.src = "https://cdn.example.com/x/" + v;`,
};

let g: taintwire.PookieGraph;
beforeAll(async () => {
    g = await taintwire.PookieGraph.open(":memory:", { parser: "babel" });
    for (const [name, src] of Object.entries(SRC)) await g.add(src, `${name}.js`);
}, 120_000);
afterAll(async () => g.close());
const r = (name: string, from: string, to: string) => reaches(g, `${name}.js`, SRC[name], from, to);

test("t = f(t): the argument reaches the read of t, the new value doesn't", async () => {
    expect(await r("selfRhs", '"otreset"', 't + "|"')).toBe(true);
    expect(await r("selfRhs", "location.search", 't + "|"')).toBe(false);
    expect(await r("selfRhs", "location.search", "return t;")).toBe(true);
});

test("a string replaced by a function: the timer argument is the function only", async () => {
    expect(await r("reassigned", "d.localStorage.getItem(b)", "r = e")).toBe(true);
    const timer = SRC.reassigned.indexOf("setTimeout(e");
    const rows = await g.query(
        `MATCH (c:CallExpression)-[:SON {key: 'arguments'}]->(a:Identifier) WHERE c.file = 'reassigned.js' AND c.startOffset = ${timer}
MATCH (s)-[:FLOWS_TO* ACYCLIC 1..20]->(a) WHERE s.type = 'CallExpression' RETURN count(s) AS n`
    );
    expect(Number(rows[0].n)).toBe(0); // getItem(b) doesn't reach setTimeout's e
});

test("a write in a branch or a loop keeps both values", async () => {
    expect(await r("branch", "location.hash", "document.body.innerHTML = v")).toBe(true);
    expect(await r("branch", '"x"', "document.body.innerHTML = v")).toBe(true);
    expect(await r("loop", "location.hash", "document.body.innerHTML = v")).toBe(true);
});

test("a binding a nested function writes stays merged", async () => {
    expect(await r("captured", "location.hash", "document.body.innerHTML = v")).toBe(true);
    expect(await r("captured", "location.search", "document.body.innerHTML = v")).toBe(true);
});

test("straight-line chains keep the taint, and a later constant kills it", async () => {
    expect(await r("chain", "location.hash", "location.href = u")).toBe(true);
    expect(await r("killed", "location.hash", "location.href = u")).toBe(false);
    expect(await r("killed", '"/home"', "location.href = u")).toBe(true);
});

test("a straight-line write in a nested block reaches the reads after it in that block only", async () => {
    expect(await r("nested", "s.getItem(k)", "document.title = e")).toBe(true); // outside the block: both
    expect(await r("nested", "s.getItem(k)", "x = e")).toBe(false);
    expect(await r("nested", "function () { return 1; }", "x = e")).toBe(true);
    expect(await r("nested", "function () { return 1; }", "document.title = e")).toBe(true);
});

test("a conditionally written parameter reaches the reads after it, through another binding and the call", async () => {
    expect(await r("defaultParam", "window.location.href", "return m;")).toBe(true);
    expect(await r("defaultParam", "window.location.href", '"https://cdn.example.com/x/" + v')).toBe(true);
});
