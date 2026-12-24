/** Saves that overlap opening another design, signing out, undo back to the saved state (December 2026 audit). */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makePrimitive, newDocument, serializeDocument } from "@whittle/core";
import { askAssistant, saveAiSettings, useAi } from "../src/state/ai";
import { closeDesign, currentLocation, draftProblem, failedSteps, loadDocument, openServerDesign, saveDesign } from "../src/state/files";
import { ApiError } from "../src/state/platform";
import { history, markSaved, mutate, redo, undo, useApp } from "../src/state/store";
import { forgetUserSettings } from "../src/state/userSettings";
import { setStorageMode } from "../src/state/stored";

const design = (name: string) => {
  const d = newDocument(name);
  d.features.push(makePrimitive(d, "box"));
  return d;
};
const s = () => useApp.getState();

interface Call {
  method: string;
  url: string;
  match: string | null;
}
let calls: Call[];
/** Saves wait here until released, like a slow connection. */
let gate: Promise<void>;
let release: () => void;

beforeEach(() => {
  calls = [];
  gate = new Promise((r) => (release = r));
  setStorageMode("pending");
  useApp.setState({ platform: { kind: "server", config: { auth: "required" }, user: { id: "alice" } } as never, toasts: [] });
  let made = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ method, url, match: new Headers(init.headers).get("If-Match") });
    if (method === "GET") return new Response(serializeDocument(design("B")) as BodyInit, { status: 200, headers: { "x-whittle-version": "7" } });
    await gate;
    const id = method === "POST" ? `NEW${++made}` : url.split("/").pop()!;
    return new Response(JSON.stringify({ id, version: method === "POST" ? 1 : 9, name: "saved" }), { status: 200 });
  });
});

describe("a save that ends after another design was opened", () => {
  it("doesn't give the new design the old one's place on the server", async () => {
    loadDocument(design("A"), null);
    const first = saveDesign();
    loadDocument(design("Other"), null);
    release();
    expect(await first).toBe(true);
    expect(currentLocation()).toEqual({ kind: "none" });
    expect(s().fileName).toBeNull();
    await saveDesign();
    expect(calls.map((c) => c.method)).toEqual(["POST", "POST"]); // two designs, nothing overwritten
    expect(currentLocation()).toMatchObject({ kind: "server", id: "NEW2" });
  });

  it("nor an existing design the old one's version number", async () => {
    await openServerDesign("A");
    const first = saveDesign();
    await openServerDesign("B");
    expect(await saveDesign()).toBe(false); // and says so
    expect(s().toasts.at(-1)?.text).toMatch(/still being saved/);
    release();
    await first;
    expect(currentLocation()).toEqual({ kind: "server", id: "B", version: 7 });
    await saveDesign();
    expect(calls.at(-1)).toMatchObject({ method: "PUT", url: "./api/designs/B", match: "7" });
  });

  it("an ordinary save still marks the design as saved where it is", async () => {
    release();
    loadDocument(design("A"), null);
    mutate("Rename", (d) => void (d.name = "A2"));
    expect(s().dirty).toBe(true);
    await saveDesign();
    expect(s().dirty).toBe(false);
    expect(currentLocation()).toEqual({ kind: "server", id: "NEW1", version: 1 });
  });
});

describe("signing out", () => {
  it("closes the design, its undo history and where it was saved", async () => {
    await openServerDesign("B");
    mutate("Secret", (d) => void d.parameters.push({ id: "x", name: "secret", expr: "1", kind: "length" }));
    closeDesign();
    expect(s().doc.features).toHaveLength(0);
    expect(s().doc.parameters).toHaveLength(0);
    expect(s().dirty).toBe(false);
    expect(history.canUndo || history.canRedo).toBe(false);
    expect(currentLocation()).toEqual({ kind: "none" });
  });

  it("the next person's assistant isn't sent the last conversation", async () => {
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit = {}) => {
      sent.push(String(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const provider = { id: "p", label: "Test", kind: "openai", baseUrl: "http://ai.test/v1", model: "m", apiKey: "k" };
    const setup = () => saveAiSettings({ ...useAi.getState().settings, providers: [provider], active: "p" } as never);
    setup();
    await askAssistant("ALICE SECRET");
    expect(sent.join()).toContain("ALICE SECRET");
    forgetUserSettings();
    sent.length = 0;
    setup();
    await askAssistant("hello from bob");
    expect(sent.join()).toContain("hello from bob");
    expect(sent.join()).not.toContain("ALICE SECRET");
  });
});

describe("unsaved changes", () => {
  it("undoing back to the saved design clears the mark, and going past it sets it", () => {
    loadDocument(design("A"), "a.whittle");
    mutate("One", (d) => void (d.name = "1"));
    markSaved();
    mutate("Two", (d) => void (d.name = "2"));
    expect(s().dirty).toBe(true);
    undo();
    expect(s().dirty).toBe(false);
    undo();
    expect(s().dirty).toBe(true);
    redo();
    expect(s().dirty).toBe(false);
  });

  it("a change merged into the step that was saved still counts", () => {
    loadDocument(design("A"), "a.whittle");
    mutate("Drag", (d) => void (d.name = "1"), "drag");
    markSaved();
    mutate("Drag", (d) => void (d.name = "2"), "drag");
    mutate("Next", (d) => void (d.name = "3"));
    undo();
    expect(s().doc.name).toBe("2");
    expect(s().dirty).toBe(true);
  });
});

it("says why no recovery copy could be kept", () => {
  expect(draftProblem(new ApiError("", 0))).toMatch(/no connection/);
  expect(draftProblem(new ApiError("", 413))).toMatch(/too large/);
  expect(draftProblem(new ApiError("", 409))).toMatch(/no room/);
  expect(draftProblem(new ApiError("", 507))).toMatch(/no room/);
});

it("names the steps an export would be missing", () => {
  loadDocument(design("A"), null);
  const f = s().doc.features[0]!;
  expect(failedSteps()).toEqual([]);
  useApp.setState({ regen: { status: [{ id: f.id, state: "error", message: "no" }], bodies: [], sketches: [] } as never });
  expect(failedSteps()).toEqual([f.name]);
});
