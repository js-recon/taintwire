import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { expect, test } from "vitest";
import { flattenFiles, PARSER_OPTIONS } from "../src/index.js";

test("keepProps drops the other types' props and changes nothing else", () => {
    const rows = (keepProps?: Set<string>) =>
        [...flattenFiles([[parse("const a = {b: 1}; a[b].c(2);", PARSER_OPTIONS) as unknown as Node, "x.js"]], { keepProps }).nodes.values()].flat();
    const [all, some] = [rows(), rows(new Set(["MemberExpression"]))];
    expect(some.map((r) => r.props !== "{}")).toEqual(some.map((r) => r.type === "MemberExpression"));
    const rest = (rs: typeof all) => rs.map(({ id: _i, props: _p, ...r }) => r);
    expect(rest(some)).toEqual(rest(all));
    expect(new Set(all.map((r) => r.id)).size).toBe(all.length);
    for (const r of all) expect(r.id).toMatch(/^\w+_[0-9a-f]{16}$/);
});
