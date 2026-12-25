// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import { type IMeshExporter, Result, type VisualNode } from "@chili3d/core";
import { DoubleSide, Group, type Material, Mesh, MeshStandardMaterial, Object3D } from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { OBJExporter } from "three/examples/jsm/exporters/OBJExporter.js";
import { PLYExporter } from "three/examples/jsm/exporters/PLYExporter.js";
import { STLExporter } from "three/examples/jsm/exporters/STLExporter.js";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { LineSegments2 } from "three/examples/jsm/lines/LineSegments2.js";
import type { ThreeVisualContext } from "./threeVisualContext";

export class ThreeMeshExporter implements IMeshExporter {
    constructor(readonly content: ThreeVisualContext) {}

    exportToStl(nodes: VisualNode[], asciiMode: boolean): Result<BlobPart> {
        const exporter = new STLExporter();
        const group = this.parseNodeToGroup(nodes);
        const blob = exporter.parse(group, { binary: !asciiMode });
        this.disposeObject(group);
        return Result.ok(blob as BlobPart);
    }

    exportToPly(nodes: VisualNode[], asciiMode: boolean): Result<BlobPart> {
        const exporter = new PLYExporter();
        const group = this.parseNodeToGroup(nodes);
        const blobPart = exporter.parse(group, () => {}, { binary: !asciiMode });
        this.disposeObject(group);
        if (!blobPart) {
            return Result.err("can not export to ply");
        }
        return Result.ok(blobPart);
    }

    exportToObj(nodes: VisualNode[]): Result<BlobPart> {
        const exporter = new OBJExporter();
        const group = this.parseNodeToGroup(nodes);
        const blobPart = exporter.parse(group);
        this.disposeObject(group);
        return Result.ok(blobPart);
    }

    /**
     * A model another program can load without being told anything: each part is a node carrying the part's NAME
     * and id (`extras.id`), with a material of the part's colour and opacity. OBJ, STL and PLY drop all three.
     * The parts stay in the model's own millimetres with +Z up; the root node holds the conversion to glTF's metres
     * and +Y up, so a viewer shows it upright and at size, and a reader that wants millimetres skips the root.
     */
    async exportToGlb(nodes: VisualNode[]): Promise<Result<BlobPart>> {
        const root = new Group();
        root.name = "model";
        root.scale.setScalar(0.001);
        root.rotation.x = -Math.PI / 2;
        root.userData = { units: "mm", up: "+Z", parts: "as modelled; this node converts to metres, +Y up" };
        const materials = new Map<Material, MeshStandardMaterial>();
        const materialOf = (source: Material) => {
            let made = materials.get(source);
            if (!made) {
                const from = source as Material & { color?: MeshStandardMaterial["color"]; map?: unknown };
                made = new MeshStandardMaterial({
                    color: from.color ?? 0xcccccc,
                    opacity: source.opacity,
                    transparent: source.opacity < 1,
                    metalness: 0,
                    roughness: 0.5,
                    side: DoubleSide,
                });
                made.name = source.name;
                materials.set(source, made);
            }
            return made;
        };
        for (const node of nodes) {
            const visual = this.content.getVisual(node);
            if (!(visual instanceof Object3D)) continue;
            visual.updateWorldMatrix(true, true);
            visual.traverse((child) => {
                if (child instanceof LineSegments2 || child instanceof Line2 || !(child instanceof Mesh))
                    return;
                const owner = this.ownerOf(child, node);
                const source = child.material as Material | Material[];
                const part = new Mesh(
                    child.geometry,
                    Array.isArray(source) ? source.map(materialOf) : materialOf(source),
                );
                part.name = owner.name ?? "";
                part.userData = { id: owner.id };
                part.applyMatrix4(child.matrixWorld);
                root.add(part);
            });
        }
        try {
            const glb = await new GLTFExporter().parseAsync(root, { binary: true, trs: true });
            return Result.ok(glb as ArrayBuffer);
        } catch (e) {
            return Result.err(`can not export to glb: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
            for (const m of materials.values()) m.dispose();
        }
    }

    /** The node a drawn mesh belongs to: the nearest drawn object above it that carries one, else the node asked for. */
    private ownerOf(mesh: Object3D, asked: VisualNode): { id: string; name?: string } {
        for (let o: Object3D | null = mesh; o; o = o.parent) {
            const node = (o as { node?: { id?: unknown; name?: unknown } }).node;
            if (node && typeof node.id === "string")
                return { id: node.id, name: typeof node.name === "string" ? node.name : undefined };
        }
        return { id: asked.id, name: asked.name };
    }

    private disposeObject(object: Object3D) {
        object.traverse((child) => {
            if (child instanceof Mesh) {
                child.geometry.dispose();
            }
        });
    }

    private parseNodeToGroup(nodes: VisualNode[]) {
        const group = new Group();
        nodes.forEach((node) => {
            const visualObject = this.content.getVisual(node);
            if (visualObject instanceof Object3D) {
                visualObject.traverse((child) => {
                    if (child instanceof LineSegments2 || child instanceof Line2) {
                        return;
                    }
                    if (child instanceof Mesh) {
                        group.add(child.clone(false));
                    }
                });
            }
        });

        return group;
    }
}
