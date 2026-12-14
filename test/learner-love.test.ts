import { readFileSync } from "node:fs";
import { expect, test } from "vitest";

const loves = JSON.parse(readFileSync(new URL("../public/learner-love.json", import.meta.url), "utf8"));

test("every Learner Love entry has a quote, a name and a source", () => {
  expect(Array.isArray(loves)).toBe(true);
  expect(loves.length).toBeGreaterThan(1);
  for (const love of loves) {
    expect(Object.keys(love).sort()).toEqual(["name", "quote", "source"]);
    for (const value of Object.values(love)) expect(typeof value === "string" && value.trim()).toBeTruthy();
  }
});

test("every quote fits the tile: 140 characters at most", () => {
  for (const { quote } of loves) expect(quote.length, quote).toBeLessThanOrEqual(140);
});
