/** Geometry tests for the advanced modelling features (real OpenCascade in Node). */
import { createRequire } from "node:module";
import { beforeAll, describe, expect, it } from "vitest";
import opencascade from "replicad-opencascadejs";
import { makeCylinder, measureShapeVolumeProperties, setOC } from "replicad";
import {
  type CoilFeature,
  type DraftFeature,
  type ExtrudeFeature,
  type Feature,
  type JointFeature,
  type OffsetFaceFeature,
  type OffsetFeature,
  type PrimitiveFeature,
  type ScaleFeature,
  type SketchEntity,
  type SketchFeature,
  type SplitFeature,
  type SweepFeature,
  type WhittleDocument,
  makeCoil,
  makeDraft,
  makeExtrude,
  makeOffset,
  makeConstructionPlane,
  makeJoint,
  makeOffsetFace,
  makePipe,
  makePrimitive,
  makeScale,
  makeSketch,
  makeSplit,
  makeSweep,
  newDocument,
  uid,
} from "@whittle/core";
import { Builder, hollowOut } from "../src/build";
import { exportShapes } from "../src/exporters";

beforeAll(async () => {
  const require = createRequire(import.meta.url);
  const wasm = require.resolve("replicad-opencascadejs/wasm");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setOC(await (opencascade as any)({ locateFile: () => wasm }));
});

function push<T extends Feature>(doc: WhittleDocument, f: T, body = false): T {
  doc.features.push(f);
  if (body) doc.bodies[f.id] = { name: f.name, color: "#ccc", visible: true };
  return f;
}

function sketch(doc: WhittleDocument, entities: SketchEntity[], plane: SketchFeature["plane"] = { kind: "origin", plane: "XY", offset: "0" }): SketchFeature {
  const s = makeSketch(doc, plane) as SketchFeature;
  s.entities.push(...entities);
  return push(doc, s);
}

const square = (size: number): SketchEntity => ({ id: uid("e"), type: "rect", x: "0", y: "0", w: String(size), h: String(size), anchor: "center" });
const circle = (r: number, cx = 0, cy = 0): SketchEntity => ({ id: uid("e"), type: "circle", cx: String(cx), cy: String(cy), r: String(r) });

const ok = (r: ReturnType<Builder["regen"]>) => {
  const bad = r.status.filter((s) => s.state !== "ok");
  expect(bad, JSON.stringify(bad)).toHaveLength(0);
};

function box(doc: WhittleDocument, w = 20, d = 20, h = 20): PrimitiveFeature {
  const b = makePrimitive(doc, "box") as PrimitiveFeature;
  b.width = String(w);
  b.depth = String(d);
  b.height = String(h);
  return push(doc, b, true);
}

/** The volume a binary STL encloses. */
function stlVolume(stl: Uint8Array): number {
  const v = new DataView(stl.buffer, stl.byteOffset);
  let sum = 0;
  for (let i = 0; i < v.getUint32(80, true); i++) {
    const at = (k: number) => v.getFloat32(96 + i * 50 + k * 4, true);
    sum += at(0) * (at(4) * at(8) - at(5) * at(7)) - at(1) * (at(3) * at(8) - at(5) * at(6)) + at(2) * (at(3) * at(7) - at(4) * at(6));
  }
  return sum / 6;
}

describe("extrude options", () => {
  it("extrudes two different distances each way", () => {
    const doc = newDocument();
    const s = sketch(doc, [square(10)]);
    const ex = push(doc, makeExtrude(doc, s.id) as ExtrudeFeature, true);
    ex.extent = "two";
    ex.distance = "6";
    ex.distance2 = "4";
    const r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies[0]!.volume).toBeCloseTo(1000, 0);
    expect(r.bodies[0]!.bbox[0][2]).toBeCloseTo(-4, 3);
    expect(r.bodies[0]!.bbox[1][2]).toBeCloseTo(6, 3);
  });

  it("tapers a square into a frustum with the right volume", () => {
    const doc = newDocument();
    const s = sketch(doc, [square(20)]);
    const ex = push(doc, makeExtrude(doc, s.id) as ExtrudeFeature, true);
    ex.distance = "10";
    ex.taper = "atan(0.5)";
    // Each side moves in by 10 * 0.5 = 5 mm: 20 -> 10 mm square.
    const r = new Builder().regen(doc, "final");
    ok(r);
    const h = 10;
    const expected = (h / 3) * (400 + 100 + Math.sqrt(400 * 100));
    expect(r.bodies[0]!.volume).toBeCloseTo(expected, 0);
  });

  it("keeps a hole drafted the other way", () => {
    const doc = newDocument();
    const s = sketch(doc, [square(40), circle(5)]);
    const ex = push(doc, makeExtrude(doc, s.id) as ExtrudeFeature, true);
    ex.distance = "10";
    ex.taper = "5";
    const r = new Builder().regen(doc, "final");
    ok(r);
    // The outline shrinks and the hole grows by 10 * tan(5 deg) on each wall.
    const k = 10 * Math.tan((5 * Math.PI) / 180);
    const frustum = (a1: number, a2: number) => (10 / 3) * (a1 + a2 + Math.sqrt(a1 * a2));
    const expected = frustum(1600, (40 - 2 * k) ** 2) - frustum(Math.PI * 25, Math.PI * (5 + k) ** 2);
    expect(r.bodies[0]!.volume).toBeCloseTo(expected, -1);
  });

  it("twists a profile without changing its volume", () => {
    const doc = newDocument();
    const s = sketch(doc, [square(10)]);
    const ex = push(doc, makeExtrude(doc, s.id) as ExtrudeFeature, true);
    ex.distance = "30";
    ex.twist = "90";
    const r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies[0]!.volume).toBeCloseTo(3000, -1);
  });

  it("refuses taper and twist together", () => {
    const doc = newDocument();
    const s = sketch(doc, [square(10)]);
    const ex = push(doc, makeExtrude(doc, s.id) as ExtrudeFeature, true);
    ex.taper = "2";
    ex.twist = "10";
    const r = new Builder().regen(doc, "final");
    expect(r.status.find((x) => x.id === ex.id)?.state).toBe("error");
  });
});

describe("tilted sketch planes", () => {
  it("tilts the XY plane about X by 90 degrees so extrusions go along -Y", () => {
    const doc = newDocument();
    const s = sketch(doc, [square(10)], { kind: "origin", plane: "XY", offset: "0", angle: "90", tilt: "x" });
    push(doc, makeExtrude(doc, s.id), true);
    const r = new Builder().regen(doc, "final");
    ok(r);
    const [min, max] = r.bodies[0]!.bbox;
    expect(max[1] - min[1]).toBeCloseTo(10, 3);
    expect(max[2] - min[2]).toBeCloseTo(10, 3);
    expect(min[1]).toBeCloseTo(-10, 3);
  });
});

describe("construction planes", () => {
  it("places a sketch on an offset, tilted plane built on another plane", () => {
    const doc = newDocument();
    const base = push(doc, makeConstructionPlane(doc, { kind: "origin", plane: "XY", offset: "10" }));
    const up = push(doc, makeConstructionPlane(doc, { kind: "construction", plane: base.id, offset: "5" }));
    const s = sketch(doc, [square(10)], { kind: "construction", plane: up.id, offset: "0" });
    push(doc, makeExtrude(doc, s.id) as ExtrudeFeature, true);
    const r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.planes).toHaveLength(2);
    const [min, max] = r.bodies[0]!.bbox;
    expect(min[2]).toBeCloseTo(15, 3);
    expect(max[2]).toBeGreaterThan(15);
  });

  it("reports a missing base plane", () => {
    const doc = newDocument();
    const p = push(doc, makeConstructionPlane(doc, { kind: "construction", plane: "gone", offset: "0" }));
    expect(new Builder().regen(doc, "final").status.find((x) => x.id === p.id)?.state).toBe("error");
  });
});

describe("joints", () => {
  const two = (doc: WhittleDocument) => {
    const a = box(doc, 10, 10, 10);
    const s = sketch(doc, [square(4)], { kind: "origin", plane: "XY", offset: "30" });
    const ex = push(doc, makeExtrude(doc, s.id) as ExtrudeFeature, true);
    ex.distance = "4";
    return [a, ex] as const;
  };

  it("turns the moving body about a point on the axis (revolute) and holds the other still", () => {
    const doc = newDocument();
    const [fixed, moving] = two(doc);
    const j = push(doc, makeJoint(doc, moving.id, fixed.id) as JointFeature);
    j.joint = "revolute";
    j.origin = "point";
    j.axis = "z";
    j.angle = "90";
    const r = new Builder().regen(doc, "final");
    ok(r);
    const m = r.bodies.find((b) => b.id === moving.id)!;
    // The 4 mm block was centred on the origin in XY; the quarter turn about the origin keeps that.
    expect((m.bbox[1][0] - m.bbox[0][0])).toBeCloseTo(4, 2);
    j.origin = "point";
    j.point = ["10", "0", "0"];
    const r2 = new Builder().regen(doc, "final");
    ok(r2);
    const m2 = r2.bodies.find((b) => b.id === moving.id)!;
    // Pivoting about (10,0): the block moves from near x = 0 to near y = -10.
    expect(m2.bbox[0][1]).toBeLessThan(-7);
    const f = r2.bodies.find((b) => b.id === fixed.id)!;
    expect(f.bbox[0][0]).toBeCloseTo(-5, 3);
  });

  it("slides along an axis and stops at its limit with a warning", () => {
    const doc = newDocument();
    const [fixed, moving] = two(doc);
    const j = push(doc, makeJoint(doc, moving.id, fixed.id) as JointFeature);
    j.joint = "slider";
    j.axis = "x";
    j.distance = "80";
    j.limited = true;
    j.min = "0";
    j.max = "25";
    const r = new Builder().regen(doc, "final");
    expect(r.status.find((x) => x.id === j.id)?.state).toBe("warning");
    const m = r.bodies.find((b) => b.id === moving.id)!;
    expect(m.bbox[0][0]).toBeCloseTo(-2 + 25, 2);
  });

  it("needs a moving body", () => {
    const doc = newDocument();
    const [fixed] = two(doc);
    const j = push(doc, makeJoint(doc, undefined, fixed.id) as JointFeature);
    expect(new Builder().regen(doc, "final").status.find((x) => x.id === j.id)?.state).toBe("incomplete");
  });
});

describe("press/pull", () => {
  const topFace = (doc: WhittleDocument) => {
    const b = new Builder().regen(doc, "final").bodies[0]!;
    const i = b.faces.findIndex((f) => f.surface === "PLANE" && f.normal[2] > 0.99);
    return { bodyId: b.id, ...b.faces[i]! };
  };

  it("pulls a flat face out to add material and pushes it in to remove material", () => {
    const doc = newDocument();
    box(doc, 20, 20, 20);
    const pp = push(doc, makeOffsetFace(doc) as OffsetFaceFeature);
    pp.faces = [topFace(doc)];
    pp.distance = "5";
    let r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies[0]!.volume).toBeCloseTo(20 * 20 * 25, 0);
    pp.distance = "-5";
    r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies[0]!.volume).toBeCloseTo(20 * 20 * 15, 0);
  });

  it("asks for a face first", () => {
    const doc = newDocument();
    box(doc);
    const pp = push(doc, makeOffsetFace(doc) as OffsetFaceFeature);
    expect(new Builder().regen(doc, "final").status.find((x) => x.id === pp.id)?.state).toBe("incomplete");
  });
});

describe("pipe", () => {
  const straight = (doc: WhittleDocument) => sketch(doc, [{ id: uid("e"), type: "polyline", open: true, points: [["0", "0"], ["0", "30"]] }], { kind: "origin", plane: "XZ", offset: "0" });

  it("makes a hollow round tube along a path with no profile sketch", () => {
    const doc = newDocument();
    const f = makePipe(doc, straight(doc).id) as SweepFeature;
    f.pipe = { shape: "circle", size: "10", wall: "2" };
    push(doc, f, true);
    const r = new Builder().regen(doc, "final");
    ok(r);
    // Ring: outer radius 5, inner 3.
    expect(r.bodies[0]!.volume).toBeCloseTo(Math.PI * (25 - 9) * 30, 0);
  });

  it("makes a solid square rod when the wall is zero, and rejects a wall that is too thick", () => {
    const doc = newDocument();
    const f = makePipe(doc, straight(doc).id) as SweepFeature;
    f.pipe = { shape: "square", size: "6", wall: "0" };
    push(doc, f, true);
    ok(new Builder().regen(doc, "final"));
    expect(new Builder().regen(doc, "final").bodies[0]!.volume).toBeCloseTo(36 * 30, 0);
    f.pipe.wall = "3";
    expect(new Builder().regen(doc, "final").status.find((x) => x.id === f.id)?.state).toBe("error");
  });
});

describe("sweep", () => {
  it("sweeps a circle along an open straight path into a cylinder", () => {
    const doc = newDocument();
    const prof = sketch(doc, [circle(2)]);
    const path = sketch(doc, [{ id: uid("e"), type: "polyline", open: true, points: [["0", "0"], ["0", "30"]] }], { kind: "origin", plane: "XZ", offset: "0" });
    push(doc, makeSweep(doc, prof.id, path.id) as SweepFeature, true);
    const r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies[0]!.volume).toBeCloseTo(Math.PI * 4 * 30, 0);
  });

  // Smooth paths that straighten or bend back: following the curvature there twists the solid without any error.
  const BENDS: Record<string, [string, string][]> = {
    "one way": [["0", "0"], ["0", "20"], ["15", "35"], ["35", "40"]],
    "back and forth": [["0", "0"], ["10", "25"], ["-5", "50"], ["0", "80"]],
    gently: [["0", "0"], ["0", "30"], ["8", "60"], ["10", "90"]],
  };
  // By Pappus, a profile centred on the path sweeps its area times the path's length (measured from the solid itself).
  it.each(Object.entries(BENDS))("sweeps a solid and a tube along a path that bends %s, with exact volumes", async (_name, points) => {
    const volume = async (radii: number[], orientation: SweepFeature["orientation"]) => {
      const doc = newDocument();
      const prof = sketch(doc, radii.map((r) => circle(r)));
      const path = sketch(doc, [{ id: uid("e"), type: "polyline", open: true, smooth: true, points }], { kind: "origin", plane: "XZ", offset: "0" });
      const sw = push(doc, makeSweep(doc, prof.id, path.id) as SweepFeature, true);
      sw.orientation = orientation; // older files say "frenet": they must come out right too
      const b = new Builder();
      const r = b.regen(doc, "final");
      ok(r);
      const stl = (await exportShapes(doc, b.shapes(doc), "stl")).data;
      return { solid: r.bodies[0]!.volume, mesh: stlVolume(stl) };
    };
    const pipe = newDocument();
    const p = sketch(pipe, [{ id: uid("e"), type: "polyline", open: true, smooth: true, points }], { kind: "origin", plane: "XZ", offset: "0" });
    const f = makePipe(pipe, p.id) as SweepFeature;
    f.pipe = { shape: "circle", size: "6", wall: "1" };
    push(pipe, f, true);
    const tube = new Builder().regen(pipe, "final").bodies[0]!.volume;
    const straight = points.slice(1).reduce((n, q, i) => n + Math.hypot(+q[0] - +points[i]![0], +q[1] - +points[i]![1]), 0);
    expect(tube).toBeGreaterThanOrEqual(5 * Math.PI * straight * 0.999);
    for (const o of ["fixed", "frenet"] as const) {
      const hollow = await volume([3, 2], o);
      expect(hollow.solid / tube).toBeCloseTo(1, 3);
      expect(hollow.mesh / tube).toBeCloseTo(1, 1);
      expect((await volume([3], o)).solid / tube).toBeCloseTo(9 / 5, 3);
    }
  });

  it("refuses a hollow that lost or kept a piece", () => {
    const outer = makeCylinder(5, 10, [0, 0, 0], [0, 0, 1]);
    // An "inside" that sticks out breaks the promise that all of it is removed.
    expect(() => hollowOut(outer, [makeCylinder(2, 30, [0, 0, 0], [0, 0, 1])], "no")).toThrow("no");
    expect(measureShapeVolumeProperties(hollowOut(outer, [makeCylinder(2, 10, [0, 0, 0], [0, 0, 1])], "no")).volume).toBeCloseTo(Math.PI * 21 * 10, 3);
  });

  it("asks for picks when the sketches are missing", () => {
    const doc = newDocument();
    const sw = push(doc, makeSweep(doc, "", "") as SweepFeature, true);
    const r = new Builder().regen(doc, "final");
    expect(r.status.find((x) => x.id === sw.id)?.state).toBe("incomplete");
  });
});

describe("coil", () => {
  it("builds a spring whose volume matches its wire length", () => {
    const doc = newDocument();
    const c = push(doc, makeCoil(doc, "spring") as CoilFeature, true);
    c.radius = "10";
    c.pitch = "6";
    c.height = "30";
    c.size = "2";
    const r = new Builder().regen(doc, "final");
    ok(r);
    const turns = 30 / 6;
    const length = turns * Math.hypot(2 * Math.PI * 10, 6);
    expect(r.bodies[0]!.volume).toBeCloseTo(Math.PI * 1 * length, -1);
  });

  it("adds a thread to a rod", () => {
    const doc = newDocument();
    const rod = makePrimitive(doc, "cylinder") as PrimitiveFeature;
    rod.radius = "4";
    rod.height = "20";
    push(doc, rod, true);
    const t = push(doc, makeCoil(doc, "thread") as CoilFeature);
    t.op = "join";
    t.radius = "4";
    const r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]!.volume).toBeGreaterThan(Math.PI * 16 * 20);
  });

  it("offers a size that fits when the section is too large", () => {
    const doc = newDocument();
    const c = push(doc, makeCoil(doc, "spring") as CoilFeature, true);
    c.pitch = "2";
    c.size = "3";
    const r = new Builder().regen(doc, "final");
    const st = r.status.find((x) => x.id === c.id)!;
    expect(st.state).toBe("error");
    expect(st.fix?.field).toBe("size");
  });
});

describe("split, offset, scale, draft", () => {
  it("splits a box in two bodies", () => {
    const doc = newDocument();
    const b = box(doc);
    const sp = push(doc, makeSplit(doc, b.id) as SplitFeature, true);
    sp.offset = "5";
    const r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies).toHaveLength(2);
    const vols = r.bodies.map((x) => Math.round(x.volume)).sort((a, z) => a - z);
    expect(vols).toEqual([2000, 6000]);
  });

  it("trims one side away", () => {
    const doc = newDocument();
    const b = box(doc);
    const sp = push(doc, makeSplit(doc, b.id) as SplitFeature);
    sp.offset = "5";
    sp.keep = "below";
    const r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies).toHaveLength(1);
    expect(r.bodies[0]!.volume).toBeCloseTo(2000, 0);
  });

  it("reports a plane that misses the body", () => {
    const doc = newDocument();
    const b = box(doc);
    const sp = push(doc, makeSplit(doc, b.id) as SplitFeature, true);
    sp.offset = "50";
    const r = new Builder().regen(doc, "final");
    expect(r.status.find((x) => x.id === sp.id)?.state).toBe("error");
  });

  it("grows a box by an offset", () => {
    const doc = newDocument();
    const b = box(doc, 10, 10, 10);
    const of = push(doc, makeOffset(doc, b.id) as OffsetFeature);
    of.distance = "1";
    const r = new Builder().regen(doc, "final");
    ok(r);
    // 12 mm cube with rounded edges: between the cube (1000) and the 12 mm cube (1728).
    expect(r.bodies[0]!.volume).toBeGreaterThan(1600);
    expect(r.bodies[0]!.volume).toBeLessThan(1728);
  });

  it("shrinks a box by a negative offset", () => {
    const doc = newDocument();
    const b = box(doc, 10, 10, 10);
    const of = push(doc, makeOffset(doc, b.id) as OffsetFeature);
    of.distance = "-1";
    const r = new Builder().regen(doc, "final");
    ok(r);
    expect(r.bodies[0]!.volume).toBeCloseTo(512, 0);
  });

  it("scales a copy about its center", () => {
    const doc = newDocument();
    const b = box(doc, 10, 10, 10);
    const sc = push(doc, makeScale(doc, b.id) as ScaleFeature, true);
    sc.factor = "2";
    sc.copy = true;
    const r = new Builder().regen(doc, "final");
    ok(r);
    const vols = r.bodies.map((x) => Math.round(x.volume)).sort((a, z) => a - z);
    expect(vols).toEqual([1000, 8000]);
  });

  it("drafts the side faces of a box", () => {
    const doc = newDocument();
    box(doc, 20, 20, 10);
    const b = new Builder();
    const r0 = b.regen(doc, "final");
    const body = r0.bodies[0]!;
    const sides = body.faces.filter((f) => Math.abs(f.normal[2]) < 0.1).map((f) => ({ bodyId: body.id, ...f }));
    expect(sides).toHaveLength(4);
    const dr = push(doc, makeDraft(doc) as DraftFeature);
    dr.faces = sides;
    dr.angle = "5";
    const r = b.regen(doc, "final");
    ok(r);
    expect(Math.abs(r.bodies[0]!.volume - 4000)).toBeGreaterThan(50);
  });
});

describe("mesh data", () => {
  it("lists the boundary edges of every face", () => {
    const doc = newDocument();
    box(doc);
    const r = new Builder().regen(doc, "final");
    const b = r.bodies[0]!;
    expect(b.faceEdges).toHaveLength(6);
    for (const list of b.faceEdges) expect(list).toHaveLength(4);
  });

  it("reuses meshes of unchanged bodies", () => {
    const doc = newDocument();
    box(doc);
    const builder = new Builder();
    const a = builder.regen(doc, "final");
    const b = builder.regen(doc, "final");
    expect(b.bodies[0]!.positions).not.toBe(a.bodies[0]!.positions);
    expect(Array.from(b.bodies[0]!.positions)).toEqual(Array.from(a.bodies[0]!.positions));
  });
});

describe("exports", () => {
  it("writes valid OBJ, PLY and GLB files", async () => {
    const doc = newDocument();
    box(doc);
    const shapes = new Builder().shapes(doc);
    const obj = await exportShapes(doc, shapes, "obj");
    const text = new TextDecoder().decode(obj.data);
    expect(text.match(/^v /gm)?.length).toBe(8);
    expect(text.match(/^f /gm)?.length).toBe(12);

    const ply = await exportShapes(doc, shapes, "ply");
    expect(new TextDecoder().decode(ply.data.slice(0, 3))).toBe("ply");

    const glb = await exportShapes(doc, shapes, "glb");
    const dv = new DataView(glb.data.buffer, glb.data.byteOffset);
    expect(dv.getUint32(0, true)).toBe(0x46546c67);
    expect(dv.getUint32(8, true)).toBe(glb.data.byteLength);
    const jsonLen = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(glb.data.slice(20, 20 + jsonLen)));
    expect(json.meshes).toHaveLength(1);
    expect(json.accessors[0].max[1]).toBeCloseTo(0.02, 5);
  });
});
