/** Damaged and foreign files, inch fractions and decimal commas (December 2026 audit). */
import { describe, expect, it } from "vitest";
import { FileFormatError, createEvaluator, deserializeDocument, makeSweep, mergeParameterCsv, newDocument, serializeDocument } from "../src";

const enc = (v: unknown) => new TextEncoder().encode(typeof v === "string" ? v : JSON.stringify(v));

describe("damaged files", () => {
  it("never open with something changed, whichever bit was flipped", () => {
    const doc = newDocument("Bracket");
    doc.parameters.push({ id: "p", name: "width", expr: "37.25", kind: "length" });
    const good = serializeDocument(doc);
    const want = deserializeDocument(good);
    let refused = 0;
    for (let i = 0; i < good.length; i++) {
      const bad = good.slice();
      bad[i]! ^= 1 << (i % 8);
      try {
        expect(deserializeDocument(bad), `byte ${i}`).toEqual(want);
      } catch (e) {
        if (!(e instanceof FileFormatError)) throw e;
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(good.length / 3);
  });

  it("other JSON files are refused in plain words", () => {
    for (const v of [[], [1], {}, { name: "x" }]) expect(() => deserializeDocument(enc(v))).toThrow("This isn't a Whittle design.");
    expect(() => deserializeDocument(enc({ features: [{ id: "a", type: "sketch", name: "Base" }] }))).toThrow("Base has no plane");
  });
});

describe("inch fractions", () => {
  const ev = createEvaluator([{ id: "w", name: "w", expr: "1 in", kind: "length" }], "mm");
  const inches = (s: string) => {
    const r = ev.eval(s, "length");
    return r.ok ? r.value / 25.4 : r.error;
  };
  it.each([
    ["1/2 in", 0.5],
    ['3/4"', 0.75],
    ["1 1/2 in", 1.5],
    ["3/8 inch", 0.375],
    ["5' 6 1/2\"", 66.5],
    ["5' 1/2\"", 60.5],
    ["w + 1/4 in", 1.25],
    ["-1 1/2 in", -1.5],
    ["2 * (1/2 in)", 1],
    ["5' 6\"", 66],
    ["1 in / 2", 0.5],
  ])("%s", (s, want) => expect(inches(s)).toBeCloseTo(want as number, 9));

  it("leaves other divisions alone", () => {
    expect(inches("w / 2 in")).toMatch(/needs a length/);
    expect(inches("1 2 in")).toMatch(/Unexpected/);
    expect(inches("1/0 in")).toMatch(/Division by zero/);
    const mm = ev.eval("1/2", "length");
    expect(mm.ok && mm.value).toBe(0.5);
  });
});

describe("parameter sheets with decimal commas", () => {
  it("reads 1,5 as 1.5 when semicolons separate the cells, and names rows that aren't formulas", () => {
    const params: Parameters<typeof mergeParameterCsv>[0] = [];
    let n = 0;
    const r = mergeParameterCsv(params, "Name;Value\nwall;1,5\nlong;1234,75 mm\nbig;max(2,3)\nbad;1,,2\n", () => `p${n++}`);
    expect(params.map((p) => [p.name, p.expr])).toEqual([["wall", "1.5"], ["long", "1234.75 mm"], ["big", "max(2,3)"]]);
    expect(r.skipped).toEqual(["bad"]);
  });
});

it("a new sweep along a sketch keeps its profile steady", () => {
  expect(makeSweep(newDocument(), "a", "b")).toMatchObject({ orientation: "fixed" });
});
