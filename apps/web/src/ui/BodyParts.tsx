/** The faces and edges of one body as a list, so they can be picked with the keyboard or a screen reader, not only in the 3D view. */
import type { BodyResult, EdgeInfo, FaceInfo } from "@whittle/kernel";
import { type LengthUnit, type Vec3, formatQuantity } from "@whittle/core";
import { handlePick, matchEdge, matchFace, pickableBodies, samePick } from "../state/actions";
import { type Pick, useApp } from "../state/store";

/** More rows than this are no help to anyone, and slow to draw. */
const MAX_ROWS = 200;

const SIDES: [Vec3, string][] = [
  [[0, 0, 1], "top"],
  [[0, 0, -1], "bottom"],
  [[0, -1, 0], "front"],
  [[0, 1, 0], "back"],
  [[1, 0, 0], "right"],
  [[-1, 0, 0], "left"],
];
const SURFACES: Record<string, string> = { PLANE: "Flat", CYLINDRE: "Round", CYLINDER: "Round", CONE: "Conical", SPHERE: "Spherical", TORUS: "Rounded" };
const CURVES: Record<string, string> = { LINE: "Straight", CIRCLE: "Round", ELLIPSE: "Oval" };

const facing = (n: Vec3) => SIDES.find(([d]) => d[0] * n[0] + d[1] * n[1] + d[2] * n[2] > 0.999)?.[1];
const at = (p: Vec3, unit: LengthUnit) => `at ${p.map((v) => formatQuantity(v, "length", unit).replace(/\s*[a-z"']+$/i, "")).join(", ")}`;

export function faceName(f: FaceInfo, unit: LengthUnit): string {
  const side = f.surface === "PLANE" ? facing(f.normal) : undefined;
  return `${SURFACES[f.surface] ?? "Curved"} face${side ? `, facing ${side}` : ""}, ${at(f.center, unit)}`;
}

export function edgeName(e: EdgeInfo, unit: LengthUnit): string {
  return `${CURVES[e.curve] ?? "Curved"} edge, ${formatQuantity(e.length, "length", unit)}, ${at(e.mid, unit)}`;
}

export function BodyParts({ body }: { body: BodyResult }) {
  const unit = useApp((s) => s.doc.units);
  const selection = useApp((s) => s.selection);
  const feature = useApp((s) => (s.session ? s.doc.features.find((f) => f.id === s.session!.featureId) : undefined));
  // While a step is edited, picks refer to the body as it was before that step, exactly as in the 3D view.
  const b = pickableBodies().find((x) => x.id === body.id) ?? body;
  const picked = (p: Pick & { kind: "face" | "edge" }) => {
    if (selection.some((s) => samePick(s, p))) return true;
    if (p.kind === "edge" && (feature?.type === "fillet" || feature?.type === "chamfer")) return feature.edges.some((r) => r.bodyId === b.id && matchEdge(b.edges, r) === p.index);
    if (p.kind === "face" && feature?.type === "shell") return feature.faces.some((r) => r.bodyId === b.id && matchFace(b.faces, r) === p.index);
    return false;
  };
  const row = (p: Pick & { kind: "face" | "edge" }, name: string) => (
    <button
      key={`${p.kind}${p.index}`}
      className={`tree__row tree__part ${picked(p) ? "is-selected" : ""}`}
      aria-pressed={picked(p)}
      onClick={(e) => handlePick(p, e.shiftKey || e.ctrlKey || e.metaKey)}
      onFocus={() => useApp.setState({ hover: p })}
      onBlur={() => useApp.setState({ hover: null })}
      onPointerEnter={() => useApp.setState({ hover: p })}
      onPointerLeave={() => useApp.setState({ hover: null })}
    >
      <span className="tree__name">{name}</span>
    </button>
  );
  const rows = [
    ...b.faces.map((f, index) => row({ kind: "face", bodyId: b.id, index, at: f.center }, faceName(f, unit))),
    ...b.edges.map((e, index) => row({ kind: "edge", bodyId: b.id, index, at: e.mid }, edgeName(e, unit))),
  ];
  return (
    <div role="group" aria-label="Faces and edges. Hold Shift to choose several.">
      {rows.slice(0, MAX_ROWS)}
      {rows.length > MAX_ROWS && <p className="tree__empty">{rows.length - MAX_ROWS} more: pick those in the 3D view</p>}
    </div>
  );
}
