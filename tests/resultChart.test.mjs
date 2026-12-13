import { test } from "node:test";
import assert from "node:assert/strict";
import { chartBars, chartColumns, numericCell, CHART_LIMIT } from "../src/resultChart.ts";

test("chart accepts SQL numeric strings without coercing NULL or text to zero", () => {
  for (const v of ["", " ", false, null, Infinity, "0x10", "9007199254740993", "2 books", "1e999"])
    assert.equal(numericCell(v), null);
  const data = { columns: ["group", "count", "count", "blank"], rows: [["Art", "2.5e1", 4, null], ["Travel", "75", null, null]] };
  assert.deepEqual(chartColumns(data), { metrics: [1, 2], label: 0 });
  assert.deepEqual(chartBars(data, 1, 0).bars.map(x => x.share), ["25.0%", "75.0%"]);
  assert.equal(chartBars(data, 2, 0).bars[1].value, "NULL");
  assert.equal(chartBars(data, 2, 0).bars[0].share, null);
  assert.deepEqual(chartColumns({ columns: ["x"], rows: [[1], ["oops"]] }).metrics, []);
});

test("negative and positive bars meet at zero, and all-zero series stay finite", () => {
  const { zero, bars } = chartBars({ rows: [[-1], [0], [3]] }, 0, -1);
  assert.equal(zero, 25);
  assert.deepEqual(bars.map(b => [b.left,b.width,b.share]), [[0,25,null],[25,0,null],[25,75,null]]);
  assert.equal(chartBars({ rows: [[0]] }, 0, -1).bars[0].width, 0);
});

test("chart bounds DOM rows, suppresses partial percentages and leaves export data intact", () => {
  const data = { rows: Array.from({ length: 5000 }, (_,i) => [i]) };
  const { bars } = chartBars(data, 0, -1);
  assert.equal(bars.length, CHART_LIMIT);
  assert.equal(bars[0].share, null);
  assert.equal(data.rows.length, 5000);
  assert.equal(chartBars({ rows: [[4]], truncated: true }, 0, -1).bars[0].share, null);
});
