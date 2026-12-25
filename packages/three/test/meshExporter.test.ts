// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { VisualNode } from "@chili3d/core";
import { BufferAttribute, BufferGeometry, Group, Mesh, MeshBasicMaterial, MeshLambertMaterial } from "three";
import { ThreeMeshExporter } from "../src/meshExporter";
import { createThreeMockVisualContext } from "./mocks";

describe("ThreeMeshExporter", () => {
    let meshesToDispose: Mesh[] = [];

    afterEach(() => {
        for (const mesh of meshesToDispose) {
            mesh.geometry?.dispose();
            (mesh.material as MeshBasicMaterial)?.dispose();
        }
        meshesToDispose = [];
    });

    test("exportToObj returns a Result", () => {
        const context = createThreeMockVisualContext();
        const exporter = new ThreeMeshExporter(context);

        const result = exporter.exportToObj([]);
        expect(result.isOk).toBe(true);
        expect(typeof result.unchecked()).toBe("string");
    });

    test("exportToStl returns a Result with binary mode", () => {
        const context = createThreeMockVisualContext();
        const exporter = new ThreeMeshExporter(context);

        const result = exporter.exportToStl([], false);
        expect(result.isOk).toBe(true);
    });

    test("exportToStl returns a Result with ascii mode", () => {
        const context = createThreeMockVisualContext();
        const exporter = new ThreeMeshExporter(context);

        const result = exporter.exportToStl([], true);
        expect(result.isOk).toBe(true);
    });

    test("exportToPly returns ok for empty input", () => {
        const context = createThreeMockVisualContext();
        const exporter = new ThreeMeshExporter(context);

        const result = exporter.exportToPly([], false);
        expect(result.isOk).toBe(true);
    });

    test("export includes meshes from visual objects", () => {
        const mockNode = { id: "test-node-1" } as unknown as VisualNode;
        const geo = new BufferGeometry();
        geo.setAttribute("position", new BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0]), 3));
        geo.computeBoundingBox();

        const mesh = new Mesh(geo, new MeshBasicMaterial());
        meshesToDispose.push(mesh);

        const parent = new Group();
        parent.add(mesh);

        const visualMap = new Map<VisualNode, Mesh>();
        visualMap.set(mockNode, parent as any);

        const context = createThreeMockVisualContext(visualMap);
        const exporter = new ThreeMeshExporter(context);

        const result = exporter.exportToObj([mockNode]);
        expect(result.isOk).toBe(true);
        expect(typeof result.unchecked()).toBe("string");
    });

    function createTriangleContext(positions: number[], index?: number[]) {
        const mockNode = { id: "test-node-triangle" } as unknown as VisualNode;
        const geo = new BufferGeometry();
        geo.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
        if (index) geo.setIndex(index);

        const mesh = new Mesh(geo, new MeshBasicMaterial());
        meshesToDispose.push(mesh);

        const parent = new Group();
        parent.add(mesh);

        const visualMap = new Map<VisualNode, Mesh>();
        visualMap.set(mockNode, parent as any);

        return { mockNode, exporter: new ThreeMeshExporter(createThreeMockVisualContext(visualMap)) };
    }

    test("exportToObj output contains the expected vertex coordinates", () => {
        const { mockNode, exporter } = createTriangleContext([0, 0, 0, 2, 0, 0, 0, 2, 0]);

        const result = exporter.exportToObj([mockNode]);

        expect(result.isOk).toBe(true);
        const obj = result.unchecked() as string;
        expect(obj).toContain("v 0 0 0");
        expect(obj).toContain("v 2 0 0");
        expect(obj).toContain("v 0 2 0");
        expect(obj).toContain("f 1 2 3");
    });

    test("exportToStl ascii output contains the expected vertex coordinates", () => {
        const { mockNode, exporter } = createTriangleContext([0, 0, 0, 2, 0, 0, 0, 2, 0]);

        const result = exporter.exportToStl([mockNode], true);

        expect(result.isOk).toBe(true);
        const stl = result.unchecked() as string;
        expect(stl).toContain("facet normal");
        expect(stl).toContain("vertex 0 0 0");
        expect(stl).toContain("vertex 2 0 0");
        expect(stl).toContain("vertex 0 2 0");
    });

    /** The JSON chunk of a binary glTF: 12 bytes of header, then a chunk of length + type + JSON. */
    function glbJson(glb: ArrayBuffer) {
        const view = new DataView(glb);
        expect(view.getUint32(0, true)).toBe(0x46546c67); // "glTF"
        const length = view.getUint32(12, true);
        expect(view.getUint32(16, true)).toBe(0x4e4f534a); // "JSON"
        return JSON.parse(new TextDecoder().decode(new Uint8Array(glb, 20, length)));
    }

    test("exportToGlb keeps each part's name, id, colour and opacity, and converts units at the root", async () => {
        const part = (id: string, name: string, color: number, opacity: number, x: number) => {
            const node = { id, name } as unknown as VisualNode;
            const geo = new BufferGeometry();
            geo.setAttribute(
                "position",
                new BufferAttribute(new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0]), 3),
            );
            const mesh = new Mesh(geo, new MeshLambertMaterial({ color, opacity, transparent: opacity < 1 }));
            meshesToDispose.push(mesh);
            const drawn = new Group() as Group & { node: VisualNode };
            drawn.node = node;
            drawn.position.x = x;
            drawn.add(mesh);
            return { node, drawn };
        };
        const front = part("s1:front", "front (acetate)", 0x008080, 1, 0);
        const lens = part("s1:lens", "lens L", 0x402010, 0.5, 60);
        const visualMap = new Map<VisualNode, Mesh>([
            [front.node, front.drawn as unknown as Mesh],
            [lens.node, lens.drawn as unknown as Mesh],
        ]);
        const exporter = new ThreeMeshExporter(createThreeMockVisualContext(visualMap));

        const result = await exporter.exportToGlb([front.node, lens.node]);

        expect(result.isOk).toBe(true);
        const gltf = glbJson(result.unchecked() as ArrayBuffer);
        const root = gltf.nodes.find((n: { name?: string }) => n.name === "model");
        expect(root.scale).toEqual([0.001, 0.001, 0.001]);
        expect(root.extras.units).toBe("mm");
        const named = (name: string) => gltf.nodes.find((n: { name?: string }) => n.name === name);
        expect(named("front (acetate)").extras.id).toBe("s1:front");
        expect(named("lens L").extras.id).toBe("s1:lens");
        // the drawn object's own placement is kept on the part, in the model's millimetres
        expect(named("lens L").translation).toEqual([60, 0, 0]);
        const materialOf = (name: string) =>
            gltf.materials[gltf.meshes[named(name).mesh].primitives[0].material];
        const [r, g, b, a] = materialOf("lens L").pbrMetallicRoughness.baseColorFactor;
        expect(a).toBeCloseTo(0.5, 5);
        expect(r).toBeGreaterThan(g);
        expect(g).toBeGreaterThan(b);
        expect(materialOf("lens L").alphaMode).toBe("BLEND");
        expect(materialOf("front (acetate)").alphaMode).toBeUndefined();
    });

    test("exportToGlb names a part by the node asked for when the drawn object carries none", async () => {
        const { mockNode, exporter } = createTriangleContext([0, 0, 0, 2, 0, 0, 0, 2, 0]);
        (mockNode as unknown as { name: string }).name = "bracket";

        const result = await exporter.exportToGlb([mockNode]);

        expect(result.isOk).toBe(true);
        const gltf = glbJson(result.unchecked() as ArrayBuffer);
        const part = gltf.nodes.find((n: { name?: string }) => n.name === "bracket");
        expect(part.extras.id).toBe("test-node-triangle");
    });

    test("exportToPly returns err when indices are not divisible by 3", () => {
        const { mockNode, exporter } = createTriangleContext([0, 0, 0, 2, 0, 0, 0, 2, 0], [0, 1]);

        const result = exporter.exportToPly([mockNode], true);

        expect(result.isOk).toBe(false);
        expect(result.error).toBe("can not export to ply");
    });
});
