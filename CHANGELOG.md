# Changelog

## 0.2.0-alpha.10 - 2026-12-21

### Security

- Update the locked versions of `semver` and `vite` to address GHSA-rfgr-cjwv-66j6 and GHSA-p4f5-76q4-ffq7.

### Added

- Record `returnsParamOrFalsy` in a function node's `props` when the function returns one unchanged parameter or a falsy value. Queries can use the zero-based parameter index to follow values through these helpers. Existing graphs remain readable.

## 0.2.0-alpha.9 - 2026-12-13

### Security

- Override `tar` to 8.1.8 in the development dependency tree (via `@ladybugdb/core` → `cmake-js`) to address GHSA-25mm-r35j-6hgm. Installs use Ladybug's prebuilt binaries, which don't use `tar`; the override doesn't apply to packages that depend on taintwire.

### Added

- Interceptor and confinement queries may `RETURN barrier`: a string saying why the row fully restricts the value at this sink, or null. It lands on `PgqInterceptor.barrier`. When the same row (id, kind, text) comes back with and without a barrier, the one with the barrier is kept.

### Performance

- `runPgq` caches query results within a run, so selectors, interceptors and confinements that repeat a query with the same parameters run it once.

### Changed

- Flow searches stop at the rule's `maxHops` instead of walking up to 30 hops and filtering afterwards; `maxHops: 0` matches only sources inside the sink expression. In `deep` mode a node past the limit is no longer recorded, so a later round can still reach it by a shorter route.

## 0.2.0-alpha.8 - 2026-11-29

### Added

- Interceptor queries can use `$path`, the ordered node IDs from source to sink.
- Sink selectors support `exclusions` to filter matches using Cypher queries.

### Changed

- Local variable flow uses reaching definitions for straight-line writes, including writes in nested blocks. Conditional writes and loops retain conservative flows where needed.

## 0.2.0-alpha.7 - 2026-11-26

### Added

- Confinements: a sink selector with `from` can list `confinements`, Cypher queries that run once per finding, like interceptors, and report how the tainted value ends up in the sink (a same-origin path, a query string, a selector prefix, a sink API that confines its argument). They get `$sink`, `$source`, `$flow` (every node the source reaches, as the rule's deep flow follows it) and `$path` (the node ids from source to sink, in order). Each returns `id, file, line, col, kind, text`, and the rows land on `PgqFinding.confinements`. `validatePgq` and `checkPgqCypher` check them like interceptor queries. See [Confinements](https://taintwire.js-recon.io/next/api/pgq#confinements).

## 0.2.0-alpha.6 - 2026-11-23

### Fixed

- A sloppy-mode assignment `x = v` with no declaration of `x` anywhere creates a page global, but the write had no binding, so `v` never reached later reads of `x`. Inline event handlers are often written this way. `v` now flows to every unbound read of `x` in any scope and any file of the same `addFiles()` call. No `REFERS_TO` edge is added, so those reads stay globals. Assignments to existing `window` properties (`location`, `name`, `on*`, ...) are excluded.

## 0.2.0-alpha.5 - 2026-11-22

### Added

- Interceptors: a sink selector with `from` can list `interceptors`, Cypher queries that run once per finding with `$sink`, `$source`, `$flow` (the source and every node it reaches) and `$found` (the ids the earlier interceptor queries returned). Each returns `id, file, line, col, kind, text`. The rows land on `PgqFinding.interceptors`, deduplicated and sorted by position. They describe what stands between the source and the sink, such as the `if` a payload must pass. See [Interceptors](https://taintwire.js-recon.io/next/api/pgq#interceptors).
- `validatePgq` and `checkPgqCypher` check interceptor queries: they must be a list of PGCypher on a selector with `from`, and use no params other than the four above.

## 0.2.0-alpha.4 - 2026-11-21

### Added

- `addFiles()` links ES-module chunks (Vite/Rollup/esbuild): named, default and namespace imports, re-exports, `export *`, and `import()` (including Vite's preload wrapper, cs-mast's `Import` callee, Rolldown/Vite 8 template-literal specifiers, and exported getter-object namespaces read as `import().then(e => e.a)`). See [ES modules](https://taintwire.js-recon.io/next/bundlers/esm).
- `addFiles()` links classic (non-module) scripts through the global scope they share. A name that no scope of its own file binds resolves to another file's top-level `var`, `let`, `const` or `function`, and the later file in the call's order wins. `window.x = …` properties aren't linked.
- Progress callbacks: `addFiles(files, onProgress)` reports `(stage, done, total)` for its parse, link and load stages, and `runPgq(graph, rules, onRule)` reports `(done, rule)` after each rule.

### Fixed

- The parameters of array-method callbacks (`forEach`, `map`, `filter`, `reduce`, …) are tainted from the receiver, and `split()` passes its receiver through.
- A crash (temporal dead zone) on preload-wrapped `import()`. `import()` callback parameters are now resolved to a fixpoint.

### Changed

- Internal: `core.ts` is split into parse, schema, semantics, flatten, units and graph modules, and `flattenFiles` into per-pass modules under `src/flatten/`. Tests moved to `test/`.
## 0.2.0-alpha.3 - 2026-11-09

### Added

- `PookieGraph.open()` takes `bufferPoolMB` and `threads` (see the new [Memory](https://taintwire.js-recon.io/next/api/memory) page). In the Node build the buffer pool defaults to half of the memory the process may use, which is the container's limit if there is one. Ladybug's own default is sized from the host's RAM even inside a container, so it could grow past the container's limit until the container killed the process. Query threads default to 2 (`DEFAULT_THREADS`), where Ladybug ran one per core of the host.
- `moduleLinks(code, filename)` scans one file for the bundler module ids it registers and loads. `planUnits(links)` splits files into units: each file plus the files that define what it loads, transitively. Each unit can be loaded as its own graph.

### Fixed

- The Node backend now closes each query result once it is read. Open results kept native memory until they were garbage collected, which outlived the graph's `close()`. Opening graphs one after another grew memory by about 700 MB over 8 graphs.
- `load()` drops each table's rows once they are copied, so the JS heap shrinks during a load instead of holding every row to the end.

## 0.2.0-alpha.2 - 2026-11-06

### Added

- Docs: a new [PookieGraph aliases (pga)](https://taintwire.js-recon.io/next/api/pga) page. It covers the `pga` aliases (`lib/pga.pgq`) and the shared sink sets (`lib/sinks.pgq`) of the taintwire-queries pack: every alias and the Cypher it expands to, the 13 sink sets and what each one matches, and how to use them from another query pack given that the sandbox only allows imports from inside the same pack.

### Changed

- Docs: the pgq page's rule example now spreads a shared sink set into `cypher`. The Getting started and pgq pages define taintwire, PookieGraph and PookieGraph Query, show how to install the alpha from npm, and explain how selectors and rules divide the work.

No code changes since 0.2.0-alpha.1.

## 0.2.0-alpha.1 - 2026-11-06

### Added

- **PookieGraph queries (pgq).** A `.pgq` file is a TypeScript module of Cypher selectors (`PGSelector`) and rules (`PGRule`, with a severity of `info`, `low`, `medium`, `high` or `critical`). Selectors chain through `uses` (`$name` parameters) and follow taint flow with `from` (strict, lenient or deep, plus `maxHops`).
    - `loadPgq(files)` evaluates `.pgq` files in a sandboxed Node process. The process runs under the permission model and can read only its query pack. It can import only other `.pgq` files, and `fetch`, `getBuiltinModule` and `kill` are removed. Needs Node 22.15 or newer.
    - `validatePgq()` checks rules, and `checkPgqCypher()` compiles their queries against a graph.
    - `runPgq(graph, rules)` runs rules and returns findings with their source and hop count. Its flow runner comes from js-recon's analyze engine.
- `PookieGraph.open(path, { readOnly: true })` opens a saved graph without writing to it.
- `graph.addFiles()` and `flattenFiles()` load several files as one unit, linked through the bundler's module registry, with the new `IMPORTS` and `EXPORTS` edges. Supported registries:
    - webpack 5 (`push` and `__webpack_modules__` factories, `R.d` exports, `R(id)` namespaces)
    - webpack 4 (module arrays, the IIFE registry)
    - CommonJS (`module.exports`, `exports.k`) with `require.n/.t` interop
    - `import()`
    - `eval("<literal>")` builds, parsed as virtual files
    - Turbopack from Next.js 15.3 to 16.x
- Builtin pass-through `FLOWS_TO` edges for decoders and string methods (`decodeURIComponent`, `slice`, `trim`, `concat`, ...). Encoders get none.
- Versioned docs: `/` serves the latest stable release, and `/next` serves the docs for alpha and beta releases.

### Changed

- The graph is now called a **PookieGraph**, and `.pg` is its file extension. `TaintGraph` was renamed to `PookieGraph`; `TaintGraph` remains as a deprecated alias.

## 0.1.1 - 2026-10-07

### Added

- Browser support: `@js-recon/taintwire/browser` (also picked by bundlers through the `browser` export condition) runs the same API on LadybugDB's WASM build. Install `@ladybugdb/wasm-core@0.21.2` alongside it; it is an optional peer dependency. `setWorkerPath()` points Ladybug at its worker script.
- `TaintGraph.open(path, { backend })`, the `Backend` type and `wasmBackend()` for running on another Ladybug build.

### Changed

- The engine no longer imports `node:crypto`, `node:fs` or `node:module`. cs-mast's Babel 7 node types come from a pinned `@babel/types-7` alias instead of a `createRequire` lookup.

## 0.1.0 - 2026-10-07

First public release on npm as `@js-recon/taintwire`.

### Added

- `taintwire.import()` parses JavaScript (through CS-MAST by default, or plain Babel) into an embedded LadybugDB graph you can query with openCypher. `graph.add()` loads more files into the same graph.
- Every AST node becomes a graph node with its CS-MAST-S structural hash. Parent-to-child links are stored as `SON` edges.
- `TaintGraph.save()` writes the graph to a LadybugDB file, and `TaintGraph.code()` maps a node id back to its source.
- Semantic layer:
    - scopes (`Scope` nodes, `CREATES_SCOPE`, `PARENT_SCOPE`, `IN_SCOPE`)
    - declarations (`DECLARES`)
    - references (`REFERS_TO`, `READS`, `WRITES`)
    - intra-procedural `FLOWS_TO`
- Static call graph: `CALLS`, `ARGUMENT_TO`, `RETURNS_TO`.
- `RELATIONS`, the stable list of edge-table names.
- `npm run graph:stats -- <file.lbug>` prints what a saved graph contains.
- Docs site at https://taintwire.js-recon.io.

### Fixed

- Child keys now come from both Babel and cs-mast, so subtrees cs-mast walks but Babel doesn't (for example TS enum `members`) are no longer dropped from the graph.
- Callee aliases resolve iteratively in linear time.
- Params and vars now shadow a named function expression's own name.
- Opening a graph creates every relationship table.
