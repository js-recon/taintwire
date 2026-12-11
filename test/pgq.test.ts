import { mkdtempSync, rmSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import * as taintwire from "../src/index.js";
import type { PGCypher, PGRule, PGSelector } from "../src/index.js";

const AT = "n.file AS file, n.line AS line, n.col AS col";
const urlSource: PGSelector = {
    cypher: {
        query: `MATCH (n:MemberExpression)-[:SON {key: 'property'}]->(p:Identifier), (n)-[:SON {key: 'object'}]->(o)
WHERE p.name IN ['hash', 'search'] AND o.name = 'location' RETURN n.id AS id, p.name AS kind, ${AT}`,
    },
};
const htmlSink: PGCypher = {
    query: `MATCH (a:AssignmentExpression)-[:SON {key: 'left'}]->(:MemberExpression)-[:SON {key: 'property'}]->(p:Identifier), (a)-[:SON {key: 'right'}]->(n)
WHERE p.name = 'innerHTML' AND NOT n.type IN ['StringLiteral'] RETURN n.id AS id, ${AT}`,
};
const rule = (sink: Partial<PGSelector> = {}): PGRule => ({
    id: "url_html",
    name: "URL to innerHTML",
    severity: "high",
    message: "URL value reaches innerHTML",
    return: [{ cypher: htmlSink, from: urlSource, ...sink }],
});
const run = async (code: string, rules: PGRule[]) => {
    const g = await taintwire.import(code, { filename: "a.js", parser: "babel" });
    try {
        return await taintwire.runPgq(g, rules);
    } finally {
        await g.close();
    }
};
const TWO_OPAQUE = `const p = new URLSearchParams(location.search), t = p.get("q"); document.body.innerHTML = t;`;

describe("validatePgq", () => {
    test("accepts a valid rule", () => expect(taintwire.validatePgq(rule())).toEqual([]));

    test("reports bad fields", () => {
        const errs = taintwire.validatePgq({ ...rule(), id: "", severity: "urgent", return: [{ cypher: [] }] });
        expect(errs.join("\n")).toMatch(/\.id: expected a non-empty string/);
        expect(errs.join("\n")).toMatch(/severity: expected one of info, low, medium, high, critical/);
        expect(errs.join("\n")).toMatch(/cypher: expected a PGCypher or a non-empty list/);
    });

    test("every $param needs a uses entry; strings and comments don't count", () => {
        const sel = {
            cypher: { query: "MATCH (n:Identifier) WHERE n.id IN $L AND n.name <> '$fetch' // $x\nRETURN n.id AS id" },
        };
        expect(taintwire.validatePgq({ ...rule(), return: [sel] })).toEqual([
            "url_html.return[0].cypher: $L isn't supplied by uses",
        ]);
        expect(taintwire.validatePgq({ ...rule(), return: [{ ...sel, uses: { L: urlSource } }] })).toEqual([]);
    });

    test("cycles, duplicate ids and mode without from", () => {
        const a: PGSelector = { cypher: { query: "RETURN 1" } };
        a.from = a;
        expect(taintwire.validatePgq({ ...rule(), return: [a] }).join()).toMatch(/depends on itself/);
        expect(taintwire.validatePgq([rule(), rule()]).join()).toMatch(/duplicate rule id/);
        expect(taintwire.validatePgq({ ...rule(), return: [{ cypher: htmlSink, mode: "deep" }] }).join()).toMatch(
            /only apply with from/
        );
    });
});

describe("runPgq", { timeout: 60000 }, () => {
    test("caches query results by text and parameters only within one run", async () => {
        const g = await taintwire.import("const a = 1; const b = 2;", { filename: "a.js", parser: "babel" });
        const calls = vi.spyOn(g, "query");
        const dependency = (name: string): PGSelector => ({
            cypher: { query: `MATCH (n:Identifier) WHERE n.name = '${name}' RETURN n.id AS id` },
        });
        const query = "MATCH (n:Identifier) WHERE n.id IN $L RETURN n.id AS id, n.file AS file, n.line AS line, n.col AS col";
        const selector = (name: string): PGSelector => ({ cypher: { query }, uses: { L: dependency(name) } });
        const rules = ["a", "a", "b"].map((name, i) => ({ ...rule(), id: `r${i}`, return: [selector(name)] }));
        try {
            const first = await taintwire.runPgq(g, rules);
            expect(first.errors).toEqual([]);
            expect(first.findings.map((f) => f.ruleId)).toEqual(["r0", "r1", "r2"]);
            expect(calls.mock.calls.filter(([text]) => text === query)).toHaveLength(2);
            const second = await taintwire.runPgq(g, rules);
            expect(second).toEqual(first);
            expect(calls.mock.calls.filter(([text]) => text === query)).toHaveLength(4);
        } finally {
            await g.close();
        }
    });

    test("caches empty and missing-label results, but retries other query failures", async () => {
        const g = await taintwire.import("const a = 1;", { filename: "a.js", parser: "babel" });
        const empty = "MATCH (n:Identifier) WHERE n.name = 'absent' RETURN n.id AS id";
        const missing = "MATCH (n:MissingLabelForCacheTest) RETURN n.id AS id";
        const failing = "MATCH (n:Identifier) RETURN n.id AS id";
        const query = g.query.bind(g);
        let failures = 0;
        const calls = vi.spyOn(g, "query").mockImplementation(async (text, params) => {
            if (text === failing && failures++ === 0) throw new Error("temporary failure");
            return query(text, params);
        });
        const rules = [empty, empty, missing, missing, failing, failing].map((text, i) => ({
            ...rule(), id: `r${i}`, return: [{ cypher: { query: text } }],
        }));
        try {
            const result = await taintwire.runPgq(g, rules);
            expect(result.errors.map((e) => e.ruleId)).toEqual(["r4", "r5"]); // second failure is missing location
            expect(result.errors[0].message).toBe("temporary failure");
            expect(calls.mock.calls.filter(([text]) => text === empty)).toHaveLength(1);
            expect(calls.mock.calls.filter(([text]) => text === missing)).toHaveLength(1);
            expect(calls.mock.calls.filter(([text]) => text === failing)).toHaveLength(2);
        } finally {
            await g.close();
        }
    });

    test("reuses flow queries across independent rules without changing findings", async () => {
        const g = await taintwire.import(TWO_OPAQUE, { filename: "a.js", parser: "babel" });
        const calls = vi.spyOn(g, "query");
        const rules = [rule(), { ...rule(), id: "second" }];
        try {
            const result = await taintwire.runPgq(g, rules);
            expect(result.errors).toEqual([]);
            expect(result.findings.map((f) => f.ruleId)).toEqual(["url_html", "second"]);
            const reach = calls.mock.calls.filter(([text]) => text.includes("RETURN s.id AS s, x.id AS x, length(p) AS hops"));
            expect(reach.length).toBeGreaterThan(0);
            expect(new Set(reach.map(([text, params]) => JSON.stringify([text, params]))).size).toBe(reach.length);
            const [first, second] = result.findings;
            expect({ ...first, ruleId: "second" }).toEqual(second);
        } finally {
            await g.close();
        }
    });

    test("onRule is called after each rule, in order, a failed one too", async () => {
        const bad: PGRule = {
            ...rule(),
            id: "bad",
            return: [{ cypher: { query: "MATCH (n:Identifier) RETURN n.id AS id" } }],
        };
        const calls: [number, string][] = [];
        const g = await taintwire.import(TWO_OPAQUE, { filename: "a.js", parser: "babel" });
        try {
            const { errors } = await taintwire.runPgq(g, [rule(), bad], (done, r) => calls.push([done, r.id]));
            expect(errors.map((e) => e.ruleId)).toEqual(["bad"]);
        } finally {
            await g.close();
        }
        expect(calls).toEqual([
            [1, "url_html"],
            [2, "bad"],
        ]);
    });

    test("deep mode follows a value through two opaque calls, with the source", async () => {
        const { findings, errors } = await run(TWO_OPAQUE, [rule()]);
        expect(errors).toEqual([]);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({
            ruleId: "url_html",
            severity: "high",
            file: "a.js",
            source: { kind: "search" },
        });
        expect(findings[0].hops).toBeGreaterThan(0);
    });

    test("strict and lenient stop at the opaque calls; maxHops drops long flows", async () => {
        expect((await run(TWO_OPAQUE, [rule({ mode: "strict" })])).findings).toHaveLength(0);
        expect((await run(TWO_OPAQUE, [rule({ mode: "lenient" })])).findings).toHaveLength(0);
        expect((await run(TWO_OPAQUE, [rule({ maxHops: 0 })])).findings).toHaveLength(0);
        expect(
            (await run(`document.body.innerHTML = location.hash.slice(1);`, [rule({ mode: "lenient" })])).findings
        ).toHaveLength(1);
    });

    test("bounds traversal by maxHops while retaining zero-hop widened matches", async () => {
        const code = `const value = location.hash; document.body.innerHTML = value;`;
        const baseline = await run(code, [rule({ mode: "strict" })]);
        expect(baseline.errors).toEqual([]);
        expect(baseline.findings).toHaveLength(1);
        const hops = baseline.findings[0].hops!;
        expect(hops).toBeGreaterThan(0);
        expect((await run(code, [rule({ mode: "strict", maxHops: hops })])).findings).toHaveLength(1);
        expect((await run(code, [rule({ mode: "strict", maxHops: hops - 1 })])).findings).toHaveLength(0);
        const direct = `document.body.innerHTML = location.hash.slice(1);`;
        expect((await run(direct, [rule({ mode: "deep", maxHops: 0 })])).findings).toHaveLength(1);
        const deep = await run(TWO_OPAQUE, [rule({ mode: "deep" })]);
        const deepHops = deep.findings[0].hops!;
        expect(deepHops).toBeGreaterThan(0);
        expect((await run(TWO_OPAQUE, [rule({ mode: "deep", maxHops: deepHops })])).findings).toHaveLength(1);
        expect((await run(TWO_OPAQUE, [rule({ mode: "deep", maxHops: deepHops - 1 })])).findings).toHaveLength(0);
    });

    test("uses passes ids as parameters; an empty dependency empties the selector", async () => {
        const handlers: PGSelector = {
            cypher: {
                query: `MATCH (c:CallExpression)-[:SON {key: 'callee'}]->(:MemberExpression)-[:SON {key: 'property'}]->(ae:Identifier),
      (c)-[a0:SON {key: 'arguments'}]->(t:StringLiteral), (c)-[a1:SON {key: 'arguments'}]->(h)
WHERE ae.name = 'addEventListener' AND a0.idx = 0 AND a1.idx = 1 AND t.value = 'message' RETURN h.id AS id, h.file AS file, h.line AS line, h.col AS col`,
            },
        };
        const data: PGSelector = {
            uses: { L: handlers },
            cypher: {
                query: `MATCH (f)-[:SON {key: 'params', idx: 0}]->(d:Identifier)<-[:REFERS_TO]-(e:Identifier)<-[:SON {key: 'object'}]-(n:MemberExpression)-[:SON {key: 'property'}]->(p:Identifier)
WHERE f.id IN $L AND p.name = 'data' RETURN n.id AS id, ${AT}`,
            },
        };
        const evalSink = `MATCH (c:CallExpression)-[:SON {key: 'callee'}]->(f:Identifier), (c)-[a:SON {key: 'arguments'}]->(n)
WHERE f.name = 'eval' AND a.idx = 0 RETURN n.id AS id, ${AT}`;
        const msg: PGRule = { ...rule(), id: "msg", return: [{ cypher: { query: evalSink }, from: data }] };
        const code = `function run(x) { eval(x); } window.addEventListener("message", (e) => run(e.data.expr));`;
        expect((await run(code, [msg])).findings).toHaveLength(1);
        expect((await run(`function run(x) { eval(x); } run(window.foo);`, [msg])).findings).toHaveLength(0);
    });

    test("a bare PGCypher in return is a finding per row; a failing rule doesn't stop the others", async () => {
        const plain: PGRule = { ...rule(), id: "plain", return: [htmlSink] };
        const broken: PGRule = {
            ...rule(),
            id: "broken",
            return: [{ cypher: { query: "MATCH (n:Identifier) RETURN n.id AS id" } }],
        };
        const { findings, errors } = await run(`el.innerHTML = x; el.innerHTML = y;`, [broken, plain]);
        expect(findings.map((f) => f.ruleId)).toEqual(["plain", "plain"]);
        expect(errors).toEqual([
            { ruleId: "broken", message: "a selector in return or from must RETURN id, file, line and col" },
        ]);
    });

    test("checkPgqCypher reports syntax errors, not missing labels", async () => {
        const g = await taintwire.PookieGraph.open();
        try {
            const bad: PGRule = {
                ...rule(),
                return: [{ cypher: { query: "MATCH (n:Identifier RETURN n" } }, htmlSink],
            };
            const errs = await taintwire.checkPgqCypher(g, [bad]);
            expect(errs).toHaveLength(1);
            expect(errs[0]).toMatch(/^url_html\.return\[0\]: /);
        } finally {
            await g.close();
        }
    });

    // an if whose test reads the tainted value; a second query reads the first one's rows through $found
    const guard: PGCypher = {
        query: `MATCH (g:IfStatement)-[:SON {key: 'consequent'}]->(br)-[:SON*0..10]->(k), (g)-[:SON {key: 'test'}]->(n)
WHERE k.id = $sink AND EXISTS { MATCH (n)-[:SON*0..10]->(x) WHERE x.id IN $flow }
RETURN n.id AS id, 'if' AS kind, 'must be true' AS text, ${AT}`,
    };
    const inGuard: PGCypher = {
        query: `MATCH (t)-[:SON*0..10]->(n:BinaryExpression) WHERE t.id IN $found
RETURN n.id AS id, 'check' AS kind, n.operator AS text, ${AT}`,
    };
    test("interceptors report a guard on the tainted value, and later queries get $found", async () => {
        const code = `var h = location.hash;
if (h.length > 3) { document.body.innerHTML = h; }
if (window.debug) { document.body.innerHTML = location.search; }`;
        const { findings, errors } = await run(code, [rule({ interceptors: [guard, inGuard] })]);
        expect(errors).toEqual([]);
        const byLine = Object.fromEntries(findings.map((f) => [f.line, f.interceptors]));
        expect(byLine[2]?.map((i) => `${i.kind} ${i.text} ${i.line}:${i.col}`)).toEqual(["if must be true 2:4", "check > 2:4"]);
        expect(byLine[3]).toBeUndefined(); // window.debug doesn't read the taint
    });

    test("interceptors get $path when a query names it: a call only counts when it is on the way to the sink", async () => {
        const code = `var h = location.hash, n = Number(h);
document.body.innerHTML = n;
document.title = String(h);
document.body.innerHTML = h;`;
        const onPath: PGCypher = {
            query: `MATCH (n:CallExpression)-[:SON {key: 'callee'}]->(f:Identifier) WHERE n.id IN $path AND f.name = 'Number'
RETURN n.id AS id, 'sanitizer' AS kind, 'number' AS text, ${AT}`,
        };
        const { findings, errors } = await run(code, [rule({ interceptors: [onPath] })]);
        expect(errors).toEqual([]);
        const byLine = Object.fromEntries(findings.map((f) => [f.line, f.interceptors?.map((i) => `${i.kind} ${i.text}`)]));
        expect(byLine[2]).toEqual(["sanitizer number"]);
        expect(byLine[4]).toBeUndefined(); // Number(h) is in $flow but not on this path
    });

    test("exclusions drop the findings they return a row for, per source", async () => {
        const code = `var h = location.hash;
if (window.legacy) { document.body.innerHTML = h; }
document.body.innerHTML = location.search;`;
        const legacyOnly: PGCypher = {
            query: `MATCH (k) WHERE k.id = $sink
MATCH (n:IfStatement)-[:SON {key: 'consequent'}]->(b) WHERE b.file = k.file AND b.startOffset <= k.startOffset AND b.endOffset >= k.endOffset
RETURN n.id AS id, 'env' AS kind, 'legacy only' AS text, ${AT}`,
        };
        const { findings, errors } = await run(code, [rule({ exclusions: [legacyOnly] })]);
        expect(errors).toEqual([]);
        expect(findings.map((f) => f.line)).toEqual([3]);
        expect(taintwire.validatePgq(rule({ exclusions: [{ query: "MATCH (n) WHERE n.id = $nope RETURN n" }] }))).toEqual([
            "url_html.return[0].exclusions[0]: $nope isn't one of $sink, $source, $flow, $found, $path",
        ]);
    });

    test("confinements get the deep $flow and the ordered source-to-sink $path", async () => {
        // a template on the path, past two opaque steps (the lenient interceptor $flow stops before p.get)
        const code = `const p = new URLSearchParams(location.search), t = p.get("q");
const u = \`<b>\${t}</b>\`;
document.body.innerHTML = u;`;
        const onPath: PGCypher = {
            query: `MATCH (n) WHERE n.id IN $path AND n.type IN ['TemplateLiteral', 'CallExpression', 'NewExpression'] AND n.id <> $source
  AND EXISTS { MATCH (s) WHERE s.id = $sink } AND EXISTS { MATCH (f) WHERE f.id IN $flow AND f.id = n.id }
RETURN n.id AS id, n.type AS kind, cast(list_position($path, n.id), 'STRING') + '/' + cast(size($path), 'STRING') AS text, ${AT}`,
        };
        const { findings, errors } = await run(code, [rule({ confinements: [onPath] })]);
        expect(errors).toEqual([]);
        const got = findings[0].confinements!.map((c) => `${c.kind} ${c.line}`);
        expect(got).toEqual(["NewExpression 1", "CallExpression 1", "TemplateLiteral 2"]);
        // in order along the path, and the sink is last
        const pos = findings[0].confinements!.map((c) => Number(c.text.split("/")[0]));
        expect(pos).toEqual([...pos].sort((a, b) => a - b));
        expect(findings[0].interceptors).toBeUndefined();
    });

    test("an annotation row keeps a barrier column when it is a string, and has none when it is null", async () => {
        const code = `document.body.innerHTML = "<b>" + location.hash + "</b>";`;
        const at = (barrier: string): PGCypher => ({
            query: `MATCH (n) WHERE n.id = $sink RETURN n.id AS id, 'k' AS kind, ${barrier} AS text, ${barrier} AS barrier, ${AT}`,
        });
        const { findings, errors } = await run(code, [
            rule({ confinements: [at("'why'")], interceptors: [{ query: at("NULL").query.replace("NULL AS text", "'t' AS text") }] }),
        ]);
        expect(errors).toEqual([]);
        expect(findings[0].confinements).toEqual([expect.objectContaining({ kind: "k", text: "why", barrier: "why" })]);
        expect(findings[0].interceptors![0]).not.toHaveProperty("barrier");
        // the same row from a later query with a barrier replaces it, and one without doesn't undo that
        const plain: PGCypher = { query: at("NULL").query.replace("NULL AS text", "'why' AS text") };
        const again = await run(code, [rule({ interceptors: [plain, at("'why'"), plain] })]);
        expect(again.findings[0].interceptors).toEqual([expect.objectContaining({ text: "why", barrier: "why" })]);
    });

    test("validatePgq checks confinement queries and their parameters", () => {
        const q = { query: "MATCH (n) WHERE n.id IN $path RETURN n" };
        expect(taintwire.validatePgq(rule({ confinements: [q] }))).toEqual([]);
        expect(taintwire.validatePgq(rule({ confinements: [{ query: "MATCH (n) WHERE n.id IN $found RETURN n" }] }))).toEqual([
            "url_html.return[0].confinements[0]: $found isn't one of $sink, $source, $flow, $path",
        ]);
        expect(taintwire.validatePgq({ ...rule(), return: [{ cypher: htmlSink, confinements: [q] }] })).toEqual([
            "url_html.return[0]: confinements only apply with from",
        ]);
    });

    test("validatePgq checks a selector's interceptor queries and their parameters", () => {
        expect(taintwire.validatePgq(rule({ interceptors: [guard] }))).toEqual([]);
        expect(taintwire.validatePgq(rule({ interceptors: [{ query: "MATCH (n) WHERE n.id = $nope RETURN n" }] }))).toEqual([
            "url_html.return[0].interceptors[0]: $nope isn't one of $sink, $source, $flow, $found, $path",
        ]);
        expect(taintwire.validatePgq(rule({ interceptors: {} as never }))).toEqual([
            "url_html.return[0].interceptors: expected a list of PGCypher",
        ]);
        expect(taintwire.validatePgq({ ...rule(), return: [{ cypher: htmlSink, interceptors: [guard] }] })).toEqual([
            "url_html.return[0]: interceptors only apply with from",
        ]);
    });
});

describe("read-only open", { timeout: 60000 }, () => {
    test("reads a saved PookieGraph without writing to it", async () => {
        const dir = mkdtempSync(join(tmpdir(), "tw-ro-"));
        try {
            const path = join(dir, "g.pg");
            const g = await taintwire.import(TWO_OPAQUE, { filename: "a.js", parser: "babel" });
            await g.save(path);
            await g.close();
            const before = readdirSync(dir).sort();
            const ro = await taintwire.PookieGraph.open(path, { readOnly: true });
            expect((await taintwire.runPgq(ro, [rule()])).findings).toHaveLength(1);
            await expect(ro.add("x", "b.js")).rejects.toThrow();
            await ro.close();
            expect(readdirSync(dir).sort()).toEqual(before);
            await expect(taintwire.PookieGraph.open(join(dir, "missing.pg"), { readOnly: true })).rejects.toThrow(
                /no PookieGraph/
            );
            expect(existsSync(join(dir, "missing.pg"))).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("loadPgq", { timeout: 60000 }, () => {
    const pack = (files: Record<string, string>) => {
        const dir = mkdtempSync(join(tmpdir(), "tw-pgq-"));
        for (const [name, src] of Object.entries(files)) writeFileSync(join(dir, name), src);
        return dir;
    };

    test("evaluates TypeScript, relative imports and shared selectors", async () => {
        const dir = pack({
            "lib.pgq": `import type { PGSelector } from "@js-recon/taintwire";
const at: string = "n.file AS file, n.line AS line, n.col AS col";
export const ids = (label: string): PGSelector => ({ cypher: { query: \`MATCH (n:\${label}) RETURN n.id AS id, \${at}\` } });
export const shared: PGSelector = ids("Identifier");`,
            "rule.pgq": `import type { PGRule } from "@js-recon/taintwire";
import { shared, ids } from "./lib.pgq";
console.log("debug output goes to stderr");
export default [
    { id: "a", name: "A", severity: "info", message: "m", return: [shared] },
    { id: "b", name: "B", severity: "low", message: "m", return: [shared, ids("StringLiteral")] },
] satisfies PGRule[];`,
        });
        try {
            const { rules, errors } = await taintwire.loadPgq([join(dir, "lib.pgq"), join(dir, "rule.pgq")]);
            expect(errors).toEqual([]);
            expect(rules.map((r) => r.id)).toEqual(["a", "b"]);
            expect(rules[0].return[0]).toBe(rules[1].return[0]); // one DAG node, evaluated once
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("sandbox: no builtins, packages, network, fs writes, or files outside the pack", async () => {
        const outside = mkdtempSync(join(tmpdir(), "tw-out-"));
        writeFileSync(join(outside, "x.pgq"), "export const x = 1;");
        const dir = pack({
            "fs.pgq": `import { readFileSync } from "node:fs"; export default readFileSync;`,
            "pkg.pgq": `import { PookieGraph } from "@js-recon/taintwire"; export default PookieGraph;`,
            "dyn.pgq": `await import("node:child_process"); export default 1;`,
            "builtin.pgq": `export default process.getBuiltinModule("node:fs");`,
            "fetch.pgq": `await fetch("http://127.0.0.1:1/"); export default 1;`,
            "outside.pgq": `import { x } from "${join(outside, "x.pgq")}"; export default x;`,
            "func.pgq": `export default { id: "f", name: "f", severity: "info", message: "m", return: [() => 1] };`,
            "kill.pgq": `process.kill(process.ppid); export default 1;`,
        });
        try {
            const files = readdirSync(dir).map((f) => join(dir, f));
            const { rules, errors } = await taintwire.loadPgq(files);
            expect(rules).toEqual([]);
            const by = (name: string) => errors.find((e) => e.startsWith(join(dir, name))) ?? "";
            for (const f of ["fs.pgq", "pkg.pgq", "dyn.pgq", "outside.pgq"])
                expect(by(f)).toMatch(/may only import other \.pgq files/);
            expect(by("builtin.pgq")).toMatch(/not a function/);
            expect(by("fetch.pgq")).toMatch(/fetch is not defined/);
            expect(by("kill.pgq")).toMatch(/not a function/);
            expect(by("func.pgq")).toMatch(/isn't data/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("a result bigger than a pipe buffer arrives whole", async () => {
        const dir = pack({
            "big.pgq": `export default Array.from({ length: 400 }, (_, i) => ({
    id: "r" + i, name: "r", severity: "info", message: "m",
    return: [{ query: "MATCH (n:Identifier) WHERE n.name <> '" + "x".repeat(1000) + "' RETURN n.id AS id" }],
}));`,
        });
        try {
            const { rules, errors } = await taintwire.loadPgq([join(dir, "big.pgq")]);
            expect(errors).toEqual([]);
            expect(rules).toHaveLength(400);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("validation errors carry the file", async () => {
        const dir = pack({
            "bad.pgq": `export default { id: "x", name: "x", severity: "urgent", message: "m", return: [] };`,
        });
        try {
            const { rules, errors } = await taintwire.loadPgq([join(dir, "bad.pgq")]);
            expect(rules).toEqual([]);
            expect(errors.join("\n")).toMatch(/bad\.pgq: x\.severity/);
            expect(errors.join("\n")).toMatch(/bad\.pgq: x\.return/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
