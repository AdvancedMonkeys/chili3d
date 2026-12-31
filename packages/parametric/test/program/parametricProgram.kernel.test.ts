// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

/**
 * The program engine drives the same API the interactive commands do, so these assert the
 * three invariants the rest of the parametric suite is built on: no feature row reports an
 * error, an upstream edit carries the whole chain, and undoing it leaves no residue. On top
 * of that they pin the engine's own contract — a failed program throws so the caller's
 * transaction rolls the entire program back, leaving no half-built body behind.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FolderNode, type IEdge, type IFace, ShapeTypes, Transaction } from "@chili3d/core";
import { createMockApplication, createMockVisualWithDocument, TestDocument } from "@chili3d/core/test-utils";
import { initWasm, OccShapeConverter, ShapeFactory } from "@chili3d/wasm";
import { ParametricBodyNode } from "../../src/parametricBodyNode";
import { type ParametricOp, runParametricProgram } from "../../src/program/parametricProgram";
import { SketchNode } from "../../src/sketch/sketchNode";
import "../sketch/setup";

const WASM_BINARY = readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../wasm/lib/chili-wasm.wasm"),
);

beforeAll(async () => {
    await initWasm({ wasmBinary: WASM_BINARY });
    Object.defineProperty(globalThis, "shapeFactory", {
        value: new ShapeFactory(),
        writable: true,
        configurable: true,
    });
    // a loft keeps its body as BRep text, like an import
    Object.defineProperty(globalThis, "shapeConverter", {
        value: new OccShapeConverter(),
        writable: true,
        configurable: true,
    });
});

function newDoc(): TestDocument {
    const doc = new TestDocument({ application: createMockApplication() });
    doc.visual = createMockVisualWithDocument(doc) as any;
    return doc;
}

/** Perimeter lines of a rectangle, closing back onto the first point. */
function rect(x0: number, y0: number, x1: number, y1: number) {
    return [
        { type: "line" as const, params: [x0, y0, x1, y0] },
        { type: "line" as const, params: [x1, y0, x1, y1] },
        { type: "line" as const, params: [x1, y1, x0, y1] },
        { type: "line" as const, params: [x0, y1, x0, y0] },
    ];
}

/** Runs a program inside a transaction — the way the AI tool drives it. */
function run(doc: TestDocument, ops: ParametricOp[]): ReturnType<typeof runParametricProgram> {
    let result: ReturnType<typeof runParametricProgram> | undefined;
    Transaction.execute(doc, "test program", () => {
        result = runParametricProgram(doc, ops);
    });
    return result!;
}

/** Runs a program expected to fail; returns the thrown message after the rollback. */
function runExpectingFailure(doc: TestDocument, ops: ParametricOp[]): string {
    let message = "";
    try {
        Transaction.execute(doc, "test program", () => {
            runParametricProgram(doc, ops);
        });
    } catch (err) {
        message = (err as Error).message;
    }
    expect(message).toMatch(/failed/);
    return message;
}

const bodyOf = (doc: TestDocument, id: string) =>
    doc.modelManager.findNodes((n) => n.id === id)[0] as ParametricBodyNode;

/** The body a given op produced — `created` also lists the sketches, so look it up by op id. */
function createdBody(
    doc: TestDocument,
    result: { created: { id: string; nodeId: string }[] },
    id: string,
): ParametricBodyNode {
    const entry = result.created.find((created) => created.id === id);
    expect(entry).toBeDefined();
    return bodyOf(doc, entry!.nodeId);
}

/** Every top-level node id in the document, for the "nothing was left behind" assertions. */
const nodeIds = (doc: TestDocument) => doc.modelManager.findNodes(() => true).map((n) => n.id);

const round = (x: number) => Math.round(x * 1e6) / 1e6;

function extent(body: ParametricBodyNode): number[] {
    const box = body.shape.unchecked()!.boundingBox();
    return [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z].map(round);
}

function expectClean(...bodies: ParametricBodyNode[]): void {
    const broken = bodies
        .flatMap((body) => body.featureItems())
        .filter((item) => item.error !== undefined)
        .map((item) => `${item.id}: ${item.error}`);
    expect(broken).toEqual([]);
}

const plate = (depth: number): ParametricOp[] => [
    { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 40, 30) },
    { op: "extrude", id: "b1", sketch: "s1", depth },
];

describe("sketch and extrude", () => {
    test("a sketch plus an extrude produces a clean body with the expected extent", () => {
        const doc = newDoc();
        const result = run(doc, [
            { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 40, 30) },
            {
                op: "extrude",
                id: "b1",
                sketch: "s1",
                depth: 20,
                name: "Plate",
            },
        ]);

        const body = createdBody(doc, result, "b1");
        expectClean(body);
        expect(body.featureItems().map((item) => item.id)).toHaveLength(1);
        expect(extent(body)).toEqual([0, 0, 0, 40, 30, 20]);
        // The sketch is consumed into the feature list — hidden, but still present.
        const sketch = doc.modelManager.findNodes((n) => n instanceof SketchNode)[0];
        expect(sketch).toBeDefined();
        expect(sketch.visible).toBe(false);
    });

    test("an unclosed profile is rejected and the transaction leaves no node behind", () => {
        const doc = newDoc();
        const message = runExpectingFailure(doc, [
            {
                op: "sketch",
                id: "s1",
                plane: "XY",
                entities: [
                    { type: "line", params: [0, 0, 40, 0] },
                    { type: "line", params: [40, 0, 40, 30] },
                    { type: "line", params: [40, 30, 0, 30] },
                ],
            },
            { op: "extrude", id: "b1", sketch: "s1", depth: 20 },
        ]);

        expect(message).toContain("extrude");
        expect(nodeIds(doc)).toEqual([]);
    });

    test("a sketch can be built on a planar face of an existing body", () => {
        const doc = newDoc();
        const first = run(doc, plate(20));
        const body = createdBody(doc, first, "b1");
        const faces = body.shape.unchecked()!.findSubShapes(ShapeTypes.face) as IFace[];
        const topIndex = faces.findIndex((face) => face.normal(0, 0)[1].z > 1 - 1e-6);
        expect(topIndex).toBeGreaterThanOrEqual(0);

        const second = run(doc, [
            {
                op: "sketch",
                id: "s2",
                plane: { nodeId: body.id, faceIndex: topIndex },
                entities: rect(10, 10, 20, 20),
            },
            { op: "extrude", id: "b2", sketch: "s2", depth: 10, body: body.id, operation: "fuse" },
        ]);

        expectClean(body);
        // The boss rides on the plate's top face: 20 + 10 tall, still 40 x 30 across.
        expect(extent(body)).toEqual([0, 0, 0, 40, 30, 30]);
        // Only the sketch was created — the extrude joined the existing body.
        expect(second.created.map((created) => created.id)).toEqual(["s2"]);
    });
});

describe("feature list editing", () => {
    test("a depth edit carries the geometry and editing back restores it exactly", () => {
        const doc = newDoc();
        const result = run(doc, plate(20));
        const body = createdBody(doc, result, "b1");
        const featureId = body.featureItems()[0].id;
        expect(extent(body)).toEqual([0, 0, 0, 40, 30, 20]);

        run(doc, [
            { op: "editFeature", body: body.id, featureId, action: "setParameter", key: "depth", value: 35 },
        ]);
        expectClean(body);
        expect(extent(body)).toEqual([0, 0, 0, 40, 30, 35]);

        run(doc, [
            { op: "editFeature", body: body.id, featureId, action: "setParameter", key: "depth", value: 20 },
        ]);
        expectClean(body);
        expect(extent(body)).toEqual([0, 0, 0, 40, 30, 20]);
    });

    test("the result envelope survives JSON serialization", () => {
        const doc = newDoc();
        const result = run(doc, [...plate(20), { op: "features", id: "read", body: "b1" }]);

        // featureItems() carries live nodes in `references` (the sketch an extrude holds),
        // and a node owns its parent and document. This is the whole reason the engine
        // projects the rows: returning them raw made the caller's JSON.stringify throw.
        // Wording differs by engine ("Converting circular structure" in node,
        // "cannot serialize cyclic structures" in the browser) — match either.
        expect(() => JSON.stringify(createdBody(doc, result, "b1").featureItems())).toThrow(
            /circular|cyclic/i,
        );

        const json = JSON.stringify(result);
        const items = JSON.parse(json).results.read as { references: { nodeId: string }[] }[];
        expect(items[0].references[0].nodeId).toBeTruthy();
    });

    test("an op that edits a body registers its own id as another name for that body", () => {
        const doc = newDoc();
        const first = run(doc, plate(20));
        const body = createdBody(doc, first, "b1");

        const second = run(doc, [
            { op: "sketch", id: "s2", plane: "XY", entities: rect(10, 10, 20, 20) },
            { op: "extrude", id: "e2", sketch: "s2", depth: 10, body: "b1", operation: "fuse" },
            // "e2" named an edit, but it resolves to the body it edited.
            { op: "features", id: "read", body: "e2" },
        ]);

        expectClean(body);
        const items = (second.results as { read: unknown[] }).read;
        expect(items).toHaveLength(2);
        expect(second.created.map((created) => created.id)).toEqual(["s2"]);
    });

    test("the features op reports the list, and remove drops the feature", () => {
        const doc = newDoc();
        const result = run(doc, plate(20));
        const body = createdBody(doc, result, "b1");

        const read = run(doc, [{ op: "features", id: "f", body: body.id }]);
        const items = (read.results as { f: { id: string; parameters: { key: string }[] }[] }).f;
        expect(items).toHaveLength(1);
        expect(items[0].parameters.map((p) => p.key)).toContain("depth");

        run(doc, [{ op: "editFeature", body: body.id, featureId: items[0].id, action: "remove" }]);
        expect(body.featureItems()).toHaveLength(0);
    });

    test("a feature that cannot rebuild is reported and nothing is committed", () => {
        const doc = newDoc();
        const result = run(doc, plate(20));
        const body = createdBody(doc, result, "b1");
        const featureId = body.featureItems()[0].id;
        const before = extent(body);

        const message = runExpectingFailure(doc, [
            { op: "editFeature", body: body.id, featureId, action: "setParameter", key: "depth", value: 0 },
        ]);

        expect(message).toContain("extrude");
        expect(extent(body)).toEqual(before);
    });
});

describe("fillet and boolean", () => {
    test("a fillet takes edge indexes and reports an out-of-range index", () => {
        const doc = newDoc();
        const result = run(doc, plate(20));
        const body = createdBody(doc, result, "b1");

        const edges = body.shape.unchecked()!.findSubShapes(ShapeTypes.edge) as IEdge[];
        expect(edges.length).toBeGreaterThan(0);
        const message = runExpectingFailure(doc, [
            { op: "fillet", id: "f1", body: body.id, edgeIndexes: [edges.length], radius: 2 },
        ]);
        expect(message).toContain("out of range");

        // A top edge (z = 20) is fillet-able; the extent shrinks at the corners only.
        const topIndex = edges.findIndex((edge) => edge.boundingBox().min.z > 19.9);
        expect(topIndex).toBeGreaterThanOrEqual(0);
        run(doc, [{ op: "fillet", id: "f1", body: body.id, edgeIndexes: [topIndex], radius: 4 }]);
        expectClean(body);
        expect(body.featureItems()).toHaveLength(2);
    });

    test("a boolean adopts its tool nodes as hidden children instead of deleting them", () => {
        const doc = newDoc();
        const result = run(doc, [
            ...plate(20),
            { op: "sketch", id: "s2", plane: "XY", entities: rect(10, 10, 20, 20) },
            { op: "extrude", id: "b2", sketch: "s2", depth: 40 },
            { op: "boolean", id: "c1", body: "b1", operation: "cut", tools: ["b2"] },
        ]);

        const body = createdBody(doc, result, "b1");
        const tool = createdBody(doc, result, "b2");
        expectClean(body);
        expect(result.consumed.map((c) => c.nodeId)).toEqual([tool.id]);
        // Hidden by re-parenting, not by a visibility flag — the body's child list renders nothing.
        expect(body.firstChild?.id).toBe(tool.id);
        expect(tool.parent?.id).toBe(body.id);
        // The outer extent is unchanged by the pocket; the tool still exists as a node.
        expect(extent(body)).toEqual([0, 0, 0, 40, 30, 20]);
        expect(nodeIds(doc)).toContain(tool.id);
    });
});

describe("constraints", () => {
    test("a constrained sketch is solved before it is stored", () => {
        const doc = newDoc();
        run(doc, [
            {
                op: "sketch",
                id: "s1",
                plane: "XY",
                entities: [{ type: "line", params: [0, 0, 10, 0] }],
                // The drawn line is 10 long; the dimension has to move it to 60.
                constraints: [
                    {
                        kind: "P2PDistance",
                        refs: [
                            { entity: 1, point: 0 },
                            { entity: 1, point: 1 },
                        ],
                        datum: 60,
                    },
                ],
            },
        ]);

        const sketch = doc.modelManager.findNodes((n) => n instanceof SketchNode)[0] as SketchNode;
        const [x1, y1, x2, y2] = sketch.data.entities[0].params;
        expect(Math.hypot(x2 - x1, y2 - y1)).toBeCloseTo(60, 1);
        expect(sketch.data.constraints).toHaveLength(1);
    });

    test("an unknown constraint kind names the valid ones", () => {
        const doc = newDoc();
        const message = runExpectingFailure(doc, [
            {
                op: "sketch",
                id: "s1",
                plane: "XY",
                entities: rect(0, 0, 40, 30),
                constraints: [{ kind: "NotAKind", refs: [{ entity: 1, point: 0 }] }],
            },
        ]);
        expect(message).toContain("unknown constraint kind");
        expect(message).toContain("P2PCoincident");
    });
});

describe("loft", () => {
    const rect = (w: number, h: number) => [
        { type: "line" as const, params: [-w / 2, -h / 2, w / 2, -h / 2] },
        { type: "line" as const, params: [w / 2, -h / 2, w / 2, h / 2] },
        { type: "line" as const, params: [w / 2, h / 2, -w / 2, h / 2] },
        { type: "line" as const, params: [-w / 2, h / 2, -w / 2, -h / 2] },
    ];

    test("a body through three sections, straight from each to the next", () => {
        const doc = newDoc();
        const result = run(doc, [
            {
                op: "loft",
                id: "bar",
                ruled: true,
                sections: [
                    { plane: { base: "XY", offset: 0 }, entities: rect(10, 6) },
                    { plane: { base: "XY", offset: 20 }, entities: rect(6, 4) },
                    { plane: { base: "XY", offset: 40 }, entities: rect(8, 8) },
                ],
            },
        ]);
        const body = createdBody(doc, result, "bar");
        expectClean(body);
        const shape = body.shape.unchecked()!;
        expect(shape.volume()).toBeCloseTo((20 / 6) * (60 + 160 + 24) + (20 / 6) * (24 + 168 + 64), 2);
        const box = shape.boundingBox();
        expect(box.min.z).toBeCloseTo(0, 4);
        expect(box.max.z).toBeCloseTo(40, 4);
        expect(box.max.x).toBeCloseTo(5, 4);
    });

    test("sections on free planes; a cut lands in the lofted body afterwards", () => {
        const doc = newDoc();
        const ring = (r: number) =>
            [
                [r, 0],
                [0, r],
                [-r, 0],
                [0, -r],
            ].map((p, k, a) => ({
                type: "arc" as const,
                params: [0, 0, p[0], p[1], a[(k + 1) % 4][0], a[(k + 1) % 4][1]],
            }));
        const result = run(doc, [
            {
                op: "loft",
                id: "rod",
                ruled: true,
                sections: [
                    { plane: { origin: [0, 0, 0], normal: [0, 0, 1], x: [1, 0, 0] }, entities: ring(2) },
                    { plane: { origin: [0, 0, 10], normal: [0, 0, 1], x: [1, 0, 0] }, entities: ring(2) },
                ],
            },
            {
                op: "sketch",
                id: "s",
                plane: { base: "XY", offset: -1 },
                entities: [{ type: "circle", params: [0, 0, 1] }],
            },
            { op: "extrude", id: "h", sketch: "s", depth: 20 },
            { op: "boolean", id: "x", body: "rod", operation: "cut", tools: ["h"] },
        ]);
        const body = createdBody(doc, result, "rod");
        expectClean(body);
        expect(body.shape.unchecked()!.volume()).toBeCloseTo(Math.PI * (4 - 1) * 10, 2);
    });

    test("sections that do not match are refused in words", () => {
        const doc = newDoc();
        expect(() =>
            run(doc, [
                {
                    op: "loft",
                    id: "bad",
                    sections: [
                        { plane: { base: "XY", offset: 0 }, entities: rect(4, 4) },
                        { plane: { base: "XY", offset: 5 }, entities: rect(4, 4).slice(0, 3) },
                    ],
                },
            ]),
        ).toThrow(/same entities/);
        expect(nodeIds(doc)).toEqual([]);
    });
});

describe("copy", () => {
    test("a body split in two: a copy cut down to one part, the original to the other", () => {
        const doc = newDoc();
        const result = run(doc, [
            { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 40, 30) },
            { op: "extrude", id: "plate", sketch: "s1", depth: 10, name: "Plate" },
            // the part to split off: everything right of x = 25
            { op: "copy", id: "right", node: "plate", name: "Plate, right part", color: "#e8607a" },
            { op: "sketch", id: "s2", plane: "XY", entities: rect(25, -5, 45, 40) },
            { op: "extrude", id: "k1", sketch: "s2", depth: 20 },
            { op: "boolean", id: "c1", body: "right", operation: "common", tools: ["k1"] },
            { op: "sketch", id: "s3", plane: "XY", entities: rect(25, -5, 45, 40) },
            { op: "extrude", id: "k2", sketch: "s3", depth: 20 },
            { op: "boolean", id: "c2", body: "plate", operation: "cut", tools: ["k2"] },
        ]);
        const plate = createdBody(doc, result, "plate");
        const right = createdBody(doc, result, "right");
        expectClean(plate);
        expectClean(right);
        // the copy kept its part although the original was cut afterwards: it holds no link to it
        expect(right.shape.unchecked()!.volume()).toBeCloseTo(15 * 30 * 10, 3);
        expect(plate.shape.unchecked()!.volume()).toBeCloseTo(25 * 30 * 10, 3);
        expect(right.name).toBe("Plate, right part");
        expect(extent(right)).toEqual([25, 0, 0, 40, 30, 10]);
    });

    test("a copy kept within a body holds that part alone, and the body is used up", () => {
        const doc = newDoc();
        const result = run(doc, [
            { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 40, 30) },
            { op: "extrude", id: "plate", sketch: "s1", depth: 10, name: "Plate" },
            { op: "sketch", id: "s2", plane: "XY", entities: rect(25, -5, 45, 40) },
            { op: "extrude", id: "k1", sketch: "s2", depth: 20 },
            { op: "copy", id: "right", node: "plate", within: "k1", name: "Plate, right part" },
            { op: "sketch", id: "s3", plane: "XY", entities: rect(25, -5, 45, 40) },
            { op: "extrude", id: "k2", sketch: "s3", depth: 20 },
            { op: "boolean", id: "c2", body: "plate", operation: "cut", tools: ["k2"] },
        ]);
        const right = createdBody(doc, result, "right");
        expectClean(right);
        expect(right.shape.unchecked()!.volume()).toBeCloseTo(15 * 30 * 10, 3);
        expect(extent(right)).toEqual([25, 0, 0, 40, 30, 10]);
        expect(createdBody(doc, result, "plate").shape.unchecked()!.volume()).toBeCloseTo(25 * 30 * 10, 3);
        // the limiting body left the model
        const k1 = result.created.find((c) => c.id === "k1")!.nodeId;
        expect(nodeIds(doc)).not.toContain(k1);
        expect(result.consumed.map((c) => c.nodeId)).toContain(k1);
        expect(result.bodies.map((b) => b.nodeId)).not.toContain(k1);
    });

    test("the last part of a split replaces the source: every part is a copy, nothing is cut from the source", () => {
        const doc = newDoc();
        const result = run(doc, [
            { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 40, 30) },
            { op: "extrude", id: "plate", sketch: "s1", depth: 10, name: "Plate" },
            { op: "sketch", id: "s0", plane: "XY", entities: rect(5, 5, 10, 10) },
            { op: "extrude", id: "hole", sketch: "s0", depth: 10 },
            { op: "boolean", id: "c0", body: "plate", operation: "cut", tools: ["hole"] },
            { op: "sketch", id: "s2", plane: "XY", entities: rect(25, -5, 45, 40) },
            { op: "extrude", id: "k1", sketch: "s2", depth: 20 },
            { op: "copy", id: "right", node: "plate", within: "k1", name: "Plate, right part" },
            { op: "sketch", id: "s3", plane: "XY", entities: rect(-5, -5, 25, 40) },
            { op: "extrude", id: "k2", sketch: "s3", depth: 20 },
            {
                op: "copy",
                id: "left",
                node: "plate",
                within: "k2",
                replace: true,
                name: "Plate",
                color: "#161618",
            },
        ]);
        const right = createdBody(doc, result, "right");
        const left = createdBody(doc, result, "left");
        expectClean(right);
        expectClean(left);
        expect(right.shape.unchecked()!.volume()).toBeCloseTo(15 * 30 * 10, 3);
        expect(left.shape.unchecked()!.volume()).toBeCloseTo(25 * 30 * 10 - 5 * 5 * 10, 3);
        expect(left.name).toBe("Plate");
        expect(extent(left)).toEqual([0, 0, 0, 25, 30, 10]);
        // the source left the model, with the cutter it had consumed; so did the limiting body
        const id = (op: string) => result.created.find((c) => c.id === op)!.nodeId;
        for (const gone of ["plate", "hole", "k2"]) expect(nodeIds(doc)).not.toContain(id(gone));
        expect(result.consumed.map((c) => c.nodeId)).toContain(id("plate"));
        expect(result.bodies.map((b) => b.nodeId)).not.toContain(id("plate"));
        expect(result.bodies.map((b) => b.nodeId)).toContain(id("left"));
    });

    test("a source another body still reads is not replaced", () => {
        const doc = newDoc();
        const message = runExpectingFailure(doc, [
            { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 10, 10) },
            { op: "extrude", id: "cube", sketch: "s1", depth: 10, name: "Cube" },
            { op: "sketch", id: "s2", plane: "XY", entities: rect(5, 5, 20, 20) },
            { op: "extrude", id: "block", sketch: "s2", depth: 10, name: "Block" },
            { op: "boolean", id: "c", body: "block", operation: "cut", tools: ["cube"], consumeTools: false },
            { op: "copy", id: "twin", node: "cube", replace: true },
        ]);
        expect(message).toMatch(/"Cube" cannot be replaced while "Block" still reads it/);
    });

    test("a copy within a body that misses the source is refused in words", () => {
        const doc = newDoc();
        const message = runExpectingFailure(doc, [
            { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 10, 10) },
            { op: "extrude", id: "cube", sketch: "s1", depth: 10, name: "Cube" },
            { op: "sketch", id: "s2", plane: "XY", entities: rect(50, 50, 60, 60) },
            { op: "extrude", id: "far", sketch: "s2", depth: 10, name: "Far" },
            { op: "copy", id: "none", node: "cube", within: "far" },
        ]);
        expect(message).toMatch(/no part of "Cube" lies inside "Far"/);
    });

    test("a moved body is copied where it stands", () => {
        const doc = newDoc();
        const result = run(doc, [
            { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 10, 10) },
            { op: "extrude", id: "cube", sketch: "s1", depth: 10 },
            { op: "transform", id: "m", node: "cube", translate: { x: 100, y: 0, z: 0 } },
            { op: "copy", id: "twin", node: "cube" },
        ]);
        const twin = createdBody(doc, result, "twin");
        expectClean(twin);
        expect(extent(twin)).toEqual([100, 0, 0, 110, 10, 10]);
    });

    test("style renames a body", () => {
        const doc = newDoc();
        const result = run(doc, [
            { op: "sketch", id: "s1", plane: "XY", entities: rect(0, 0, 10, 10) },
            { op: "extrude", id: "cube", sketch: "s1", depth: 10, name: "Lens R" },
            { op: "style", id: "st", node: "cube", color: "#2f3a33", opacity: 0.55, name: "Lens L (glass)" },
        ]);
        expect(createdBody(doc, result, "cube").name).toBe("Lens L (glass)");
    });
});

describe("model tree icons", () => {
    test("a sketch reads apart from the solid it feeds", () => {
        const doc = newDoc();
        const result = run(doc, plate(20));
        const body = createdBody(doc, result, "b1");
        const sketch = doc.modelManager.findNodes((n) => n instanceof SketchNode)[0] as SketchNode;

        expect(sketch.icon).toBe("icon-sketchEdit");
        expect(body.icon).toBe("icon-box");
        expect(new FolderNode({ document: doc, name: "folder" }).icon).toBe("icon-folder");
        // The point of the contract: a sketch must not read as another solid.
        expect(sketch.icon).not.toBe(body.icon);
    });
});

describe("undo", () => {
    test("one program is one undo step", () => {
        const doc = newDoc();
        run(doc, plate(20));
        expect(nodeIds(doc)).toHaveLength(2);

        doc.history.undo();
        expect(nodeIds(doc)).toEqual([]);

        doc.history.redo();
        expect(nodeIds(doc)).toHaveLength(2);
        expectClean(
            doc.modelManager.findNodes((n) => n instanceof ParametricBodyNode)[0] as ParametricBodyNode,
        );
    });
});
