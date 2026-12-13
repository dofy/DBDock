import { test } from "node:test";
import assert from "node:assert/strict";
import { reviewClauses } from "../src/aiSqlReview.ts";

test("review preserves the output, join, grouping and row limit of the outer query", () => {
  const clauses = ["SELECT c.name, SUM(i.quantity) AS qty", "FROM customers c",
    "LEFT OUTER JOIN items i ON i.buyer=c.id", "WHERE c.id IN (SELECT id FROM paid) AND c.name <> 'LIMIT 1'",
    "GROUP BY c.name", "ORDER BY qty DESC", "LIMIT 3"];
  for (const dialect of ["sqlite", "mysql", "postgres", "d1"]) {
    assert.deepEqual(reviewClauses(clauses.join(" ") + ";", dialect), clauses);
  }
  assert.deepEqual(reviewClauses('SELECT "from" FROM "Book"', "postgres"), ['SELECT "from"', 'FROM "Book"']);
  for (const sql of ["SELECT 1; SELECT 2", "SELECT 1 UNION SELECT 2", "UPDATE books SET title = 'x'"]) {
    assert.deepEqual(reviewClauses(sql, "sqlite"), []);
  }
});
