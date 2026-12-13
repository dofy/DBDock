import { test } from "node:test";
import assert from "node:assert/strict";
import { matchingTerms, parseTerms } from "../src/aiTerms.ts";

test("glossary ignores unrelated entries and rejects ambiguous syntax", () => {
  const source = "图书 = Book\npaid = orders.status = paid";
  assert.deepEqual(matchingTerms(source, "unpaid 图书").map(t => t.table), ["Book"]);
  assert.deepEqual(matchingTerms(source, "PAID orders").map(t => t.column), ["status"]);
  for (const bad of ["图书 =", "x=A\nx=B", "x=orders.status", "x=orders=paid"]) assert.equal(parseTerms(bad), null);
});
