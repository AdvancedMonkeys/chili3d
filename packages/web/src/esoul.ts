// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.
//
// The ExternalSoul runtime entry (AdvancedMonkeys fork): the full Chili3D UI (ribbon, viewport,
// property panel) plus a postMessage bridge, embedded by the ExternalSoul CAD app as an iframe.
// Two things flow over the bridge:
//   - the parent REPLAYS the model's intent (steps: chili's own `ParametricOp` programs, or a
//     person's earlier edit as a document snapshot) and asks the same AI tool handlers the in-app
//     assistant uses (run_program, capture_screenshot, document_variables, …);
//   - every transaction a person commits by hand in this UI is reported back as an EDIT (the
//     command's name + the serialized document), so the parent can record it on its timeline.
// Nothing here holds a credential; the parent is the only writer of record, and only the origin
// named in `?parent=` may talk to us.

import type { Tool, ToolResult } from "@chili3d/ai/src/llm/types";
import { buildTools } from "@chili3d/ai/src/tools";
import { AppBuilder } from "@chili3d/builder";
import {
    ArrayRecord,
    Config,
    History,
    I18n,
    type IApplication,
    type IDocument,
    type IEdge,
    type IFace,
    type IHistoryRecord,
    type INode,
    type INodeLinkedList,
    type IShape,
    type ISurface,
    type IWire,
    Logger,
    Material,
    Matrix4,
    NodeLinkedListHistoryRecord,
    PropertyHistoryRecord,
    PubSub,
    Serializer,
    ShapeTypes,
    Transaction,
    VisualConfig,
    VisualNode,
    type XYZ,
} from "@chili3d/core";
import { withShapeCache } from "@chili3d/parametric";
import {
    faceTransparentMaterial,
    highlightFaceMaterial,
    highlightVertexMaterial,
    hilightDashedEdgeMaterial,
    hilightEdgeMaterial,
    selectedEdgeMaterial,
    selectedFaceColoredMaterial,
    selectedVertexMaterial,
} from "@chili3d/three/src/materials";
import { Editor, MainWindow, RibbonUI } from "@chili3d/ui";
import { Loading } from "./loading";

const TAG = "esoulCad";
const VERSION = 1;
const RUNTIME_VERSION = "chili3d-0.7.1+esoul.45";
const EDIT_DEBOUNCE_MS = 1200;

const params = new URLSearchParams(window.location.search);
const parentOrigin = params.get("parent");

type ThemeMode = "light" | "dark" | "system";
function applyThemeMode(mode: unknown) {
    if (mode !== "light" && mode !== "dark" && mode !== "system") return;
    Config.instance.themeMode = mode as ThemeMode;
}

let app: IApplication | undefined;
let tools: Tool[] = [];
/** True while the bridge itself mutates the document (a replay, a tool call): those are not a person's edits. */
let driving = 0;
/** The parent said (`esoul.accept { delta:true }`) it takes a hand edit as a DELTA. Until it does, an edit leaves as
 *  the whole-document snapshot it always did — a tab holding an older app build across a runtime deploy keeps
 *  recording its edits instead of throwing on a shape it never asked for (lesson 2, learned twice). */
let parentAcceptsDelta = false;
/** The parent said (`esoul.accept { selection:true }`, runtime 40) it takes the person's selection of bodies as
 *  `{ type:"selection", nodes }` messages. Off until then: an older parent never meets a message it did not ask for. */
let parentAcceptsSelection = false;

function post(message: Record<string, unknown>) {
    if (!parentOrigin) return;
    window.parent.postMessage({ [TAG]: VERSION, ...message }, parentOrigin);
}

function activeDocument(): IDocument {
    const doc = app?.activeView?.document;
    if (!doc) throw new Error("no document is open");
    return doc;
}

function tool(name: string): Tool {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`unknown method "${name}"; known: ${tools.map((x) => x.name).join(", ")}`);
    return t;
}

async function callTool(name: string, args: Record<string, unknown>): Promise<string | ToolResult> {
    driving++;
    try {
        return await tool(name).handler(args);
    } finally {
        driving--;
    }
}

function dropDocument(prev: IDocument | undefined, keep: IDocument) {
    if (!app || !prev || prev === keep) return;
    // The UI reads `activeView.document` whenever the view list changes: point it at the kept
    // document FIRST, then remove the old views, then dispose.
    const keepView = app.views.filter((v) => v.document === keep)[0];
    if (keepView) app.activeView = keepView;
    const views = app.views.filter((x) => x.document === prev);
    app.views.remove(...views);
    app.documents.delete(prev);
    try {
        (prev as unknown as { dispose?: () => void }).dispose?.();
    } catch (err) {
        // chili's Node.disposeInternal reads `document.visual` after the document's own fields are
        // cleared (a FolderNode child trips it); the kept document is unaffected. Logged, not fatal.
        Logger.warn(`esoul: previous document not fully disposed: ${(err as Error).message}`);
    }
    if (keepView && app.activeView !== keepView) app.activeView = keepView;
}

/** A fresh document in the viewport. The previous one is dropped WITHOUT the save prompt `close()` shows. */
async function openFresh(): Promise<IDocument> {
    if (!app) throw new Error("not booted");
    driving++;
    try {
        const prev = app.activeView?.document;
        const doc = await app.newDocument(DOCUMENT_NAME);
        dropDocument(prev, doc);
        watchSelection(doc);
        return doc;
    } finally {
        driving--;
        forgetPendingEdit();
    }
}

/** Load a serialized document (a person's earlier edit) in place of the current one. */
async function openSnapshot(serialized: string): Promise<IDocument> {
    if (!app) throw new Error("not booted");
    const prev = app.activeView?.document;
    driving++;
    try {
        const data = JSON.parse(serialized);
        const doc = await app.loadDocument(data);
        if (!doc)
            throw new Error(
                "the snapshot could not be loaded (its document version does not match this runtime)",
            );
        dropDocument(prev, doc);
        watchSelection(doc);
        return doc;
    } finally {
        driving--;
        forgetPendingEdit();
    }
}

/** Creating ops mint deterministic node ids: `<stepId>:<opId>` — the same on every device, every replay. */
function withDeterministicIds(stepId: string, ops: unknown[]): unknown[] {
    return ops.flatMap((raw) => {
        const op = raw as {
            op?: string;
            id?: string;
            nodeId?: string;
            body?: string;
            color?: string;
            opacity?: number;
        };
        if (!op || typeof op !== "object" || !op.id) return [raw];
        const creates =
            op.op === "sketch" ||
            op.op === "revolve" ||
            op.op === "import" ||
            op.op === "loft" ||
            op.op === "copy" ||
            (op.op === "extrude" && !op.body);
        const makesFeature =
            op.op === "extrude" ||
            op.op === "revolve" ||
            op.op === "fillet" ||
            op.op === "chamfer" ||
            op.op === "boolean" ||
            op.op === "import" ||
            op.op === "loft" ||
            op.op === "copy";
        const withFeature =
            makesFeature && !(op as { featureId?: string }).featureId
                ? { featureId: `${stepId}:${op.id}` }
                : {};
        const withNode = creates && !op.nodeId ? { nodeId: `${stepId}:${op.id}` } : {};
        const out: unknown[] = [creates || makesFeature ? { ...op, ...withFeature, ...withNode } : raw];
        // `color` on a body-making op is sugar for a `style` op right after it (the body exists by then).
        if (creates && op.op !== "sketch" && typeof op.color === "string") {
            out.push({
                op: "style",
                id: `${op.id}__style`,
                node: op.id,
                color: op.color,
                ...(op.opacity !== undefined ? { opacity: op.opacity } : {}),
            });
        }
        return out;
    });
}

type ReplayStep =
    | { id: string; kind: "program"; ops: unknown[] }
    | { id: string; kind: "edit"; serialized?: string; url?: string; delta?: EditDelta };

// ------------------------------------------------------------- a hand edit as a DELTA (runtime 36)
//
// A gesture in the UI used to leave as the whole document (2.9 MB for a 31-step assembly): too big for the
// parent's event log, so it had to be uploaded as a file — and a tab with no network lost the edit. chili's own
// history says exactly what a gesture changed: property records (object, property, old, new) and node records
// (add / remove / move). Those become a delta of a few KB that rides inside the event, replays onto any build,
// and merges: two devices that touch different nodes never clash, and a clash on one property is a fact the
// parent can show. The old whole-document snapshot stays as the fallback for a gesture the records cannot name.

type DeltaTarget = { nodeId: string } | { materialId: string };
type DeltaOp =
    | { op: "set"; target: DeltaTarget; property: string; value: unknown }
    | { op: "add"; node: Record<string, unknown>; parentId: string | null; previousId: string | null }
    | { op: "remove"; nodeId: string }
    | { op: "move"; nodeId: string; parentId: string | null; previousId: string | null }
    | {
          op: "features";
          target: { nodeId: string };
          add: { after: string | null; feature: Feature }[];
          remove: string[];
          change: { id: string; feature: Feature }[];
      };
/** One entry of a parametric body's `featuresJson` (the kernel's own shape; only `id` is read here). */
type Feature = Record<string, unknown> & { id: string };
interface EditDelta {
    v: 1;
    ops: DeltaOp[];
}
/** Per target key ("node:<id>" / "material:<id>"), per property: the serialised value BEFORE the gesture. */
type EditBase = Record<string, Record<string, unknown>>;
/** The most a delta may weigh before the gesture falls back to a snapshot (the parent's log entries stay small). */
const DELTA_MAX_CHARS = 200_000;

const targetKey = (t: DeltaTarget) => ("nodeId" in t ? `node:${t.nodeId}` : `material:${t.materialId}`);

/** A value as the parent can carry it: chili's registered classes through the Serializer, plain records as
 *  JSON, primitives as they are. Throws for anything else — the caller falls back to a snapshot. */
function serializeValue(value: unknown): unknown {
    if (value === null || value === undefined) return null;
    if (Array.isArray(value)) return value.map(serializeValue);
    const t = typeof value;
    if (t === "object") {
        if ((value as object).constructor === Object) return JSON.parse(JSON.stringify(value));
        return Serializer.serializeObject(value as object);
    }
    if (t === "function" || t === "symbol") throw new Error(`unserializable ${t}`);
    return value;
}

/** A body's `featuresJson` as a list, or null when it is not one list of uniquely identified features. */
function parseFeatures(s: unknown): Feature[] | null {
    if (typeof s !== "string") return null;
    try {
        const v = JSON.parse(s) as unknown;
        if (!Array.isArray(v)) return null;
        const ids = new Set<string>();
        for (const f of v) {
            if (!f || typeof f !== "object" || typeof (f as Feature).id !== "string") return null;
            if (ids.has((f as Feature).id)) return null;
            ids.add((f as Feature).id);
        }
        return v as Feature[];
    } catch {
        return null;
    }
}

/**
 * A change of a body's feature list as OPERATIONS on features by id — what was added (after which feature), removed
 * and changed — so it lands on the list as it IS when applied, not on the list the device saw: a cut an agent put on
 * the body meanwhile stays. Null when the lists cannot be read that way or the kept features were reordered (then
 * the whole value is set, as before).
 */
function featuresOp(nodeId: string, before: unknown, after: unknown): DeltaOp | null {
    const b = parseFeatures(before);
    const a = parseFeatures(after);
    if (!b || !a) return null;
    const bById = new Map(b.map((f) => [f.id, f]));
    const aIds = new Set(a.map((f) => f.id));
    const keptBefore = b.filter((f) => aIds.has(f.id)).map((f) => f.id);
    const keptAfter = a.filter((f) => bById.has(f.id)).map((f) => f.id);
    if (JSON.stringify(keptBefore) !== JSON.stringify(keptAfter)) return null;
    const add: { after: string | null; feature: Feature }[] = [];
    const change: { id: string; feature: Feature }[] = [];
    a.forEach((f, i) => {
        const old = bById.get(f.id);
        if (!old) add.push({ after: i > 0 ? a[i - 1].id : null, feature: f });
        else if (JSON.stringify(old) !== JSON.stringify(f)) change.push({ id: f.id, feature: f });
    });
    const remove = b.filter((f) => !aIds.has(f.id)).map((f) => f.id);
    return { op: "features", target: { nodeId }, add, remove, change };
}

/** The feature list after a `features` op: removals, then changes (a feature that is gone throws — the step fails
 *  visibly, never silently), then adds after their anchor (an anchor that is gone puts the feature at the end). */
function applyFeaturesOp(list: Feature[], op: Extract<DeltaOp, { op: "features" }>): Feature[] {
    const out = list.filter((f) => !op.remove.includes(f.id));
    for (const c of op.change) {
        const i = out.findIndex((f) => f.id === c.id);
        if (i < 0) throw new Error(`delta: feature ${c.id} is not on the body any more`);
        out[i] = c.feature;
    }
    for (const a of op.add) {
        if (out.some((f) => f.id === a.feature.id)) continue; // already there (the same op applied twice)
        if (a.after === null) {
            out.unshift(a.feature);
            continue;
        }
        const i = out.findIndex((f) => f.id === a.after);
        if (i < 0) out.push(a.feature);
        else out.splice(i + 1, 0, a.feature);
    }
    return out;
}

function flattenRecords(record: IHistoryRecord, out: IHistoryRecord[]) {
    if (record instanceof ArrayRecord) {
        for (const r of record.records) flattenRecords(r, out);
    } else out.push(record);
}

function findNode(doc: IDocument, id: string): INode | undefined {
    return doc.modelManager.findNodes((n) => n.id === id)[0];
}

function serializeNode(node: INode): Record<string, unknown> {
    return Serializer.serializeObject(node) as Record<string, unknown>;
}

/**
 * The delta of one gesture, from the history records it committed, as the document stands when the gesture is
 * flushed — or null when a record names something the delta cannot address (then the whole document goes, as
 * before). Node adds carry the node's final state, so sets on a node added in the same gesture are dropped; a
 * node added and removed in one gesture is judged by whether it is in the document now.
 */
function deltaFromRecords(
    doc: IDocument,
    records: IHistoryRecord[],
): { delta: EditDelta; base: EditBase } | null {
    const flat: IHistoryRecord[] = [];
    for (const r of records) flattenRecords(r, flat);
    const added = new Map<string, INode>();
    const removed = new Map<string, INode>();
    const moved = new Map<string, INode>();
    const sets = new Map<string, { target: DeltaTarget; property: string; first: unknown; last: unknown }>();
    const order: string[] = [];
    for (const r of flat) {
        if (r instanceof NodeLinkedListHistoryRecord) {
            for (const nr of r.records) {
                const node = nr.node;
                if (nr.action === "add") added.set(node.id, node);
                else if (nr.action === "remove") removed.set(node.id, node);
                else moved.set(node.id, node);
            }
            continue;
        }
        if (r instanceof PropertyHistoryRecord) {
            if (typeof r.property !== "string") return null;
            const object = r.object as unknown;
            let target: DeltaTarget | null = null;
            if (object instanceof Material) target = { materialId: object.id };
            else if (object && typeof object === "object" && typeof (object as INode).id === "string")
                target = { nodeId: (object as INode).id };
            if (!target) return null;
            const key = `${targetKey(target)}\u0000${r.property}`;
            const cur = sets.get(key);
            if (cur) cur.last = r.newValue;
            else {
                sets.set(key, { target, property: r.property, first: r.oldValue, last: r.newValue });
                order.push(key);
            }
            continue;
        }
        return null; // a record kind the delta cannot express
    }
    const present = (id: string) => findNode(doc, id) !== undefined;
    const ops: DeltaOp[] = [];
    const base: EditBase = {};
    for (const [id, node] of added) {
        if (!present(id)) continue; // added and removed again
        ops.push({
            op: "add",
            node: serializeNode(node),
            parentId: node.parent?.id ?? null,
            previousId: node.previousSibling?.id ?? null,
        });
    }
    for (const [id, node] of moved) {
        if (added.has(id) || !present(id)) continue;
        ops.push({
            op: "move",
            nodeId: id,
            parentId: node.parent?.id ?? null,
            previousId: node.previousSibling?.id ?? null,
        });
    }
    for (const key of order) {
        const s = sets.get(key);
        if (!s) continue;
        if ("nodeId" in s.target) {
            if (added.has(s.target.nodeId) || removed.has(s.target.nodeId)) continue;
            if (!present(s.target.nodeId)) return null;
        } else if (
            !doc.modelManager.materials.find((m) => m.id === (s.target as { materialId: string }).materialId)
        )
            return null;
        const first = serializeValue(s.first);
        const last = serializeValue(s.last);
        if (JSON.stringify(first) === JSON.stringify(last)) continue; // the gesture put it back
        const asFeatures =
            s.property === "featuresJson" && "nodeId" in s.target
                ? featuresOp(s.target.nodeId, first, last)
                : null;
        ops.push(asFeatures ?? { op: "set", target: s.target, property: s.property, value: last });
        const tk = targetKey(s.target);
        const forTarget = base[tk] ?? {};
        forTarget[s.property] = first;
        base[tk] = forTarget;
    }
    for (const id of removed.keys()) {
        if (present(id)) continue; // removed and added back
        ops.push({ op: "remove", nodeId: id });
    }
    const delta: EditDelta = { v: 1, ops };
    if (ops.length === 0 || JSON.stringify(delta).length + JSON.stringify(base).length > DELTA_MAX_CHARS)
        return null;
    return { delta, base };
}

/** The nodes a delta touches (adds, moves, sets, removes), for the replay's report. */
function deltaNodeIds(delta: EditDelta): string[] {
    const ids = new Set<string>();
    for (const op of delta.ops) {
        if (op.op === "add") ids.add(String(op.node["id"] ?? ""));
        else if (op.op === "set") {
            if ("nodeId" in op.target) ids.add(op.target.nodeId);
        } else if (op.op === "features") ids.add(op.target.nodeId);
        else ids.add(op.nodeId);
    }
    ids.delete("");
    return [...ids];
}

/**
 * Apply a delta to the live document — in a replay and in a mounted viewer taking another device's edit. History
 * is off while it runs (a remote edit is not on this person's undo stack) and the bridge is driving (nothing
 * here is reported back as a new edit). Every op either lands or throws with the thing it could not find.
 */
function applyDelta(doc: IDocument, delta: EditDelta): void {
    const history = doc.history as History;
    const wasDisabled = history.disabled;
    history.disabled = true;
    driving++;
    try {
        for (const op of delta.ops) {
            if (op.op === "add") {
                const node = Serializer.deserializeObject(doc, op.node as never) as INode;
                const parent = (op.parentId ? findNode(doc, op.parentId) : undefined) as
                    | INodeLinkedList
                    | undefined;
                const list = parent ?? doc.modelManager.rootNode;
                const previous = op.previousId ? findNode(doc, op.previousId) : undefined;
                if (previous) list.insertAfter(previous, node);
                else list.add(node);
            } else if (op.op === "remove") {
                const node = findNode(doc, op.nodeId);
                if (!node) throw new Error(`delta: no node ${op.nodeId} to remove`);
                node.parent?.remove(node);
            } else if (op.op === "move") {
                const node = findNode(doc, op.nodeId);
                if (!node) throw new Error(`delta: no node ${op.nodeId} to move`);
                const parent = (op.parentId ? findNode(doc, op.parentId) : undefined) as
                    | INodeLinkedList
                    | undefined;
                const list = parent ?? doc.modelManager.rootNode;
                const previous = op.previousId ? findNode(doc, op.previousId) : undefined;
                if (node.parent) node.parent.move(node, list as never, previous);
                else if (previous) list.insertAfter(previous, node);
                else list.add(node);
            } else if (op.op === "features") {
                const node = findNode(doc, op.target.nodeId) as
                    | (INode & { featuresJson?: unknown })
                    | undefined;
                if (!node) throw new Error(`delta: no node ${op.target.nodeId} to change features on`);
                const current = parseFeatures(node.featuresJson);
                if (!current) throw new Error(`delta: node ${op.target.nodeId} has no feature list`);
                node.featuresJson = JSON.stringify(applyFeaturesOp(current, op));
            } else {
                const target: unknown =
                    "nodeId" in op.target
                        ? findNode(doc, op.target.nodeId)
                        : doc.modelManager.materials.find(
                              (m) => m.id === (op.target as { materialId: string }).materialId,
                          );
                if (!target) throw new Error(`delta: no ${targetKey(op.target)} to set ${op.property} on`);
                const value = Serializer.deserialValue(doc, op.value);
                if (Serializer.isWritable(target, op.property))
                    (target as Record<string, unknown>)[op.property] = value;
                else if (typeof (target as { setPrivateValue?: unknown }).setPrivateValue === "function")
                    (target as { setPrivateValue: (k: string, v: unknown) => void }).setPrivateValue(
                        op.property,
                        value,
                    );
                else throw new Error(`delta: ${targetKey(op.target)}.${op.property} is not writable`);
            }
        }
    } finally {
        driving--;
        history.disabled = wasDisabled;
    }
}
interface ReplayArgs {
    variables?: { name: string; type: string; expression: string }[];
    steps?: ReplayStep[];
}
interface Applied {
    stepId: string;
    ok: boolean;
    error?: string;
    created: unknown[];
    bodies: unknown[];
}

/** A consumed boolean tool sits under its body (runtime 30) and is not a body of the model. */
function isConsumedTool(n: INode): boolean {
    return n.parent !== undefined && "featuresJson" in (n.parent as object);
}
function isParametricBody(n: INode): boolean {
    return "featuresJson" in (n as object) && !isConsumedTool(n);
}

/**
 * A solid made outside the parametric program: a box, sphere or prism drawn in chili's editor, an imported part, a
 * node a snapshot brought back as a finished shape. It has no feature list, but it is a part of the model all the
 * same (runtime 40: esoul.bodies listed parametric bodies only, so a hand-drawn model read as one part or none).
 * A sketch (a face or wire, no volume), a folder (no shape) and a consumed boolean tool are not parts.
 */
function isPlainSolid(n: INode): boolean {
    if ("featuresJson" in (n as object) || isConsumedTool(n)) return false;
    const sn = n as { shape?: { isOk: boolean; value: IShape } };
    if (!sn.shape?.isOk) return false;
    try {
        return sn.shape.value.volume() > 1e-9;
    } catch {
        return false;
    }
}
/** A part of the model: a parametric body or a plain solid. */
const isPart = (n: INode) => isParametricBody(n) || isPlainSolid(n);

/** These parts as a replay reports them: a parametric body with the feature list `run_parametric`'s `features` op
 *  reads, a plain solid with none; each with where it is and how big (world space). */
async function describeParts(doc: IDocument, parts: INode[]): Promise<unknown[]> {
    if (parts.length === 0) return [];
    const parametric = parts.filter(isParametricBody);
    let results: Record<string, unknown> = {};
    if (parametric.length > 0) {
        const r = await callTool("run_parametric", {
            ops: parametric.map((b, i) => ({ op: "features", id: `f${i}`, body: b.id })),
        });
        const parsed = JSON.parse(typeof r === "string" ? r : r.content) as {
            results?: Record<string, unknown>;
            error?: string;
        };
        if (parsed.error) throw new Error(parsed.error);
        // A `features` op READS a body and so never lists it among the bodies the program touched: the list is built
        // from the per-body results (esoul.bodies used to answer [] for every document).
        results = parsed.results ?? {};
    }
    return withExtents(
        doc,
        parts.map((b) => {
            const i = parametric.indexOf(b);
            return {
                nodeId: b.id,
                name: b.name,
                features: i >= 0 ? ((results[`f${i}`] as unknown[] | undefined) ?? []) : [],
            };
        }),
    );
}

/** Every part of the document, in its tree order. */
async function describeBodies(doc: IDocument): Promise<unknown[]> {
    return describeParts(doc, doc.modelManager.findNodes(isPart));
}

/** The parts among these node ids, described as a replay reports them. */
async function describeNodes(doc: IDocument, ids: string[]): Promise<unknown[]> {
    return describeParts(
        doc,
        ids.map((id) => findNode(doc, id)).filter((n): n is INode => !!n && isPart(n)),
    );
}

function withExtents(doc: IDocument, reported: unknown[]): unknown[] {
    return reported.map((pb) => {
        const id = (pb as { nodeId?: string }).nodeId;
        const node = id ? doc.modelManager.findNodes((x) => x.id === id)[0] : undefined;
        const e = node ? worldExtents(node) : undefined;
        return e ? { ...(pb as object), ...e } : pb;
    });
}

/** A node's shape in world space (a copy when the node is transformed) — the caller disposes `owned`. */
/**
 * A node's world matrix from the MODEL's own transforms (its local one, then its parents'), never from the
 * drawn object: a view-only explode (esoul.explode) moves what is drawn, and measure, describe and the
 * extents in every report must keep answering the model as the fold made it.
 */
function nodeWorldTransform(node: INode): Matrix4 | undefined {
    if (!(node instanceof VisualNode)) return undefined;
    let m = node.transform;
    for (let p = node.parent; p !== undefined; p = p.parent)
        if (p instanceof VisualNode) m = m.multiply(p.transform);
    return m;
}
function worldShape(node: INode): { shape: IShape; owned: boolean } | undefined {
    const sn = node as { shape?: { isOk: boolean; value: IShape } };
    const m = nodeWorldTransform(node);
    if (!sn.shape?.isOk || !m) return undefined;
    if (m.equals(Matrix4.identity())) return { shape: sn.shape.value, owned: false };
    return { shape: sn.shape.value.transformedMul(m), owned: true };
}
const disposeOwned = (w: { shape: IShape; owned: boolean } | undefined) => {
    if (w?.owned) (w.shape as { dispose?: () => void }).dispose?.();
};
const r3 = (n: number) => Math.round(n * 1000) / 1000;
function worldExtents(node: INode): { bbox: unknown; volume: number } | undefined {
    const w = worldShape(node);
    if (!w) return undefined;
    try {
        const bb = w.shape.boundingBox();
        return {
            bbox: {
                min: { x: r3(bb.min.x), y: r3(bb.min.y), z: r3(bb.min.z) },
                max: { x: r3(bb.max.x), y: r3(bb.max.y), z: r3(bb.max.z) },
            },
            volume: r3(w.shape.volume()),
        };
    } finally {
        disposeOwned(w);
    }
}

/**
 * The camera, driven from outside (runtime 31): `rotate` orbits by a mouse-like (dx, dy) in pixels — one render per
 * call, so a film orbits smoothly with a few dozen calls where a drag would send hundreds of pointer events, each
 * a render; `lookAt` sets eye/target/up outright. Answers where the camera is now.
 */
function camera(args: {
    rotate?: { dx: number; dy: number };
    lookAt?: { eye: XYZ; target: XYZ; up?: XYZ };
}): string {
    const view = app?.activeView;
    if (!view) throw new Error("no active view");
    const cc = view.cameraController;
    if (args.rotate) cc.rotate(Number(args.rotate.dx ?? 0), Number(args.rotate.dy ?? 0));
    if (args.lookAt) cc.lookAt(args.lookAt.eye, args.lookAt.target, args.lookAt.up ?? { x: 0, y: 0, z: 1 });
    view.update();
    const p = cc.cameraPosition;
    const t = cc.cameraTarget;
    return JSON.stringify({
        position: { x: r3(p.x), y: r3(p.y), z: r3(p.z) },
        target: { x: r3(t.x), y: r3(t.y), z: r3(t.z) },
    });
}

/**
 * A VIEW-ONLY explode (runtime 30): each part's DRAWN body moves along world z by factor × k while the
 * model itself stays where the fold put it — measure, describe and export keep answering the real
 * geometry. A film slides the parts apart smoothly by calling this per frame; a replay per factor would
 * rebuild everything (a document-variable change does not re-drive a transform op, which is evaluated once).
 */
function explodeView(args: { factor?: number; parts?: { node: string; k?: number }[] }): string {
    const doc = activeDocument();
    const factor = Number(args.factor ?? 0);
    if (!Number.isFinite(factor)) throw new Error("factor must be a number");
    const moved: { node: string; dz: number }[] = [];
    for (const p of args.parts ?? []) {
        const n = doc.modelManager.findNodes((x) => x.id === p.node)[0];
        if (!n) throw new Error(`no node "${p.node}" in the document`);
        if (!(n instanceof VisualNode)) throw new Error(`"${p.node}" is not a drawn body`);
        const visual = doc.visual.context.getVisual(n);
        if (!visual) continue;
        const dz = r3(factor * Number(p.k ?? 1));
        visual.transform = n.transform.multiply(Matrix4.fromTranslation(0, 0, dz));
        moved.push({ node: p.node, dz });
    }
    app?.activeView?.update();
    return JSON.stringify({ factor, moved });
}

/** A body with no volume of its own: a face or a shell (an imported reference surface), never a solid. */
function isSurfaceOnly(shape: IShape): boolean {
    if (shape.shapeType === ShapeTypes.solid || shape.shapeType === ShapeTypes.compoundSolid) return false;
    const solids = shape.findSubShapes(ShapeTypes.solid);
    for (const s of solids) (s as { dispose?: () => void }).dispose?.();
    return solids.length === 0;
}

/** Read-only measurement: never creates, consumes or moves a node (run_program's boolean methods do all three). */
function measure(args: { nodes?: string[]; pairs?: [string, string][] }): string {
    const doc = activeDocument();
    const byId = (id: string): INode => {
        const n = doc.modelManager.findNodes((x) => x.id === id)[0];
        if (!n) throw new Error(`no node "${id}" in the document`);
        return n;
    };
    const nodes = (args.nodes ?? []).map((id) => {
        const n = byId(id);
        return { id, name: n.name, ...(worldExtents(n) ?? { bbox: null, volume: null }) };
    });
    const pairs = (args.pairs ?? []).map(([aId, bId]) => {
        const a = worldShape(byId(aId));
        const b = worldShape(byId(bId));
        if (!a || !b) return { a: aId, b: bId, error: "a node without a shape" };
        try {
            const distance = a.shape.extremaDistance(b.shape);
            // Interference is a shared VOLUME, so it exists only between two solids. Against a surface (an imported
            // reference: a scanned face, a datum sheet) the boolean answers a number that means nothing (a negative
            // "volume") and is most of the time: 69 s for a spectacle front against a 67 x 77 spline face
            // (2026-12-25), past the 60 s a server build waits for one answer. A surface pair answers the distance
            // alone, and says so: 0 there means the body touches or crosses the surface.
            if (isSurfaceOnly(a.shape) || isSurfaceOnly(b.shape))
                return { a: aId, b: bId, distance: r3(distance), interference: null, surface: true };
            const common = shapeFactory.booleanCommon([a.shape.clone()], [b.shape.clone()]);
            let interference: number | null = null;
            if (common.isOk) {
                interference = r3(common.value.volume());
                (common.value as { dispose?: () => void }).dispose?.();
            }
            return { a: aId, b: bId, distance: r3(distance), interference };
        } finally {
            disposeOwned(a);
            disposeOwned(b);
        }
    });
    return JSON.stringify({ nodes, pairs });
}

// ── esoul.describe: what a body IS, read from the kernel ───────────────────────────────────────────────────────
// Building the teddy's switch mount (2026-10-04) meant finding the lid's three screw holes with a 725-pin probe
// grid and a face-by-face bounding-box sweep over three bridge calls. This answers in one: every planar face with
// its normal and level, every cylindrical face as a HOLE (concave — the body is outside the cylinder) or a BOSS
// (convex), with the axis, radius and extent, so an agent reads "Ø2.7 through-hole at (14, 19.22), z −14..2" and
// designs to it. World space, like esoul.measure.

type DescribedPlane = { kind: "plane"; normal: XYZ; point: XYZ; area: number; bbox: { min: XYZ; max: XYZ } };
type DescribedCylinder = {
    kind: "hole" | "boss";
    radius: number;
    diameter: number;
    axis: XYZ;
    centre: XYZ;
    length: number;
    area: number;
    bbox: { min: XYZ; max: XYZ };
};
type DescribedOther = { kind: string; area: number; bbox: { min: XYZ; max: XYZ } };

const xyz = (p: XYZ): XYZ => ({ x: r3(p.x), y: r3(p.y), z: r3(p.z) }) as XYZ;
function bboxOf(shape: IShape): { min: XYZ; max: XYZ } {
    const bb = shape.boundingBox();
    return { min: xyz(bb.min as XYZ), max: xyz(bb.max as XYZ) };
}
/** The face's outward normal at one of its own points (BRepGProp_Face honours a reversed face). */
function faceNormalAt(face: IFace, surface: ISurface, p: XYZ): XYZ | undefined {
    const uv = surface.parameter(p, 0.5);
    if (!uv) return undefined;
    const [, n] = face.normal(uv.u, uv.v);
    return n;
}
function firstPointOf(face: IFace): XYZ | undefined {
    const wire = face.outerWire() as IWire | undefined;
    const edges = (wire?.edgeLoop() ?? []) as IEdge[];
    const e = edges[0];
    if (!e) return undefined;
    // the middle of the first edge: a point of the face that is not a corner (corners sit on two surfaces)
    const a = e.firstParameter();
    const b = e.lastParameter();
    return e.pointAt((a + b) / 2);
}
/** A STEP face usually sits on a TRIMMED surface (or an offset one): the geometry that says "cylinder" is the basis. */
function basisOf(s: ISurface): { basis: ISurface; owned: boolean } {
    const o = s as unknown as { basisSurface?: unknown };
    if (typeof o.basisSurface === "function") {
        const b = (o.basisSurface as () => ISurface)();
        const inner = basisOf(b);
        if (inner.basis !== b) (b as unknown as { dispose?: () => void }).dispose?.();
        return { basis: inner.basis, owned: true };
    }
    if (o.basisSurface && typeof o.basisSurface === "object")
        return { basis: o.basisSurface as ISurface, owned: false };
    return { basis: s, owned: false };
}
const surfaceKind = (s: ISurface): "plane" | "cylinder" | "cone" | "sphere" | "torus" | "other" => {
    if (s.isPlanar()) return "plane";
    const o = s as unknown as Record<string, unknown>;
    if ("semiAngle" in o) return "cone";
    if ("majorRadius" in o) return "torus";
    if (!("radius" in o) || !("axis" in o)) return "other";
    // a cylinder and a sphere both carry radius + axis: a cylinder runs forever along v, a sphere's v is ±π/2
    try {
        const b = s.bounds();
        return !Number.isFinite(b.v1) || Math.abs(b.v1) > 1e5 ? "cylinder" : "sphere";
    } catch {
        return "other";
    }
};

function describeOne(node: INode, maxFaces: number): Record<string, unknown> {
    const w = worldShape(node);
    if (!w) return { id: node.id, name: node.name, error: "a node without a shape" };
    try {
        const faces = w.shape.findSubShapes(ShapeTypes.face) as IFace[];
        const planes: DescribedPlane[] = [];
        const cylinders: DescribedCylinder[] = [];
        const other: DescribedOther[] = [];
        for (const face of faces) {
            let surface: ISurface | undefined;
            let basis: { basis: ISurface; owned: boolean } | undefined;
            try {
                surface = face.surface();
                basis = basisOf(surface);
                const kind = surfaceKind(basis.basis);
                const area = r3(face.area());
                const bbox = bboxOf(face);
                if (kind === "plane") {
                    const p = firstPointOf(face);
                    const n = p ? faceNormalAt(face, surface, p) : undefined;
                    const c = {
                        x: (bbox.min.x + bbox.max.x) / 2,
                        y: (bbox.min.y + bbox.max.y) / 2,
                        z: (bbox.min.z + bbox.max.z) / 2,
                    } as XYZ;
                    planes.push({
                        kind: "plane",
                        normal: n ? xyz(n) : ({ x: 0, y: 0, z: 0 } as XYZ),
                        point: xyz(c),
                        area,
                        bbox,
                    });
                } else if (kind === "cylinder") {
                    const cyl = basis.basis as unknown as { radius: number; axis: XYZ; location: XYZ };
                    const p = firstPointOf(face);
                    const n = p ? faceNormalAt(face, surface, p) : undefined;
                    let concave = false;
                    if (p && n) {
                        // radial = the point's offset from the axis line; a hole's outward normal points INTO the axis
                        const d = {
                            x: p.x - cyl.location.x,
                            y: p.y - cyl.location.y,
                            z: p.z - cyl.location.z,
                        };
                        const t = d.x * cyl.axis.x + d.y * cyl.axis.y + d.z * cyl.axis.z;
                        const radial = {
                            x: d.x - t * cyl.axis.x,
                            y: d.y - t * cyl.axis.y,
                            z: d.z - t * cyl.axis.z,
                        };
                        concave = radial.x * n.x + radial.y * n.y + radial.z * n.z < 0;
                    }
                    const c = {
                        x: (bbox.min.x + bbox.max.x) / 2,
                        y: (bbox.min.y + bbox.max.y) / 2,
                        z: (bbox.min.z + bbox.max.z) / 2,
                    };
                    // the centre of the face's extent, dropped onto the axis line
                    const dc = { x: c.x - cyl.location.x, y: c.y - cyl.location.y, z: c.z - cyl.location.z };
                    const tc = dc.x * cyl.axis.x + dc.y * cyl.axis.y + dc.z * cyl.axis.z;
                    const centre = {
                        x: cyl.location.x + tc * cyl.axis.x,
                        y: cyl.location.y + tc * cyl.axis.y,
                        z: cyl.location.z + tc * cyl.axis.z,
                    } as XYZ;
                    const ext = [bbox.max.x - bbox.min.x, bbox.max.y - bbox.min.y, bbox.max.z - bbox.min.z];
                    const ax = [Math.abs(cyl.axis.x), Math.abs(cyl.axis.y), Math.abs(cyl.axis.z)];
                    const length = r3(ext[0] * ax[0] + ext[1] * ax[1] + ext[2] * ax[2]);
                    cylinders.push({
                        kind: concave ? "hole" : "boss",
                        radius: r3(cyl.radius),
                        diameter: r3(cyl.radius * 2),
                        axis: xyz(cyl.axis),
                        centre: xyz(centre),
                        length,
                        area,
                        bbox,
                    });
                } else {
                    other.push({ kind, area, bbox });
                }
            } catch (err) {
                other.push({
                    kind: `unreadable (${(err as Error).message.slice(0, 60)})`,
                    area: 0,
                    bbox: bboxOf(face),
                });
            } finally {
                if (basis?.owned) (basis.basis as unknown as { dispose?: () => void }).dispose?.();
                (surface as unknown as { dispose?: () => void } | undefined)?.dispose?.();
            }
        }
        // Holes first (what an agent attaches to), biggest planes first; the same hole's two half-faces merge.
        const merged: DescribedCylinder[] = [];
        for (const c of cylinders.sort((a, b) =>
            a.kind === b.kind ? b.area - a.area : a.kind === "hole" ? -1 : 1,
        )) {
            const same = merged.find(
                (m) =>
                    m.kind === c.kind &&
                    Math.abs(m.radius - c.radius) < 0.005 &&
                    Math.abs(m.centre.x - c.centre.x) +
                        Math.abs(m.centre.y - c.centre.y) +
                        Math.abs(m.centre.z - c.centre.z) <
                        0.05,
            );
            if (same) {
                same.area = r3(same.area + c.area);
                same.bbox = {
                    min: {
                        x: Math.min(same.bbox.min.x, c.bbox.min.x),
                        y: Math.min(same.bbox.min.y, c.bbox.min.y),
                        z: Math.min(same.bbox.min.z, c.bbox.min.z),
                    } as XYZ,
                    max: {
                        x: Math.max(same.bbox.max.x, c.bbox.max.x),
                        y: Math.max(same.bbox.max.y, c.bbox.max.y),
                        z: Math.max(same.bbox.max.z, c.bbox.max.z),
                    } as XYZ,
                };
            } else merged.push({ ...c });
        }
        planes.sort((a, b) => b.area - a.area);
        other.sort((a, b) => b.area - a.area);
        const extents = worldExtents(node);
        return {
            id: node.id,
            name: node.name,
            ...(extents ?? {}),
            faces: faces.length,
            holes: merged.filter((c) => c.kind === "hole").slice(0, maxFaces),
            bosses: merged.filter((c) => c.kind === "boss").slice(0, maxFaces),
            planes: planes.slice(0, maxFaces),
            other: other.slice(0, Math.min(12, maxFaces)),
            truncated: merged.length > maxFaces || planes.length > maxFaces || other.length > 12,
        };
    } finally {
        disposeOwned(w);
    }
}

/** esoul.describe {nodes, maxFaces?}: a read-only account of each body's faces — holes, bosses, planes — in world space. */
function describe(args: { nodes?: string[]; maxFaces?: number }): string {
    const doc = activeDocument();
    const maxFaces = Math.max(1, Math.min(200, Math.floor(Number(args.maxFaces ?? 40))));
    const ids = args.nodes ?? [];
    if (ids.length === 0) throw new Error("esoul.describe needs nodes: [node ids]");
    const bodies = ids.map((id) => {
        const n = doc.modelManager.findNodes((x) => x.id === id)[0];
        if (!n) throw new Error(`no node "${id}" in the document`);
        return describeOne(n, maxFaces);
    });
    return JSON.stringify({ bodies });
}

/** Rebuild the model from intent, starting at the last snapshot (it contains everything before it). */
function bytesToBase64(bytes: Uint8Array): string {
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000)
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(bin);
}

const isGzip = (b: Uint8Array) => b.length > 2 && b[0] === 0x1f && b[1] === 0x8b;
async function gunzip(b: Uint8Array): Promise<Uint8Array> {
    const inflated = new Blob([b as unknown as BlobPart])
        .stream()
        .pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(inflated).arrayBuffer());
}

/** One range of a URL input (64 KB — the size the platform measured as safe). */
const RANGE_CHUNK = 65_536;
/** Ranges in flight at once. */
const RANGE_PARALLEL = 8;
/** A range that has not answered in this long is asked for again, up to RANGE_RETRIES times. */
const RANGE_TIMEOUT_MS = 20_000;
const RANGE_RETRIES = 3;

async function fetchWithTimeout(url: string, init: RequestInit, ms: number): Promise<Response> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    try {
        return await fetch(url, { ...init, signal: ctl.signal });
    } finally {
        clearTimeout(timer);
    }
}

/**
 * A URL input's bytes, read in RANGES. One unbounded GET of a big blob can stall at a few KB/s behind the CDN
 * while ranged reads of the same bytes finish in a second (the platform's own measurement, 2026-08-03, and the
 * geometry cache that answered its headers and then never its body inside a tab, 2026-10-05). Each range has its
 * own timeout and retries, so a stall costs seconds and a retry, never the whole load. A server that gives no
 * length, a small file, or a server that answers a range with the whole body (200) is read in one GET. A gzipped
 * file (the geometry cache: 22 MB of BRep text travels as 5) is inflated here, whatever the server called it —
 * the magic bytes decide, not the name or a header.
 */
async function fetchUrlBytes(url: string): Promise<Uint8Array> {
    const where = url.slice(0, 96);
    const inflate = (b: Uint8Array) => (isGzip(b) ? gunzip(b) : Promise.resolve(b));
    const head = await fetchWithTimeout(url, { method: "HEAD" }, RANGE_TIMEOUT_MS).catch(() => null);
    const total = Number(head?.headers.get("content-length") ?? 0);
    if (!head?.ok || !(total > RANGE_CHUNK)) {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`fetching ${where}: HTTP ${r.status}`);
        return inflate(new Uint8Array(await r.arrayBuffer()));
    }
    const n = Math.ceil(total / RANGE_CHUNK);
    const parts: Uint8Array[] = new Array(n);
    let next = 0;
    let whole: Uint8Array | null = null;
    const t0 = performance.now();
    const worker = async () => {
        while (next < n && !whole) {
            const k = next++;
            const start = k * RANGE_CHUNK;
            const end = Math.min(total, start + RANGE_CHUNK) - 1;
            let lastErr: unknown;
            for (let attempt = 0; attempt < RANGE_RETRIES && !whole; attempt++) {
                try {
                    const r = await fetchWithTimeout(
                        url,
                        { headers: { Range: `bytes=${start}-${end}` } },
                        RANGE_TIMEOUT_MS,
                    );
                    if (r.status === 200) {
                        // ranges ignored: the whole body came — take it
                        whole = new Uint8Array(await r.arrayBuffer());
                        return;
                    }
                    if (r.status !== 206)
                        throw new Error(`fetching ${where} (bytes ${start}-${end}): HTTP ${r.status}`);
                    parts[k] = new Uint8Array(await r.arrayBuffer());
                    lastErr = undefined;
                    break;
                } catch (err) {
                    lastErr = err;
                }
            }
            if (lastErr && !whole) throw lastErr;
        }
    };
    await Promise.all(Array.from({ length: Math.min(RANGE_PARALLEL, n) }, worker));
    if (whole) return inflate(whole);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
        out.set(p, off);
        off += p.length;
    }
    if (off !== total) throw new Error(`fetching ${where}: ${off} of ${total} bytes arrived`);
    console.info(`[esoul] fetched ${total} bytes in ${n} ranges, ${Math.round(performance.now() - t0)} ms`);
    return inflate(out);
}

/** Big inputs come by URL: the page fetches them itself, so no bridge message has to carry their bytes
 *  (an edit snapshot's `url` becomes its `serialized` text; an import op's `url` becomes its `base64`). */
async function resolveStepUrls(steps: ReplayStep[]): Promise<void> {
    const jobs: Promise<void>[] = [];
    const fetchBytes = fetchUrlBytes;
    for (const step of steps) {
        if (step.kind === "edit") {
            if (step.serialized === undefined && typeof step.url === "string") {
                const url = step.url;
                jobs.push(
                    fetchBytes(url).then((b) => {
                        step.serialized = new TextDecoder().decode(b);
                    }),
                );
            }
            continue;
        }
        for (const op of step.ops as unknown as {
            op?: string;
            base64?: string;
            brep?: string;
            url?: string;
        }[]) {
            if (
                op.op !== "import" ||
                op.base64 !== undefined ||
                op.brep !== undefined ||
                typeof op.url !== "string"
            )
                continue;
            const url = op.url;
            jobs.push(
                fetchBytes(url).then((b) => {
                    op.base64 = bytesToBase64(b);
                    delete op.url;
                }),
            );
        }
    }
    await Promise.all(jobs);
}

async function replay(args: ReplayArgs): Promise<ToolResult> {
    driving++;
    try {
        const steps = args.steps ?? [];
        const t0 = performance.now();
        const phase = (what: string) =>
            console.info(`[esoul] replay ${what} at ${Math.round(performance.now() - t0)} ms`);
        await resolveStepUrls(steps);
        phase(`inputs resolved (${steps.length} step(s))`);
        // Only a whole-document snapshot resets the document; a delta edit applies onto whatever stands.
        const lastEdit = steps.map((s) => s.kind === "edit" && !s.delta).lastIndexOf(true);
        const applied: Applied[] = [];
        if (lastEdit >= 0) {
            const edit = steps[lastEdit] as Extract<ReplayStep, { kind: "edit" }>;
            try {
                if (edit.serialized === undefined)
                    throw new Error("the edit step carries no snapshot (neither serialized nor url)");
                const doc = await openSnapshot(edit.serialized);
                phase(`snapshot "${edit.id}" opened (${edit.serialized.length} chars)`);
                applied.push({ stepId: edit.id, ok: true, created: [], bodies: await describeBodies(doc) });
                phase("bodies described");
            } catch (err) {
                const e = err as Error;
                applied.push({
                    stepId: edit.id,
                    ok: false,
                    error: `${e.message} | ${String(e.stack ?? "")
                        .split("\n")
                        .slice(1, 4)
                        .join(" | ")}`,
                    created: [],
                    bodies: [],
                });
                return finish(applied);
            }
        } else {
            await openFresh();
        }
        if (args.variables && args.variables.length > 0) {
            const r = await callTool("document_variables", { action: "set", variables: args.variables });
            const text = typeof r === "string" ? r : r.content;
            let parsed: { error?: string } = {};
            try {
                parsed = JSON.parse(text);
            } catch {
                /* a plain sentence */
            }
            if (parsed.error) throw new Error(`variables: ${parsed.error}`);
        }
        phase("variables set");
        for (const step of steps.slice(lastEdit + 1)) {
            if (step.kind === "edit") {
                if (!step.delta) continue;
                try {
                    applyDelta(activeDocument(), step.delta);
                    applied.push({
                        stepId: step.id,
                        ok: true,
                        created: [],
                        bodies: await describeNodes(activeDocument(), deltaNodeIds(step.delta)),
                    });
                } catch (err) {
                    applied.push({
                        stepId: step.id,
                        ok: false,
                        error: (err as Error).message,
                        created: [],
                        bodies: [],
                    });
                    break;
                }
                continue;
            }
            try {
                const r = await callTool("run_parametric", { ops: withDeterministicIds(step.id, step.ops) });
                const parsed = JSON.parse(typeof r === "string" ? r : r.content) as {
                    error?: string;
                    created?: unknown[];
                    bodies?: unknown[];
                };
                if (parsed.error) throw new Error(parsed.error);
                // The bodies a step touched, less the boolean tools it consumed (they sit under their body now).
                const doc = activeDocument();
                const bodies = (parsed.bodies ?? []).filter((b) => {
                    const id = (b as { nodeId?: string }).nodeId;
                    const n = id ? doc.modelManager.findNodes((x) => x.id === id)[0] : undefined;
                    return n === undefined || !isConsumedTool(n);
                });
                applied.push({
                    stepId: step.id,
                    ok: true,
                    created: parsed.created ?? [],
                    bodies: withExtents(doc, bodies),
                });
            } catch (err) {
                applied.push({
                    stepId: step.id,
                    ok: false,
                    error: (err as Error).message,
                    created: [],
                    bodies: [],
                });
                break;
            }
        }
        phase("steps applied; answering");
        return finish(applied);
    } finally {
        driving--;
    }
}

async function finish(applied: Applied[]): Promise<ToolResult> {
    if (app?.activeView?.document) {
        lastKnownNames = topNames(app.activeView.document);
        reapplyHidden(app.activeView.document);
    }
    settleView();
    try {
        await callTool("fit_content", {});
    } catch (err) {
        Logger.warn(`fit_content: ${(err as Error).message}`);
    }
    let images: ToolResult["images"];
    try {
        const shot = await callTool("capture_screenshot", {});
        images = typeof shot === "string" ? undefined : shot.images;
    } catch (err) {
        Logger.warn(`capture_screenshot: ${(err as Error).message}`);
    }
    return { content: JSON.stringify({ applied, runtimeVersion: RUNTIME_VERSION }), images };
}

/** A file name a workspace accepts: the caller's `name`, else the one exported body's own name, else "model". */
function exportFileName(name: unknown, nodes: VisualNode[], ext: string): string {
    const raw =
        typeof name === "string" && name.trim() ? name.trim() : nodes.length === 1 ? nodes[0].name : "model";
    const printable = Array.from(raw)
        .map((ch) => (ch.charCodeAt(0) < 32 ? " " : ch))
        .join("");
    const safe =
        printable
            .replace(/[\\/:*?"<>|]+/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 80) || "model";
    return safe.toLowerCase().endsWith(ext) ? safe : `${safe}${ext}`;
}

/** Exports too big for one bridge reply wait here under a handle and leave in chunks (esoul.exportChunk). */
const EXPORT_STASH = new Map<string, { bytes: Uint8Array; fileName: string; format: string }>();
let lastExportHandle: string | null = null;
const EXPORT_CHUNK = 2_000_000; // raw bytes per chunk: 2.67 MB as base64, well under the bridge's 4 MB reply cap

function exportChunk(args: { handle?: string; offset?: number; length?: number }): string {
    const handle = args.handle === "last" ? lastExportHandle : args.handle;
    const e = typeof handle === "string" ? EXPORT_STASH.get(handle) : undefined;
    if (!e)
        throw new Error(
            `unknown export handle ${String(args.handle)}: the runtime has restarted since that export; run it again`,
        );
    const offset = Math.max(0, Math.floor(Number(args.offset ?? 0)));
    const length = Math.max(1, Math.min(Math.floor(Number(args.length ?? EXPORT_CHUNK)), EXPORT_CHUNK));
    const slice = e.bytes.subarray(offset, Math.min(e.bytes.length, offset + length));
    return JSON.stringify({
        handle,
        offset,
        length: slice.length,
        total: e.bytes.length,
        done: offset + slice.length >= e.bytes.length,
        base64: bytesToBase64(slice),
    });
}

/**
 * The document as a snapshot an `esoul.replay` edit step loads back (runtime 32). With `shapes`, every built body
 * carries its finished shape, so the load is a BRep parse instead of a rebuild — the geometry cache behind "open
 * the model without rebuilding it". Big snapshots leave in chunks on request, through the export stash
 * (`esoul.exportChunk`), like an export.
 */
async function gzip(b: Uint8Array): Promise<Uint8Array> {
    const deflated = new Blob([b as unknown as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
    return new Uint8Array(await new Response(deflated).arrayBuffer());
}

/** The document as it stands: plain, or with every built shape (`shapes`), gzipped at the source (`gzip` — the app's
 *  geometry cache: 22 MB of BRep text leaves as 5, in a quarter of the chunks), inline or chunked through the stash. */
async function snapshot(args: {
    shapes?: boolean;
    gzip?: boolean;
    chunked?: boolean;
    chunkBytes?: number;
}): Promise<string> {
    const doc = activeDocument();
    const serialized = args.shapes
        ? withShapeCache(() => JSON.stringify(doc.serialize()))
        : JSON.stringify(doc.serialize());
    const text = new TextEncoder().encode(serialized);
    const bytes = args.gzip ? await gzip(text) : text;
    const chunk = Math.max(
        65_536,
        Math.min(EXPORT_CHUNK, Math.floor(Number(args.chunkBytes ?? EXPORT_CHUNK))),
    );
    const meta = { shapes: !!args.shapes, gzip: !!args.gzip, bytes: bytes.length };
    if (!args.chunked || bytes.length <= chunk) {
        return JSON.stringify(
            args.gzip ? { ...meta, base64: bytesToBase64(bytes) } : { ...meta, serialized },
        );
    }
    const handle = `snapshot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    EXPORT_STASH.set(handle, {
        bytes,
        fileName: args.gzip ? "snapshot.json.gz" : "snapshot.json",
        format: args.gzip ? ".gz" : ".json",
    });
    lastExportHandle = handle;
    while (EXPORT_STASH.size > 8) EXPORT_STASH.delete(EXPORT_STASH.keys().next().value as string);
    return JSON.stringify({ ...meta, chunked: true, handle, chunkBytes: chunk });
}

async function exportModel(args: {
    format?: string;
    ids?: string[];
    name?: string;
    chunked?: boolean;
}): Promise<ToolResult> {
    if (!app) throw new Error("not booted");
    const doc = activeDocument();
    const format = String(args.format ?? "");
    const formats = app.dataExchange.exportFormats();
    if (!formats.includes(format))
        throw new Error(`unknown format "${format}", expected one of ${formats.join(", ")}`);
    let nodes: VisualNode[];
    if (Array.isArray(args.ids) && args.ids.length > 0) {
        const wanted = new Set(args.ids.map(String));
        nodes = doc.modelManager
            .findNodes((n) => wanted.has(n.id))
            .filter((n): n is VisualNode => n instanceof VisualNode);
        if (nodes.length !== wanted.size)
            throw new Error(`some ids are not visual nodes: ${args.ids.join(", ")}`);
    } else {
        nodes = doc.modelManager
            .findNodes((n) => n.parent === doc.modelManager.rootNode && n.visible !== false)
            .filter((n): n is VisualNode => n instanceof VisualNode);
    }
    if (nodes.length === 0) throw new Error("nothing to export");
    const parts = await app.dataExchange.export(format, nodes);
    if (!parts) throw new Error("the exporter produced nothing");
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
    const ext = format.replace(" binary", "");
    const fileName = exportFileName(args.name, nodes, ext);
    // Chunks only when asked: a tab takes any size in one reply (postMessage has no cap); the server bridge asks.
    if (args.chunked === true) {
        const handle = `x${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        EXPORT_STASH.set(handle, { bytes, fileName, format });
        lastExportHandle = handle;
        while (EXPORT_STASH.size > 8) EXPORT_STASH.delete(EXPORT_STASH.keys().next().value as string);
        return {
            content: JSON.stringify({
                format,
                fileName,
                bytes: bytes.length,
                chunked: true,
                handle,
                chunkBytes: EXPORT_CHUNK,
            }),
        };
    }
    return {
        content: JSON.stringify({ format, fileName, bytes: bytes.length, base64: bytesToBase64(bytes) }),
    };
}

/**
 * Apply ONE step onto the document as it stands — a program, or a delta edit — for a mounted viewer taking a step
 * another device or an agent appended, without rebuilding everything and without moving the camera. A gesture in
 * flight here is flushed first, so its own edit leaves before the other one lands. A snapshot edit cannot be
 * applied this way (it replaces the document): the parent replays instead.
 */
async function applyStep(args: { step: ReplayStep }): Promise<string> {
    const step = args.step;
    if (!step || typeof step !== "object") throw new Error("applyStep: no step");
    if (editTimer) flushEdit();
    const doc = activeDocument();
    let a: Applied;
    if (step.kind === "edit") {
        if (!step.delta) throw new Error("applyStep: a snapshot edit must be replayed, not applied");
        try {
            applyDelta(doc, step.delta);
            a = {
                stepId: step.id,
                ok: true,
                created: [],
                bodies: await describeNodes(doc, deltaNodeIds(step.delta)),
            };
        } catch (err) {
            a = { stepId: step.id, ok: false, error: (err as Error).message, created: [], bodies: [] };
        }
    } else {
        driving++;
        try {
            const r = await callTool("run_parametric", { ops: withDeterministicIds(step.id, step.ops) });
            const parsed = JSON.parse(typeof r === "string" ? r : r.content) as {
                error?: string;
                created?: unknown[];
                bodies?: unknown[];
            };
            if (parsed.error) throw new Error(parsed.error);
            const bodies = (parsed.bodies ?? []).filter((b) => {
                const id = (b as { nodeId?: string }).nodeId;
                const n = id ? findNode(doc, id) : undefined;
                return n === undefined || !isConsumedTool(n);
            });
            a = {
                stepId: step.id,
                ok: true,
                created: parsed.created ?? [],
                bodies: withExtents(doc, bodies),
            };
        } catch (err) {
            a = { stepId: step.id, ok: false, error: (err as Error).message, created: [], bodies: [] };
        } finally {
            driving--;
            forgetPendingEdit();
        }
    }
    if (app?.activeView?.document) {
        lastKnownNames = topNames(app.activeView.document);
        reapplyHidden(app.activeView.document);
        app.activeView.update();
    }
    return JSON.stringify({ applied: [a], runtimeVersion: RUNTIME_VERSION });
}

type SimulatedEditOp = { nodeId: string; property?: string; value?: unknown; remove?: boolean };

/**
 * A person's gesture, made from outside (the runtime tests, a harness): property sets and removes inside one
 * transaction with history ON and the bridge NOT driving — exactly what chili's own commands record — so the
 * capture hook sees it and posts the edit the way a real gesture leaves.
 */
async function simulateEdit(args: { ops: SimulatedEditOp[] }): Promise<string> {
    const doc = activeDocument();
    const ops = Array.isArray(args.ops) ? args.ops : [];
    Transaction.execute(doc, "esoul.simulateEdit", () => {
        for (const op of ops) {
            const node = findNode(doc, op.nodeId);
            if (!node) throw new Error(`simulateEdit: no node ${op.nodeId}`);
            if (op.remove) {
                node.parent?.remove(node);
                continue;
            }
            if (!op.property) throw new Error("simulateEdit: property or remove");
            (node as unknown as Record<string, unknown>)[op.property] = Serializer.deserialValue(
                doc,
                op.value,
            );
        }
    });
    return JSON.stringify({ ok: true, ops: ops.length, pendingEdit: !!editTimer });
}

// ------------------------------------------------------- the host's look, chrome, selection, visibility (runtime 40)
//
// Four opt-in surfaces the redesigned CAD app drives (cad.md §8, §10 F1–F6). Each does nothing until the parent
// calls it, so a tab holding an older app build sees runtime 39's behaviour exactly (lesson 2).

/** The token names `esoul.theme { tokens }` takes: the app's resolved interface-language tokens. */
const TOKEN_KEYS = [
    "ground",
    "surface",
    "raised",
    "sunk",
    "ink",
    "ink2",
    "ink3",
    "line",
    "lineSoft",
    "lineStrong",
    "hover",
    "press",
    "accent",
    "accentInk",
    "hue",
    "bad",
    "warn",
    "scrim",
    "shadow",
] as const;
type TokenKey = (typeof TOKEN_KEYS)[number];

/** Which of chili's CSS variables each token writes (cad.md §8). `sunk` and `accentInk` have no chili variable: they
 *  are published as `--esoul-sunk` / `--esoul-accent-ink` for the runtime's own chrome. */
const TOKEN_VARIABLES: Record<TokenKey, string[]> = {
    ground: ["--background-color", "--viewport-background-color", "--input-background-color"],
    surface: ["--panel-background-color", "--titlebar-background-color", "--statusbar-background-color"],
    raised: ["--control-background-color", "--button-secondary-background", "--title-checked"],
    sunk: ["--esoul-sunk"],
    ink: [
        "--foreground-color",
        "--titlebar-forground-color",
        "--statusbar-foreground-color",
        "--input-text-color",
    ],
    ink2: ["--foreground-secondary-color"],
    ink3: ["--foreground-muted-color"],
    line: ["--border-color"],
    lineSoft: ["--loading-border-color"],
    lineStrong: ["--border-hover-color", "--input-border-color"],
    hover: ["--hover-background-color", "--panel-hover-background-color", "--button-secondary-hover"],
    press: ["--active-background-color", "--checked-color", "--title-background"],
    accent: ["--button-primary-background", "--button-primary-hover"],
    accentInk: ["--esoul-accent-ink"],
    hue: ["--primary-color", "--secondary-color"],
    bad: ["--error-color"],
    warn: ["--warning-color"],
    scrim: ["--backdrop-color"],
    shadow: ["--panel-shadow"],
};

type Rgba = { r: number; g: number; b: number; a: number };
let colourContext: CanvasRenderingContext2D | null | undefined;
/** Any CSS colour the browser can paint (hex, rgb(), oklch(), a name) as sRGB bytes, or undefined when it is not one. */
function parseColour(s: unknown): Rgba | undefined {
    if (typeof s !== "string" || !s.trim() || s.length > 120) return undefined;
    if (colourContext === undefined) {
        const c = document.createElement("canvas");
        c.width = 1;
        c.height = 1;
        colourContext = c.getContext("2d", { willReadFrequently: true });
    }
    const ctx = colourContext;
    if (!ctx) return undefined;
    // an invalid colour leaves fillStyle as it was: two different starting values tell it apart from a valid one
    ctx.fillStyle = "#000000";
    ctx.fillStyle = s;
    const first = ctx.fillStyle;
    ctx.fillStyle = "#ffffff";
    ctx.fillStyle = s;
    if (ctx.fillStyle !== first) return undefined;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillRect(0, 0, 1, 1);
    const d = ctx.getImageData(0, 0, 1, 1).data;
    return { r: d[0], g: d[1], b: d[2], a: d[3] / 255 };
}
const hexOf = (c: { r: number; g: number; b: number }) =>
    (Math.round(c.r) << 16) | (Math.round(c.g) << 8) | Math.round(c.b);
const rgbOf = (n: number) => ({ r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff });
/** `top` laid over `base` at `t` (0..1): an opaque colour that reads as `top` at that alpha. */
const mixColour = (
    base: { r: number; g: number; b: number },
    top: { r: number; g: number; b: number },
    t: number,
) => ({
    r: base.r + (top.r - base.r) * t,
    g: base.g + (top.g - base.g) * t,
    b: base.b + (top.b - base.b) * t,
});

/** The kernel view's colours as chili ships them, to put back when the parent stops theming. */
const VISUAL_ORIGINAL = {
    highlightEdgeColor: VisualConfig.highlightEdgeColor,
    highlightFaceColor: VisualConfig.highlightFaceColor,
    selectedEdgeColor: VisualConfig.selectedEdgeColor,
    selectedFaceColor: VisualConfig.selectedFaceColor,
    temporaryEdgeColor: VisualConfig.temporaryEdgeColor,
    editVertexColor: VisualConfig.editVertexColor,
    hintVertexColor: VisualConfig.hintVertexColor,
    trackingVertexColor: VisualConfig.trackingVertexColor,
    temporaryVertexColor: VisualConfig.temporaryVertexColor,
};
const HUE_MATERIALS = [
    highlightVertexMaterial,
    selectedVertexMaterial,
    hilightEdgeMaterial,
    hilightDashedEdgeMaterial,
    selectedEdgeMaterial,
    faceTransparentMaterial,
];
const MATERIAL_ORIGINAL = new Map<{ color: { getHex(): number; setHex(n: number): unknown } }, number>(
    [...HUE_MATERIALS, selectedFaceColoredMaterial, highlightFaceMaterial].map((m) => [m, m.color.getHex()]),
);

/** The variables this runtime wrote over chili's, to remove exactly those again. */
let themedVariables = new Set<string>();

function resolvedThemeMode(): "light" | "dark" {
    const m = Config.instance.themeMode;
    if (m === "light" || m === "dark") return m;
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * The kernel view in the host's colours: selection and hover in the CAD hue (edges solid; faces as the hue laid
 * over the default face colour at 24 % / 14 % — chili REPLACES a whole body's face material on hover, so a truly
 * translucent face material would make the body see-through rather than tinted), temporary edges in ink-2,
 * default edges ink over ground at 34 %. A missing token puts chili's own colour back.
 */
function applyViewColours(valid: Partial<Record<TokenKey, string>>): void {
    const hue = parseColour(valid.hue);
    const ink = parseColour(valid.ink);
    const ink2 = parseColour(valid.ink2);
    const ground = parseColour(valid.ground);
    const face = rgbOf(VisualConfig.defaultFaceColor);
    if (hue) {
        const h = hexOf(hue);
        const selected = hexOf(mixColour(face, hue, 0.24));
        const hover = hexOf(mixColour(face, hue, 0.14));
        VisualConfig.selectedEdgeColor = h;
        VisualConfig.highlightEdgeColor = h;
        VisualConfig.selectedFaceColor = selected;
        VisualConfig.highlightFaceColor = hover;
        VisualConfig.editVertexColor = h;
        VisualConfig.hintVertexColor = h;
        VisualConfig.trackingVertexColor = h;
        VisualConfig.temporaryVertexColor = h;
        for (const m of HUE_MATERIALS) m.color.setHex(h);
        selectedFaceColoredMaterial.color.setHex(selected);
        highlightFaceMaterial.color.setHex(hover);
    } else restoreHueColours();
    VisualConfig.temporaryEdgeColor = ink2 ? hexOf(ink2) : VISUAL_ORIGINAL.temporaryEdgeColor;
    if (ink && ground) VisualConfig.defaultEdgeColor = hexOf(mixColour(ground, ink, 0.34));
    else VisualConfig.applyTheme(resolvedThemeMode());
}
function restoreHueColours(): void {
    VisualConfig.selectedEdgeColor = VISUAL_ORIGINAL.selectedEdgeColor;
    VisualConfig.highlightEdgeColor = VISUAL_ORIGINAL.highlightEdgeColor;
    VisualConfig.selectedFaceColor = VISUAL_ORIGINAL.selectedFaceColor;
    VisualConfig.highlightFaceColor = VISUAL_ORIGINAL.highlightFaceColor;
    VisualConfig.editVertexColor = VISUAL_ORIGINAL.editVertexColor;
    VisualConfig.hintVertexColor = VISUAL_ORIGINAL.hintVertexColor;
    VisualConfig.trackingVertexColor = VISUAL_ORIGINAL.trackingVertexColor;
    VisualConfig.temporaryVertexColor = VISUAL_ORIGINAL.temporaryVertexColor;
    for (const [m, hex] of MATERIAL_ORIGINAL) m.color.setHex(hex);
}

/**
 * F6: chili's iconfont draws its icons in blues, greens and reds that mean nothing here. Themed, every coloured fill
 * of every icon symbol draws in ink-2 (`--foreground-secondary-color`), its opacity following how dark the original
 * was so two-tone icons keep their shape; near-white details take the panel colour. The symbols are edited in
 * place (every `<use>` follows), the originals stay in their `fill` attributes, so untheming removes only our style.
 */
function monochromeIcons(on: boolean, attempt = 0): void {
    const fills = Array.from(document.querySelectorAll("symbol [fill]")) as SVGElement[];
    if (on && fills.length === 0) {
        // the iconfont is a script the main window loads; a theme can arrive before it ran
        if (attempt < 40) setTimeout(() => monochromeIcons(themedVariables.size > 0, attempt + 1), 250);
        return;
    }
    for (const el of fills) {
        if (!on) {
            if (el.dataset["esoulMono"] === undefined) continue;
            el.style.removeProperty("fill");
            el.style.removeProperty("fill-opacity");
            delete el.dataset["esoulMono"];
            continue;
        }
        if (el.dataset["esoulMono"] !== undefined) continue;
        const c = parseColour(el.getAttribute("fill"));
        if (!c || c.a === 0) continue;
        const lum = (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
        el.dataset["esoulMono"] = "1";
        if (lum > 0.94) {
            el.style.setProperty("fill", "var(--panel-background-color)");
        } else {
            el.style.setProperty("fill", "var(--foreground-secondary-color)");
            const opacity = Math.max(0.3, Math.min(1, 1.3 * (1 - lum) + 0.1));
            el.style.setProperty("fill-opacity", String(Math.round(opacity * 100) / 100));
        }
    }
}

function clearTokens(): void {
    const root = document.documentElement;
    for (const name of themedVariables) root.style.removeProperty(name);
    themedVariables = new Set();
    delete root.dataset["esoulThemed"];
    restoreHueColours();
    VisualConfig.temporaryEdgeColor = VISUAL_ORIGINAL.temporaryEdgeColor;
    VisualConfig.applyTheme(resolvedThemeMode());
    monochromeIcons(false);
}

/** Write the valid tokens over chili's variables; answers whether anything was themed. Unknown keys and values that
 *  are not colours (shadow: any short string) are listed in `ignored`. */
function applyTokens(tokens: Record<string, unknown>, ignored: string[]): boolean {
    const valid: Partial<Record<TokenKey, string>> = {};
    for (const [k, v] of Object.entries(tokens)) {
        if (!(TOKEN_KEYS as readonly string[]).includes(k)) {
            ignored.push(k);
            continue;
        }
        const key = k as TokenKey;
        const value = typeof v === "string" ? v.trim() : "";
        const ok =
            value.length > 0 &&
            value.length <= 300 &&
            !/[;{}]/.test(value) &&
            (key === "shadow" || parseColour(value) !== undefined);
        if (!ok) {
            ignored.push(k);
            continue;
        }
        valid[key] = value;
    }
    const next = new Map<string, string>();
    for (const key of TOKEN_KEYS) {
        const v = valid[key];
        if (v === undefined) continue;
        for (const name of TOKEN_VARIABLES[key]) next.set(name, v);
    }
    if (next.size === 0) {
        clearTokens();
        return false;
    }
    const root = document.documentElement;
    for (const name of themedVariables) if (!next.has(name)) root.style.removeProperty(name);
    // inline on <html>: beats both chili's `:root[theme]` palettes and esoul.html's own
    for (const [name, v] of next) root.style.setProperty(name, v);
    themedVariables = new Set(next.keys());
    root.dataset["esoulThemed"] = "1";
    applyViewColours(valid);
    monochromeIcons(true);
    return true;
}

/** F1 `esoul.theme { mode, tokens? }`: the mode as before; with `tokens`, the host's own colours inside. */
function theme(args: Record<string, unknown>): string {
    applyThemeMode(args["mode"]);
    const raw = args["tokens"];
    const ignored: string[] = [];
    let themed = false;
    if (raw && typeof raw === "object" && !Array.isArray(raw))
        themed = applyTokens(raw as Record<string, unknown>, ignored);
    else if (themedVariables.size > 0) clearTokens();
    const view = app?.activeView;
    if (view) {
        view.document.visual.update();
        view.update();
    }
    return JSON.stringify({
        ok: true,
        mode: Config.instance.themeMode,
        themed,
        ...(ignored.length > 0 ? { ignored } : {}),
    });
}

/** F2: which chrome the parent asked for; undefined until it asks (then chili's UI is exactly runtime 39's). */
let chromeMode: "view" | "model" | undefined;

/** Name chili's chrome by structure (never by a loose class selector — lesson of the 300×150 viewport). */
function markChrome(): void {
    const parts = phoneParts();
    if (!parts) return;
    const ribbon = parts.root.children[0];
    if (ribbon instanceof HTMLElement && ribbon.tagName === "CHILI-RIBBON") {
        ribbon.dataset["esoulPart"] = "ribbon";
        const title = ribbon.children[0];
        if (title instanceof HTMLElement) title.dataset["esoulPart"] = "title";
    }
    parts.sidebar.dataset["esoulPart"] = "sidebar";
    const bar = document.querySelector("chili-statusbar");
    if (bar instanceof HTMLElement) bar.dataset["esoulPart"] = "statusbar";
    // the display-mode label "[ Solid And Wireframe ]" (and its menu): the viewport's child whose text opens with "["
    for (const view of Array.from(document.querySelectorAll("chili-uiview"))) {
        for (const child of Array.from(view.children)) {
            if (
                child instanceof HTMLElement &&
                child.tagName === "DIV" &&
                /^\s*\[/.test(child.textContent ?? "")
            )
                child.dataset["esoulPart"] = "viewmode";
        }
    }
    if (phoneUi) {
        phoneUi.button.dataset["esoulPart"] = "drawer";
        phoneUi.scrim.dataset["esoulPart"] = "scrim";
    }
}

/** Chrome the page adds AFTER the parent asked — a replay opens a new document whose viewport brings its own
 *  display-mode label — is named on the next frame too (one pass per frame however much the page changes). */
let chromeWatch: MutationObserver | undefined;
function watchChrome(): void {
    if (chromeWatch) return;
    let pending = 0;
    chromeWatch = new MutationObserver(() => {
        if (pending) return;
        pending = requestAnimationFrame(() => {
            pending = 0;
            markChrome();
        });
    });
    chromeWatch.observe(document.body, { childList: true, subtree: true });
}

/** F2 `esoul.chrome { mode }`: the title row goes at every width; "view" also hides the editor and refuses edits. */
function setChrome(args: Record<string, unknown>): string {
    const mode = args["mode"];
    if (mode !== "view" && mode !== "model") throw new Error('esoul.chrome: mode is "view" or "model"');
    chromeMode = mode;
    markChrome();
    watchChrome();
    // a drawer left open on a phone closes before the editor disappears (its scrim would cover the view)
    if (mode === "view" && phoneUi && phoneUi.scrim.style.display === "block") setDrawer(false);
    document.documentElement.dataset["esoulChrome"] = mode;
    settleView();
    requestAnimationFrame(() => settleView());
    return JSON.stringify({ ok: true, mode });
}

/** View refuses edits: the keys (Escape clears the selection and Tab cycles the hover — both kept) ... */
window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
        if (chromeMode !== "view") return;
        if (e.key === "Escape" || e.key === "Tab") return;
        // No browser Save / Print standing in for a refused command; every other browser key (zoom, find, reload) is the
        // person's and still works.
        if ((e.ctrlKey || e.metaKey) && /^[spzy]$/i.test(e.key)) e.preventDefault();
        e.stopImmediatePropagation();
    },
    true,
);
/** ... and every command a click could still reach (the ribbon is hidden; this is the wall behind it). */
const originalPub = PubSub.default.pub.bind(PubSub.default);
PubSub.default.pub = ((event: string, ...rest: unknown[]) => {
    if (chromeMode === "view" && event === "executeCommand" && driving === 0) {
        Logger.info(`esoul: "${String(rest[0])}" refused in View`);
        return;
    }
    (originalPub as (e: string, ...a: unknown[]) => void)(event, ...rest);
}) as typeof PubSub.default.pub;

const CHROME_CSS = `
html[data-esoul-chrome] [data-esoul-part="title"] { display: none !important; }
html[data-esoul-chrome="view"] [data-esoul-part="ribbon"],
html[data-esoul-chrome="view"] [data-esoul-part="sidebar"],
html[data-esoul-chrome="view"] [data-esoul-part="statusbar"],
html[data-esoul-chrome="view"] [data-esoul-part="viewmode"],
html[data-esoul-chrome="view"] [data-esoul-part="drawer"],
html[data-esoul-chrome="view"] [data-esoul-part="scrim"] { display: none !important; }
html[data-esoul-themed] [data-esoul-part="scrim"] { background: var(--backdrop-color) !important; }
html[data-esoul-themed] [data-esoul-part="drawer"] { box-shadow: var(--panel-shadow) !important; }
html[data-esoul-themed], html[data-esoul-themed] body {
    font-family: "Geist", "Geist Sans", system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif !important;
}
html[data-esoul-themed] body { font-size: 13px; }
`;
{
    const style = document.createElement("style");
    style.dataset["esoul"] = "runtime-40";
    style.textContent = CHROME_CSS;
    document.head.appendChild(style);
}

// F4 — selection both ways. In: esoul.select. Out: the person's selection, once the parent opted in.
/** True while esoul.select sets the selection: the parent's own choice is not echoed back to it. */
let selecting = 0;
let lastPostedSelection: string[] = [];
const watchedDocuments = new WeakSet<IDocument>();

function postSelection(ids: string[]): void {
    if (!parentAcceptsSelection) return;
    if (ids.length === lastPostedSelection.length && ids.every((x, i) => x === lastPostedSelection[i]))
        return;
    lastPostedSelection = ids;
    post({ type: "selection", nodes: ids });
}

/** Every document the runtime opens reports its selection changes; a NEW document starts with nothing selected. */
function watchSelection(doc: IDocument): void {
    if (watchedDocuments.has(doc)) return;
    watchedDocuments.add(doc);
    doc.selection.onNodeChanged.sub((nodes: INode[]) => {
        if (driving > 0 || selecting > 0) return;
        if (app?.activeView?.document !== doc) return;
        postSelection(nodes.map((n) => n.id));
    });
    if (lastPostedSelection.length > 0) postSelection([]);
}

/** `esoul.select { nodes }`: select these bodies ([] clears); answers the ids that were found. */
function selectNodes(args: Record<string, unknown>): string {
    const raw = args["nodes"];
    if (!Array.isArray(raw)) throw new Error("esoul.select needs nodes: [node ids] ([] clears)");
    const doc = activeDocument();
    const found: INode[] = [];
    for (const id of raw.map(String)) {
        const n = findNode(doc, id);
        if (n && !found.includes(n)) found.push(n);
    }
    selecting++;
    try {
        if (found.length === 0) doc.selection.clearSelection();
        else doc.selection.setSelectedNodes(found, false);
    } finally {
        selecting--;
    }
    const ids = found.map((n) => n.id);
    // the parent knows this selection now: a person's click that lands on the same set is not news
    lastPostedSelection = ids;
    app?.activeView?.update();
    return JSON.stringify({ ok: true, nodes: ids });
}

// F5 — visibility in the VIEW only: the visual is shown or hidden, the node's own `visible` (which the model stores,
// and a change of which would be recorded as a hand edit) is never touched.
const hiddenNodes = new Set<string>();

function displayTargets(doc: IDocument, node: INode): INode[] {
    if (doc.visual.context.getVisual(node)) return [node];
    // a folder (sub-assembly) has no drawing of its own: its drawn descendants
    return doc.modelManager.findNodes((n) => {
        for (let p = n.parent; p !== undefined; p = p.parent) if (p === node) return true;
        return false;
    });
}
function showOrHide(doc: IDocument, node: INode, visible: boolean): void {
    for (const t of displayTargets(doc, node)) {
        const show = visible && t.visible && t.parentVisible && !(t !== node && hiddenNodes.has(t.id));
        doc.visual.context.setVisible(t, show);
    }
}
/** A rebuild draws every body afresh: the bodies the parent hid stay hidden. */
function reapplyHidden(doc: IDocument): void {
    for (const id of hiddenNodes) {
        const n = findNode(doc, id);
        if (n) showOrHide(doc, n, false);
    }
}

/** `esoul.visible { node, visible }`: show or hide one body in the view (display only, never an edit). */
function setNodeVisible(args: Record<string, unknown>): string {
    const id = args["node"];
    const visible = args["visible"];
    if (typeof id !== "string" || typeof visible !== "boolean")
        throw new Error("esoul.visible needs node: <node id> and visible: true | false");
    const doc = activeDocument();
    const node = findNode(doc, id);
    if (!node) throw new Error(`no node "${id}" in the document`);
    if (visible) hiddenNodes.delete(id);
    else hiddenNodes.add(id);
    showOrHide(doc, node, visible);
    app?.activeView?.update();
    return JSON.stringify({ ok: true, node: id, visible });
}

async function dispatch(method: string, args: Record<string, unknown>): Promise<string | ToolResult> {
    switch (method) {
        case "esoul.ping":
            return JSON.stringify({ ok: true, version: RUNTIME_VERSION });
        case "esoul.tools":
            return JSON.stringify(
                tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
            );
        case "esoul.replay":
            return replay(args as ReplayArgs);
        case "esoul.applyStep":
            return applyStep(args as { step: ReplayStep });
        case "esoul.simulateEdit":
            return simulateEdit(args as { ops: SimulatedEditOp[] });
        case "esoul.export":
            return exportModel(args as { format?: string; ids?: string[]; name?: string; chunked?: boolean });
        case "esoul.exportChunk":
            return exportChunk(args as { handle?: string; offset?: number; length?: number });
        case "esoul.serialize":
            return JSON.stringify(activeDocument().serialize());
        case "esoul.snapshot":
            return snapshot(args as { shapes?: boolean; chunked?: boolean; chunkBytes?: number });
        case "esoul.accept":
            // Each flag changes only when its key is present (runtime 40): `{ selection:true }` must not turn deltas off.
            if ("delta" in args) parentAcceptsDelta = !!args["delta"];
            if ("selection" in args) parentAcceptsSelection = !!args["selection"];
            return JSON.stringify({ ok: true, delta: parentAcceptsDelta, selection: parentAcceptsSelection });
        case "esoul.theme":
            return theme(args);
        case "esoul.chrome":
            return setChrome(args);
        case "esoul.select":
            return selectNodes(args);
        case "esoul.visible":
            return setNodeVisible(args);
        case "esoul.bodies":
            return JSON.stringify({ bodies: await describeBodies(activeDocument()) });
        case "esoul.describe":
            return describe(args as { nodes?: string[]; maxFaces?: number });
        case "esoul.measure":
            return measure(args as { nodes?: string[]; pairs?: [string, string][] });
        case "esoul.explode":
            return explodeView(args as { factor?: number; parts?: { node: string; k?: number }[] });
        case "esoul.camera":
            return camera(
                args as { rotate?: { dx: number; dy: number }; lookAt?: { eye: XYZ; target: XYZ; up?: XYZ } },
            );
        default:
            if (method === "capture_screenshot" || method === "fit_content" || method === "rotate_view")
                settleView();
            return callTool(method, args);
    }
}

window.addEventListener("message", async (event: MessageEvent) => {
    if (!parentOrigin || event.origin !== parentOrigin) return;
    const m = event.data as { [k: string]: unknown } | null;
    if (!m || m[TAG] !== VERSION || typeof m["id"] !== "string" || typeof m["method"] !== "string") return;
    const id = m["id"] as string;
    const method = m["method"] as string;
    const args = (m["args"] as Record<string, unknown> | undefined) ?? {};
    if (!app) {
        post({ id, ok: false, error: "the runtime is still booting" });
        return;
    }
    try {
        const result = await dispatch(method, args);
        post({ id, ok: true, result });
    } catch (err) {
        const e = err as Error;
        post({
            id,
            ok: false,
            error: e?.message ?? String(err),
            stack: typeof e?.stack === "string" ? e.stack.split("\n").slice(0, 6).join(" | ") : undefined,
        });
    }
});

// ------------------------------------------------------------------ a person's edits → the parent

let editTimer: ReturnType<typeof setTimeout> | undefined;
let editLabels: string[] = [];
let editRecords: IHistoryRecord[] = [];

/** Anything the bridge itself just did is not a person's edit. */
function forgetPendingEdit() {
    if (editTimer) clearTimeout(editTimer);
    editTimer = undefined;
    editLabels = [];
    editRecords = [];
}

function summarize(doc: IDocument): string {
    const top = doc.modelManager.findNodes((n) => n.parent === doc.modelManager.rootNode);
    const names = top
        .slice(0, 12)
        .map(
            (n) =>
                `${n.name}${isParametricBody(n) ? " (parametric)" : ""}${n.visible === false ? " (hidden)" : ""}`,
        );
    return `${top.length} top-level node${top.length === 1 ? "" : "s"}: ${names.join(", ")}${top.length > 12 ? ", …" : ""}`;
}

/** Top-level node names, for describing what a gesture changed. */
function topNames(doc: IDocument): string[] {
    return doc.modelManager.findNodes((n) => n.parent === doc.modelManager.rootNode).map((n) => n.name);
}
/** The top-level names as of the last capture or replay — the "before" of the next gesture. */
let lastKnownNames: string[] = [];
let namesBeforeEdit: string[] | undefined;

/** A record's name as a person would say it: chili's commands name their transactions
 *  `excute <i18n key>` (sometimes with no key at all), so translate the key, or describe the
 *  change by the nodes it added or removed. */
function describeLabels(labels: string[], before: string[] | undefined, after: string[]): string {
    const spoken = Array.from(new Set(labels))
        .map((l) => l.replace(/^excute\s*/i, "").trim())
        .filter((l) => l && l !== "undefined")
        .map((l) => {
            if (!l.includes(".")) return l;
            try {
                const t = I18n.translate(l as never);
                return typeof t === "string" && t && t !== l ? t : (l.split(".").pop() ?? l);
            } catch {
                return l.split(".").pop() ?? l;
            }
        });
    if (spoken.length > 0) return spoken.join(", ");
    const was = new Set(before ?? []);
    const now = new Set(after);
    const added = after.filter((n) => !was.has(n));
    const removed = (before ?? []).filter((n) => !now.has(n));
    if (added.length && !removed.length) return `added ${added.join(", ")}`;
    if (removed.length && !added.length) return `deleted ${removed.join(", ")}`;
    if (added.length || removed.length) return `replaced ${removed.join(", ")} with ${added.join(", ")}`;
    return "edited";
}

function flushEdit() {
    editTimer = undefined;
    const labels = editLabels;
    const records = editRecords;
    editLabels = [];
    editRecords = [];
    const before = namesBeforeEdit;
    namesBeforeEdit = undefined;
    if (!app?.activeView?.document || labels.length === 0) return;
    const doc = app.activeView.document;
    try {
        const after = topNames(doc);
        let packed: { delta: EditDelta; base: EditBase } | null = null;
        try {
            packed = parentAcceptsDelta ? deltaFromRecords(doc, records) : null;
        } catch (err) {
            Logger.warn(
                `esoul edit: no delta for this gesture (${(err as Error).message}); sending the snapshot`,
            );
        }
        const common = {
            type: "edit",
            label: describeLabels(labels, before, after),
            summary: summarize(doc),
        };
        if (packed) post({ ...common, delta: packed.delta, base: packed.base });
        else post({ ...common, serialized: JSON.stringify(doc.serialize()) });
        lastKnownNames = after;
    } catch (err) {
        Logger.error(`esoul edit capture failed: ${(err as Error).message}`);
    }
}

/** Every committed transaction lands in History.add. A burst of them (one gesture) becomes one edit. */
const originalAdd = History.prototype.add;
History.prototype.add = function esoulCapturingAdd(this: History, record: IHistoryRecord) {
    originalAdd.call(this, record);
    if (driving > 0 || !parentOrigin) return;
    if (this.isUndoing || this.isRedoing) return;
    editLabels.push(String((record as { name?: string }).name ?? "edit"));
    editRecords.push(record);
    if (namesBeforeEdit === undefined) namesBeforeEdit = lastKnownNames;
    if (editTimer) clearTimeout(editTimer);
    editTimer = setTimeout(flushEdit, EDIT_DEBOUNCE_MS);
};

// --------------------------------------------------------------------------------------------- boot

/** Ribbon items that make no sense inside ExternalSoul (its own assistant is the AI; no Wechat). */
const HIDDEN_RIBBON_ITEMS = new Set(["ai.toggleChat", "wechat.group"]);

class EsoulAppBuilder extends AppBuilder {
    override async getRibbonTabs() {
        const tabs = await super.getRibbonTabs();
        return tabs.map((tab) => ({
            ...tab,
            groups: tab.groups
                .map((group) => ({
                    ...group,
                    items: group.items.filter(
                        (item) => typeof item !== "string" || !HIDDEN_RIBBON_ITEMS.has(item),
                    ),
                }))
                .filter((group) => group.items.length > 0),
        }));
    }
}

// ExternalSoul's assistant is the AI here: chili's own chat stays closed.
Editor.autoShowChat = false;
// A document is always open here; the home screen must not flash while a replay swaps documents.
MainWindow.homeWhenNoView = false;
// One model per ExternalSoul instance: no document tabs to open or close.
RibbonUI.documentTabs = false;

// The host's own light/dark, not the OS's: first paint from the URL, later changes over the bridge.
applyThemeMode(params.get("theme"));

const loading = new Loading();
// The stock overlay is a black veil; here it is the host's own surface while the kernel downloads.
loading.style.backgroundColor = "var(--background-color)";
document.body.appendChild(loading);

/** Title-bar chrome of the standalone app that has no meaning inside ExternalSoul: the version chip, the
 *  GitHub link, the home button, the "new document" plus and the document tab's close — one model, one tab,
 *  named after the ExternalSoul app instance (`?name=`). */
function tidyChrome() {
    document.getElementById("appName")?.remove();
    tidyStatusBar();
    phoneLayout();
    document.querySelector('a[href*="github.com/xiangechen"]')?.remove();
    for (const use of Array.from(document.querySelectorAll("svg use"))) {
        const href = use.getAttribute("href") ?? use.getAttribute("xlink:href") ?? "";
        if (href.endsWith("icon-home")) use.closest("svg")?.parentElement?.remove();
        else if (href.endsWith("icon-plus") || href.endsWith("icon-times")) {
            const svg = use.closest("svg");
            if (svg && svg.closest("[class*=titleBar], [class*=title-bar], [class*=center]")) svg.remove();
        }
    }
}

/**
 * The status bar in a narrow frame: chili lets the hint wrap under the snap toggles (two lines
 * fighting for one row). One line each: the hint ends in an ellipsis, the snap row scrolls.
 */
/**
 * Size the view to its element NOW. The three view resizes through a DEBOUNCED ResizeObserver, so a
 * capture right after a fast boot or replay saw the 300×150 default canvas (every server view came
 * back as a thumbnail); the explicit resize + update makes the next capture the real viewport.
 */
function settleView(): void {
    const view = app?.activeView;
    const el = view?.dom;
    if (!view || !el) return;
    const w = el.clientWidth;
    const h = el.clientHeight;
    if (w > 0 && h > 0) view.resize(w, h);
    view.update();
}

/**
 * The phone layout. Chili hides the Items/Properties sidebar under 680 px (display: none) and has no
 * way back to it; the ribbon's groups can be swiped but nothing says so. Here (the pattern of the
 * platform's Block Notes and My Computer apps): a round button over the viewport opens the sidebar
 * as a DRAWER over the content with a scrim; a close button in the drawer and a tap on the scrim put
 * it away. Wide again: every override is removed and chili's own layout returns.
 */
const NARROW_PX = 680;
let phoneUi:
    | {
          button: HTMLButtonElement;
          scrim: HTMLDivElement;
          close: HTMLButtonElement;
          observer?: ResizeObserver;
      }
    | undefined;
// Inline styles on the strokes: chili's stylesheet fills svg shapes, and a stylesheet beats a presentation attribute.
const PANEL_ICON =
    '<svg viewBox="0 0 24 24" width="18" height="18" style="fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round"><rect x="3" y="3" width="18" height="18" rx="2" style="fill:none;stroke:currentColor"/><path d="M9 3v18" style="fill:none;stroke:currentColor"/></svg>';
function phoneParts():
    | { root: HTMLElement; content: HTMLElement; sidebar: HTMLElement; viewport: HTMLElement }
    | undefined {
    const editor = document.querySelector("chili-editor");
    const root = editor?.firstElementChild;
    if (!(root instanceof HTMLElement) || root.children.length < 2) return undefined;
    const content = root.children[1];
    if (!(content instanceof HTMLElement) || content.children.length < 2) return undefined;
    const sidebar = content.children[0];
    const viewport = content.children[1];
    if (!(sidebar instanceof HTMLElement) || !(viewport instanceof HTMLElement)) return undefined;
    return { root, content, sidebar, viewport };
}
function setDrawer(open: boolean): void {
    const parts = phoneParts();
    if (!parts || !phoneUi) return;
    parts.sidebar.style.display = open ? "flex" : "none";
    phoneUi.scrim.style.display = open ? "block" : "none";
    phoneUi.button.style.display = open ? "none" : "flex";
}
function phoneLayout(attempt = 0): void {
    const parts = phoneParts();
    if (!parts) {
        if (attempt < 40) setTimeout(() => phoneLayout(attempt + 1), 250);
        return;
    }
    const { root, content, sidebar, viewport } = parts;
    if (!phoneUi) {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("aria-label", "Show the items and properties");
        button.title = "Items and properties";
        button.innerHTML = PANEL_ICON;
        // Bottom-left, clear of chili's view-mode label at the top-left (My Computer's bottom-left button is the precedent).
        Object.assign(button.style, {
            position: "absolute",
            left: "10px",
            bottom: "10px",
            zIndex: "5",
            width: "36px",
            height: "36px",
            borderRadius: "10px",
            border: "1px solid var(--border-color)",
            background: "var(--panel-background-color)",
            color: "var(--foreground-color)",
            display: "none",
            alignItems: "center",
            justifyContent: "center",
            cursor: "pointer",
            boxShadow: "0 4px 14px -6px rgba(0,0,0,0.45)",
            touchAction: "manipulation",
        });
        button.addEventListener("click", () => setDrawer(true));
        const scrim = document.createElement("div");
        Object.assign(scrim.style, {
            position: "absolute",
            inset: "0",
            zIndex: "30",
            background: "rgba(0,0,0,0.35)",
            display: "none",
        });
        scrim.addEventListener("click", () => setDrawer(false));
        const close = document.createElement("button");
        close.type = "button";
        close.setAttribute("aria-label", "Close the items and properties");
        close.textContent = "\u00d7";
        Object.assign(close.style, {
            position: "absolute",
            right: "8px",
            top: "6px",
            zIndex: "2",
            width: "32px",
            height: "32px",
            borderRadius: "8px",
            border: "1px solid var(--border-color)",
            background: "var(--panel-background-color)",
            color: "var(--foreground-color)",
            fontSize: "20px",
            lineHeight: "1",
            display: "none",
            cursor: "pointer",
            touchAction: "manipulation",
        });
        close.addEventListener("click", () => setDrawer(false));
        button.dataset["esoulPart"] = "drawer";
        scrim.dataset["esoulPart"] = "scrim";
        viewport.append(button);
        content.append(scrim);
        sidebar.prepend(close);
        phoneUi = { button, scrim, close };
        phoneUi.observer = new ResizeObserver(() => phoneLayout());
        phoneUi.observer.observe(root);
    }
    const narrow = root.clientWidth > 0 && root.clientWidth < NARROW_PX;
    // The ribbon's title row (app icon, quick commands, the empty tab centre) is 40 px a phone cannot spare.
    const ribbonTitle = root.children[0]?.children[0];
    if (ribbonTitle instanceof HTMLElement) {
        if (narrow) ribbonTitle.style.display = "none";
        else ribbonTitle.style.removeProperty("display");
    }
    // chili's narrow stylesheet hides the Items tree (chili-project-view) and keeps the sidebar's edge resizer:
    // inside the drawer the tree is the point, and there is no edge to drag.
    const tree = sidebar.querySelector("chili-project-view") as HTMLElement | null;
    const resizer = Array.from(sidebar.children).find((c) => c.tagName === "DIV" && c !== phoneUi?.close) as
        | HTMLElement
        | undefined;
    if (narrow) {
        Object.assign(sidebar.style, {
            position: "absolute",
            top: "0",
            left: "0",
            bottom: "0",
            width: "min(85%, 360px)",
            maxWidth: "none",
            zIndex: "31",
            boxShadow: "0 0 24px rgba(0,0,0,0.5)",
            borderRight: "1px solid var(--border-color)",
            paddingTop: "40px",
        });
        if (tree) tree.style.display = "flex";
        if (resizer) resizer.style.display = "none";
        phoneUi.close.style.display = "flex";
        phoneUi.close.style.alignItems = "center";
        phoneUi.close.style.justifyContent = "center";
        if (sidebar.style.display !== "flex") setDrawer(false);
    } else {
        for (const k of [
            "position",
            "top",
            "left",
            "bottom",
            "max-width",
            "z-index",
            "box-shadow",
            "border-right",
            "padding-top",
            "display",
        ])
            sidebar.style.removeProperty(k);
        // chili set the sidebar's width inline at render; a drawer width must not survive into the desktop layout
        if (sidebar.style.width.startsWith("min(")) sidebar.style.removeProperty("width");
        if (tree) tree.style.removeProperty("display");
        if (resizer) resizer.style.removeProperty("display");
        phoneUi.close.style.display = "none";
        phoneUi.scrim.style.display = "none";
        phoneUi.button.style.display = "none";
    }
    if (chromeMode) markChrome();
}

function tidyStatusBar(attempt = 0): void {
    // ONLY the status bar element itself: a loose "[class*=statusbar]" fallback once matched the main
    // layout and collapsed the 3D view to a 300×150 canvas (every server view came back as a thumbnail).
    const bar = document.querySelector("chili-statusbar");
    if (!(bar instanceof HTMLElement)) {
        if (attempt < 40) setTimeout(() => tidyStatusBar(attempt + 1), 250);
        return;
    }
    const [left, right] = Array.from(bar.children) as HTMLElement[];
    Object.assign(bar.style, { minWidth: "0", overflow: "hidden", gap: "8px", alignItems: "center" });
    if (left) {
        Object.assign(left.style, { minWidth: "0", flex: "1 1 auto", overflow: "hidden" });
        const tip = left.firstElementChild as HTMLElement | null;
        if (tip)
            Object.assign(tip.style, {
                display: "block",
                whiteSpace: "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
            });
    }
    if (right)
        Object.assign(right.style, {
            flex: "0 1 auto",
            minWidth: "0",
            overflowX: "auto",
            overflowY: "hidden",
            whiteSpace: "nowrap",
            scrollbarWidth: "none",
        });
}

const DOCUMENT_NAME = (params.get("name") ?? "").trim().slice(0, 60) || "Model";

if (!parentOrigin) Logger.warn("esoul runtime: no ?parent=<origin> — the bridge is off; the UI still works.");

// prettier-ignore
new EsoulAppBuilder()
    .useIndexedDB()
    .useWasmOcc()
    .useParametric()
    .useThree()
    .useUI()
    .build()
    .then(async (built) => {
        app = built;
        tools = buildTools();
        await openFresh();
        loading.remove();
        tidyChrome();
        post({ type: "ready", version: RUNTIME_VERSION, tools: tools.map((t) => t.name) });
    })
    .catch((err: Error) => {
        loading.remove();
        post({ type: "error", error: err.message });
        alert(`The CAD runtime failed to start: ${err.message}`);
    });
