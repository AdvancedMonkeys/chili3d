// Part of the Chili3d Project, under the AGPL-3.0 License.
// See LICENSE file in the project root for full license information.

import type { Result } from "../foundation";
import type { VisualNode } from "../model";

export interface IMeshExporter {
    exportToStl(node: VisualNode[], asciiMode: boolean): Result<BlobPart>;
    exportToPly(node: VisualNode[], asciiMode: boolean): Result<BlobPart>;
    exportToObj(node: VisualNode[]): Result<BlobPart>;
    /**
     * One binary glTF holding every part under its own name, with its colour and opacity. The parts are written as
     * modelled (millimetres, +Z up); the root node carries the change to glTF's metres and +Y up.
     */
    exportToGlb(node: VisualNode[]): Promise<Result<BlobPart>>;
}
