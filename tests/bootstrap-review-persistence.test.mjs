import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("bootstrap review rows prefer persisted matching and keep the source extraction as fallback", async () => {
  const route = await readFile(new URL("app/api/bootstrap/route.ts", root), "utf8");

  assert.match(route, /const canReadReviews = auth\.permissions\.includes\("reviews\.read"\)[\s\S]*const extractionRowsQuery = canReadReviews[\s\S]*WITH bootstrap_reviews/,
    "persisted review rows must only be loaded for users allowed to read reviews");
  assert.match(route, /FROM document_extraction_rows e[\s\S]*WHERE e\.company_id=\?/,
    "persisted matches must remain company scoped");
  assert.match(route, /rowsByDocument\.get\(String\(row\.source_document_id\)\)/);
  assert.match(route, /persistedRows\.length === 0 \? extraction/,
    "legacy documents without persisted rows must continue to use extraction_json");
  assert.match(route, /\.\.\.safeParse\(String\(item\.raw_json \?\? "\{\}"\)\)[\s\S]*extractionRowId:[\s\S]*rowKey:[\s\S]*rowNumber:[\s\S]*rowType:/);
  for (const field of ["customerGroupId", "customerId", "orgUnitId", "riskCount", "status"]) {
    assert.match(route, new RegExp(`${field}:`), `missing persisted review field: ${field}`);
  }
  assert.match(route, /extractionForResponse\(mergedExtraction, auth\.permissions\.includes\("reviews\.approve"\)\)/,
    "the merged extraction must retain the existing sensitive-data response policy");
});
