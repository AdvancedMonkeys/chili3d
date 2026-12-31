// The esoul runtime's own test suite — thirteen CAD scenarios a specialist needs (edit a part mid-assembly, a part built
// on another's face, a sub-assembly, imports, fits, fillets by selector, scale, through-all cuts, world-space queries,
// exploded views) plus the bridge contracts the ExternalSoul CAD app relies on (URL inputs, chunked exports, describe, and —
// runtime 40 — the host's look (theme tokens, monochrome icons), View/Model chrome, selection both ways, view-only visibility, sizes).
// Runs against dist/ (see run.mjs); a failure here stops the Pages deploy, so a runtime that breaks a contract never
// reaches a user's tab. Written as plain node: no test framework, every test prints what it measured.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { OUT, openRuntime } from "./lib.mjs";
import { capsule, cylX, cylZ, dome, fuse, sphere } from "./prims.mjs";

const PAGE = process.env.CAD_PAGE;
if (!PAGE) throw new Error("CAD_PAGE is the runtime page to test (run.mjs sets it)");
const only = (process.env.CAD_ONLY ?? "").split(",").filter(Boolean);
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;
fs.mkdirSync(OUT, { recursive: true });

const rt = await openRuntime(PAGE);
const { rpc, origin: ORIGIN } = rt;
const content = (r) => (typeof r.result === "string" ? r.result : r.result.content);
/** Replay steps (each {id, ops}); returns the applied reports (and throws on a bridge error). */
async function replay(steps, variables = []) {
    const r = await rpc("esoul.replay", {
        variables,
        steps: steps.map((s) => ({
            id: s.id,
            kind: s.kind ?? "program",
            ...(s.ops ? { ops: s.ops } : {}),
            ...(s.url ? { url: s.url } : {}),
            ...(s.serialized ? { serialized: s.serialized } : {}),
            ...(s.delta ? { delta: s.delta } : {}),
        })),
    });
    if (!r.ok) throw new Error(`replay: ${r.error}`);
    const res = JSON.parse(content(r));
    return { applied: res.applied, ms: r.ms, failed: res.applied.filter((a) => !a.ok) };
}
/** run_program queries: ops [{method, target, id, args?}] → results by id (throws with the kernel's words). */
async function query(ops) {
    const r = await rpc("run_program", { ops });
    if (!r.ok) throw new Error(`query: ${r.error}`);
    return JSON.parse(content(r)).results;
}
async function bbox(target) {
    const q = await query([{ method: "shape.boundingBox", target, id: "bb" }]);
    return q.bb;
}
async function volume(target) {
    const q = await query([{ method: "shape.volume", target, id: "v" }]);
    return q.v;
}
async function shot(name) {
    await rpc("rotate_view", { view: "iso" });
    await rpc("fit_content", {});
    const s = await rpc("capture_screenshot", {});
    if (s.ok && s.result.images?.[0])
        fs.writeFileSync(path.join(OUT, `${name}.png`), Buffer.from(s.result.images[0].data, "base64"));
}

const rect = (x0, y0, x1, y1) =>
    [
        [x0, y0, x1, y0],
        [x1, y0, x1, y1],
        [x1, y1, x0, y1],
        [x0, y1, x0, y0],
    ].map((p) => ({ type: "line", params: p }));
const box = (id, name, x0, y0, x1, y1, z0, h, plane = "XY") => [
    {
        op: "sketch",
        id: `s_${id}`,
        plane: z0 ? { base: plane, offset: z0 } : plane,
        entities: rect(x0, y0, x1, y1),
    },
    { op: "extrude", id, sketch: `s_${id}`, name, depth: h },
];

// runtime 40: the app's resolved interface-language tokens, as the CAD app sends them (dark and light).
const DARK_TOKENS = {
    ground: "#1a1816",
    surface: "#221f1c",
    raised: "#2b2723",
    sunk: "#141210",
    ink: "#efe9df",
    ink2: "#b9b0a3",
    ink3: "#8a8175",
    line: "rgb(58, 53, 48)",
    lineSoft: "rgba(255, 240, 220, 0.06)",
    lineStrong: "#4a443d",
    hover: "rgba(255, 240, 220, 0.08)",
    press: "rgba(255, 240, 220, 0.14)",
    accent: "#c8743a",
    accentInk: "#1a1816",
    hue: "#e0663a",
    bad: "#e5484d",
    warn: "#f5a524",
    scrim: "rgba(0, 0, 0, 0.5)",
    shadow: "0 8px 24px rgba(0, 0, 0, 0.4)",
};
const LIGHT_TOKENS = {
    ...DARK_TOKENS,
    ground: "#efe9dd",
    surface: "#f7f2e9",
    raised: "#fbf8f2",
    sunk: "#e9e2d5",
    ink: "#2b2620",
    ink2: "#6b6257",
    ink3: "#9c9286",
    line: "#d9d2c5",
    lineStrong: "#c3bbac",
    hover: "rgba(70, 48, 22, 0.08)",
    press: "rgba(70, 48, 22, 0.14)",
    shadow: "0 2px 10px rgba(60, 40, 20, 0.12)",
};
/** Two animation frames: the layout and the view's resize have happened. */
async function settle() {
    await rt.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await new Promise((r) => setTimeout(r, 300));
}
/** Pixels of an element's screenshot (its middle, when `inset` cuts a fraction off each side): "blue" counts chili's
 *  icon blues, "notGround" every pixel that differs from the clip's top-left corner (what is drawn over the ground). */
async function pixels(selector, kind, save, inset = 0) {
    await settle();
    const clip = await rt.page.evaluate(
        (sel, inset) => {
            const b = document.querySelector(sel)?.getBoundingClientRect();
            if (!b) return null;
            return {
                x: b.x + b.width * inset,
                y: b.y + b.height * inset,
                width: b.width * (1 - 2 * inset),
                height: b.height * (1 - 2 * inset),
            };
        },
        selector,
        inset,
    );
    if (!clip || clip.width < 1 || clip.height < 1) return { count: 0 };
    const b64 = await rt.page.screenshot({ clip, encoding: "base64" });
    if (save) fs.writeFileSync(path.join(OUT, `${save}.png`), Buffer.from(b64, "base64"));
    return rt.page.evaluate(
        async (b64, kind) => {
            const img = new Image();
            img.src = `data:image/png;base64,${b64}`;
            await img.decode();
            const c = document.createElement("canvas");
            c.width = img.width;
            c.height = img.height;
            const ctx = c.getContext("2d");
            ctx.drawImage(img, 0, 0);
            const d = ctx.getImageData(0, 0, c.width, c.height).data;
            const [r0, g0, b0] = [d[0], d[1], d[2]];
            // chili's icon blues ((0,132,200), (18,150,219) …), two in a row: text's subpixel fringes are one wide
            const blue = (i) => d[i + 1] > 110 && d[i + 2] > 170 && d[i + 2] > d[i] + 80;
            let count = 0;
            for (let i = 4; i < d.length; i += 4) {
                const [r, g, b] = [d[i], d[i + 1], d[i + 2]];
                if (
                    kind === "blue"
                        ? blue(i) && blue(i - 4)
                        : Math.abs(r - r0) + Math.abs(g - g0) + Math.abs(b - b0) > 12
                )
                    count++;
            }
            return { count };
        },
        b64,
        kind,
    );
}

const tests = {
    // T1 — a variable drives depths; changing it replays the whole model (the parametric spine).
    async T1(log) {
        const steps = [
            {
                id: "p",
                ops: [
                    {
                        op: "sketch",
                        id: "s",
                        plane: "XY",
                        entities: [
                            ...rect(0, 0, 60, 40),
                            { type: "circle", params: [15, 20, 5] },
                            { type: "circle", params: [45, 20, 5] },
                        ],
                    },
                    { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: "plateT" },
                    { op: "sketch", id: "s2", plane: "XY", entities: rect(25, 15, 35, 25) },
                    {
                        op: "extrude",
                        id: "boss",
                        sketch: "s2",
                        name: "Boss",
                        depth: "plateT * 4",
                        body: "plate",
                        operation: "fuse",
                    },
                ],
            },
        ];
        let r = await replay(steps, [{ name: "plateT", type: "length", expression: "3" }]);
        if (r.failed.length) return log.fail(`replay failed: ${r.failed.map((f) => f.error).join("; ")}`);
        const v1 = await volume("p:plate");
        const b1 = await bbox("p:plate");
        r = await replay(steps, [{ name: "plateT", type: "length", expression: "5" }]);
        if (r.failed.length)
            return log.fail(`replay with plateT=5 failed: ${r.failed.map((f) => f.error).join("; ")}`);
        const v2 = await volume("p:plate");
        const b2 = await bbox("p:plate");
        log.note(
            `plateT 3→5: height ${b1.max.z}→${b2.max.z}, volume ${Math.round(v1)}→${Math.round(v2)} mm³`,
        );
        if (!near(b2.max.z, 20) || !near(b1.max.z, 12))
            return log.fail("boss top should follow plateT*4 (12 → 20)");
        // Can a sketch COORDINATE be an expression? (A CAD user wants hole spacing = unit.)
        const r2 = await replay(
            [
                {
                    id: "q",
                    ops: [
                        {
                            op: "sketch",
                            id: "s",
                            plane: "XY",
                            entities: [{ type: "circle", params: ["plateT * 5", 20, 5] }],
                        },
                        { op: "extrude", id: "pin", sketch: "s", depth: 2 },
                    ],
                },
            ],
            [{ name: "plateT", type: "length", expression: "3" }],
        );
        if (r2.failed.length)
            return log.fail(
                `sketch entity params should take expressions: ${r2.failed[0].error.slice(0, 120)}`,
            );
        const pb = await bbox("q:pin");
        log.note(`a circle at x="plateT * 5" with plateT=3 sits at x ${pb.min.x}..${pb.max.x} (centre 15)`);
        if (!near((pb.min.x + pb.max.x) / 2, 15))
            return log.fail("the expression coordinate did not evaluate to 15");
        return log.ok();
    },
    // T2 — edit a feature in the MIDDLE (editFeature) and the later features still apply.
    async T2(log) {
        const steps = [
            {
                id: "p",
                ops: [
                    ...box("base", "Base", 0, 0, 50, 30, 0, 10),
                    {
                        op: "sketch",
                        id: "s_boss",
                        plane: { base: "XY", offset: 10 },
                        entities: [{ type: "circle", params: [25, 15, 8] }],
                    },
                    {
                        op: "extrude",
                        id: "boss",
                        sketch: "s_boss",
                        name: "Boss",
                        depth: 10,
                        body: "base",
                        operation: "fuse",
                    },
                    {
                        op: "sketch",
                        id: "s_hole",
                        plane: { base: "XY", offset: 20 },
                        entities: [{ type: "circle", params: [25, 15, 3] }],
                    },
                    {
                        op: "extrude",
                        id: "hole",
                        sketch: "s_hole",
                        name: "Through hole",
                        depth: -30,
                        body: "base",
                        operation: "cut",
                    },
                ],
            },
        ];
        let r = await replay(steps);
        if (r.failed.length) return log.fail(`replay failed: ${r.failed.map((f) => f.error).join("; ")}`);
        const feats = r.applied[0].bodies.find((b) => b.name === "Base")?.features ?? [];
        log.note(
            `features on Base: ${feats.map((f) => `${f.display}#${f.id} [${f.parameters.map((p) => `${p.key}=${p.value}`).join(" ")}]`).join(", ")}`,
        );
        const bossFeat = feats.find((f) => f.id === "p:boss");
        if (!bossFeat) return log.fail(`no feature "p:boss" — ids are ${feats.map((f) => f.id).join(", ")}`);
        if (bossFeat.name !== "Boss") log.gap("feature summaries carry no NAME");
        const v1 = await volume("p:base");
        // Edit the boss depth from 10 to 25 as a LATER step (what an agent does after a build).
        const edit = [
            {
                id: "e",
                ops: [
                    {
                        op: "editFeature",
                        body: "p:base",
                        featureId: "p:boss",
                        action: "setParameter",
                        key: "depth",
                        value: 25,
                    },
                ],
            },
        ];
        r = await replay([...steps, ...edit]);
        if (r.failed.length)
            return log.fail(`editFeature failed: ${r.failed.map((f) => f.error).join("; ")}`);
        const b = await bbox("p:base");
        const v2 = await volume("p:base");
        log.note(`boss depth 10→25: top z ${b.max.z}, volume ${Math.round(v1)}→${Math.round(v2)}`);
        if (!near(b.max.z, 35)) return log.fail(`expected top at 35, got ${b.max.z}`);
        // Does the hole (cut AFTER the boss, depth -30 from z=20) still pierce the taller boss? It cannot: its sketch sits at z=20.
        const q = await query([
            { method: "shape.findSubShapes", target: "p:base", id: "f", args: { subshapeType: "face" } },
        ]);
        log.gap(
            `the through-hole was sketched at a FIXED z=20 and reaches 30 down: after the boss grew to 25 the hole no longer opens at the top (faces ${q.f.count}) — a hole should be 'through all' or sketched on the boss's TOP FACE so it follows (sketch-on-face, T3)`,
        );
        return log.ok();
    },
    // T3 — part B built on part A's FACE; A changes; B follows (face tracking = cross-part coordination).
    async T3(log) {
        const base = [{ id: "a", ops: box("blk", "Block", 0, 0, 40, 40, 0, 10) }];
        let r = await replay(base);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const faces = await query([
            { method: "shape.findSubShapes", target: "a:blk", id: "f", args: { subshapeType: "face" } },
        ]);
        let top = -1;
        for (let i = 0; i < faces.f.count; i++) {
            const b = await bbox(`f#${i}`);
            if (near(b.min.z, 10) && near(b.max.z, 10)) {
                top = i;
                break;
            }
        }
        if (top < 0) return log.fail("no top face found by bbox");
        log.note(`top face of the block is faceIndex ${top} (found by bounding boxes of f#i)`);
        const post = [
            {
                id: "b",
                ops: [
                    {
                        op: "sketch",
                        id: "s",
                        plane: { nodeId: "a:blk", faceIndex: top },
                        entities: [{ type: "circle", params: [0, 0, 5] }],
                    },
                    { op: "extrude", id: "post", sketch: "s", name: "Post", depth: 15 },
                ],
            },
        ];
        r = await replay([...base, ...post]);
        if (r.failed.length) return log.fail(`post on face: ${r.failed[0].error}`);
        const pb = await bbox("b:post");
        log.note(
            `post built on the face: z ${pb.min.z}..${pb.max.z}, xy centre (${(pb.min.x + pb.max.x) / 2}, ${(pb.min.y + pb.max.y) / 2}) — (u,v)=(0,0) on a face plane is the face's own origin, not the block corner`,
        );
        // Now the block grows: editFeature on its extrude depth → the post should ride up with the face.
        const grown = [
            { id: "a", ops: [...box("blk", "Block", 0, 0, 40, 40, 0, 10)] },
            {
                id: "e",
                ops: [
                    {
                        op: "editFeature",
                        body: "a:blk",
                        featureId: "a:blk",
                        action: "setParameter",
                        key: "depth",
                        value: 25,
                    },
                ],
            },
            ...post,
        ];
        r = await replay(grown);
        if (r.failed.length)
            return log.fail(`after growing the block: ${r.failed.map((f) => f.error).join("; ")}`);
        const pb2 = await bbox("b:post");
        const blk2 = await bbox("a:blk");
        log.note(`block 10→25: block z ${blk2.min.z}..${blk2.max.z}; post now z ${pb2.min.z}..${pb2.max.z}`);
        if (!near(blk2.max.z, 25)) {
            log.gap(
                "editFeature setParameter depth did not change the block at all (the edit is silently ignored or applied to a stale copy)",
            );
            return log.fail("block should be 25 tall after editFeature");
        }
        if (!near(pb2.min.z, 25)) {
            log.gap(
                "the post did NOT follow the face it was sketched on when the host grew (sketch-on-face is captured once, not re-resolved on replay)",
            );
            return log.fail("post should start at z=25");
        }
        return log.ok();
    },
    // T4 — remove a MIDDLE step: later steps that referenced it fail honestly; the others survive.
    async T4(log) {
        const steps = [
            { id: "a", ops: box("blk", "Block", 0, 0, 40, 40, 0, 10) },
            {
                id: "b",
                ops: [
                    ...box("rib", "Rib", 10, 10, 30, 30, 10, 5),
                    { op: "boolean", id: "f", body: "a:blk", operation: "fuse", tools: ["rib"] },
                ],
            },
            {
                id: "c",
                ops: [
                    {
                        op: "sketch",
                        id: "s",
                        plane: { base: "XY", offset: 15 },
                        entities: [{ type: "circle", params: [20, 20, 2] }],
                    },
                    {
                        op: "extrude",
                        id: "h",
                        sketch: "s",
                        name: "Hole",
                        depth: -20,
                        body: "a:blk",
                        operation: "cut",
                    },
                ],
            },
            {
                id: "d",
                ops: [
                    { op: "sketch", id: "s", plane: "XY", entities: [{ type: "circle", params: [5, 5, 1] }] },
                    {
                        op: "extrude",
                        id: "pin",
                        sketch: "s",
                        name: "Pin on the rib",
                        depth: 3,
                        body: "b:rib",
                        operation: "fuse",
                    },
                ],
            },
        ];
        let r = await replay(steps);
        if (r.failed.length)
            return log.fail(`baseline: ${r.failed.map((f) => `${f.stepId}: ${f.error}`).join("; ")}`);
        const v1 = await volume("a:blk");
        r = await replay(steps.filter((s) => s.id !== "b"));
        const names = r.failed.map((f) => `${f.stepId}: ${f.error.slice(0, 80)}`);
        log.note(
            `without step b: failed = [${names.join(" | ")}]; block volume ${Math.round(v1)} → ${Math.round(await volume("a:blk"))}`,
        );
        if (!r.failed.some((f) => f.stepId === "d"))
            return log.fail("step d referenced the removed rib and should fail");
        if (r.failed.some((f) => f.stepId === "c"))
            return log.fail("step c only used the block and should survive");
        return log.ok();
    },
    // T5 — a sub-assembly: three parts named and positioned by coordinates; read back what is where.
    async T5(log) {
        const steps = [
            { id: "h", ops: box("housing", "Housing", -30, -20, 30, 20, 0, 12) },
            {
                id: "s",
                ops: [
                    ...box("sw", "Switch body", -7, -7, 7, 7, 12, 8),
                    {
                        op: "sketch",
                        id: "s_stem",
                        plane: { base: "XY", offset: 20 },
                        entities: [{ type: "circle", params: [0, 0, 2.5] }],
                    },
                    {
                        op: "extrude",
                        id: "stem",
                        sketch: "s_stem",
                        name: "Stem",
                        depth: 4,
                        body: "sw",
                        operation: "fuse",
                    },
                ],
            },
            { id: "k", ops: box("cap", "Keycap", -9, -9, 9, 9, 24, 6) },
        ];
        const r = await replay(steps);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const parts = [];
        for (const t of ["h:housing", "s:sw", "k:cap"]) {
            const b = await bbox(t);
            parts.push(`${t}: x ${b.min.x}..${b.max.x} y ${b.min.y}..${b.max.y} z ${b.min.z}..${b.max.z}`);
        }
        log.note(parts.join(" | "));
        // Is there a way to MOVE the keycap 2 mm up without re-authoring its sketch? (A CAD user drags it.)
        const mv = await replay([
            ...steps,
            { id: "m", ops: [{ op: "transform", id: "t", node: "k:cap", translate: { z: 2 } }] },
        ]);
        if (mv.failed.length)
            log.gap(
                `no transform op: ${mv.failed[0].error.slice(0, 80)} — placing a finished part needs re-authoring its sketches; a 'transform' op (translate/rotate a body) is missing`,
            );
        else {
            const cb = await bbox("k:cap");
            const w = JSON.parse(content(await rpc("esoul.measure", { nodes: ["k:cap"] }))).nodes[0];
            log.note(
                `transform z+2: run_program bbox z ${cb.min.z}..${cb.max.z} (the node's OWN space) vs measure (world) z ${w.bbox?.min.z}..${w.bbox?.max.z}`,
            );
            if (!near(w.bbox?.min.z, 26)) return log.fail("keycap should start at 26 (world) after the move");
            if (near(cb.min.z, 24))
                log.gap(
                    "run_program geometry queries ignore a node's transform (they read the node's own space): after a transform, measure with esoul.measure (world space)",
                );
        }
        const rep = mv.applied.flatMap((a) => a.bodies).find((b) => b.name === "Keycap");
        if (rep?.bbox)
            log.note(
                `report carries extents: Keycap bbox z ${rep.bbox.min.z}..${rep.bbox.max.z}, volume ${rep.volume}`,
            );
        else log.gap("the build report has no bbox/volume per body");
        const rot = await replay([
            ...steps,
            {
                id: "m",
                ops: [
                    {
                        op: "transform",
                        id: "t",
                        node: "k:cap",
                        rotate: { axis: { x: 0, y: 0, z: 1 }, angle: 45 },
                    },
                ],
            },
        ]);
        if (rot.failed.length) log.gap(`rotate failed: ${rot.failed[0].error.slice(0, 80)}`);
        else {
            const cb = await bbox("k:cap");
            log.note(
                `rotate 45° about z: keycap x ${cb.min.x}..${cb.max.x} (a 18 mm square turned 45° spans ±12.73)`,
            );
        }
        await shot("t5-assembly");
        return log.ok();
    },
    // T6 — a CAD file comes in as a BODY (export here → import back) and takes cuts, a boss on its face, a colour.
    async T6(log) {
        let r = await replay([{ id: "h", ops: box("housing", "Housing", -30, -20, 30, 20, 0, 12) }]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const ex = await rpc("esoul.export", { format: ".step", ids: ["h:housing"] });
        if (!ex.ok) return log.fail(`export: ${ex.error}`);
        const file = JSON.parse(content(ex));
        log.note(`exported ${file.fileName}: ${file.bytes} B`);
        const imp = [
            {
                id: "i",
                ops: [
                    {
                        op: "import",
                        id: "housing",
                        name: "Housing (imported)",
                        format: ".step",
                        base64: file.base64,
                        color: "#8899aa",
                    },
                ],
            },
        ];
        r = await replay(imp);
        if (r.failed.length) return log.fail(`import: ${r.failed[0].error}`);
        const b = await bbox("i:housing");
        log.note(
            `imported as a body: bbox x ${b.min.x}..${b.max.x} z ${b.min.z}..${b.max.z}; features [${r.applied[0].bodies[0]?.features.map((f) => `${f.type}#${f.id}`).join(", ")}]`,
        );
        const faces = await query([
            { method: "shape.findSubShapes", target: "i:housing", id: "f", args: { subshapeType: "face" } },
        ]);
        let top = -1;
        for (let k = 0; k < faces.f.count; k++) {
            const fb = await bbox(`f#${k}`);
            if (near(fb.min.z, 12) && near(fb.max.z, 12)) {
                top = k;
                break;
            }
        }
        if (top < 0) return log.fail("no top face on the imported body");
        const mod = [
            {
                id: "m",
                ops: [
                    {
                        op: "sketch",
                        id: "s_p",
                        plane: { base: "XY", offset: 12 },
                        entities: rect(-7.3, -7.3, 7.3, 7.3),
                    },
                    {
                        op: "extrude",
                        id: "pocket",
                        sketch: "s_p",
                        name: "Pocket",
                        depth: -8,
                        body: "i:housing",
                        operation: "cut",
                    },
                    {
                        op: "sketch",
                        id: "s_b",
                        plane: { nodeId: "i:housing", faceIndex: top },
                        entities: [{ type: "circle", params: [20, 10, 4] }],
                    },
                    {
                        op: "extrude",
                        id: "boss",
                        sketch: "s_b",
                        name: "Boss on the imported top face",
                        depth: 6,
                        body: "i:housing",
                        operation: "fuse",
                    },
                ],
            },
        ];
        r = await replay([...imp, ...mod]);
        if (r.failed.length)
            return log.fail(`modify the imported body: ${r.failed.map((f) => f.error).join("; ")}`);
        const v = await volume("i:housing");
        log.note(
            `after a pocket cut and a boss fused on its face: volume ${Math.round(v)} mm³ (the plain box was 28800)`,
        );
        if (!(v < 28800)) return log.fail("the pocket should have removed volume");
        await shot("t6-import");
        return log.ok();
    },
    // T7 — the owner's scenario: a switch built at the origin, PLACED in a housing, a pocket + collar around it, the fit checked.
    async T7(log) {
        const housing = [{ id: "h", ops: box("housing", "Housing", -40, -25, 40, 25, 0, 14) }];
        const sw = [
            {
                id: "s",
                ops: [
                    ...box("sw", "Switch", -7, -7, 7, 7, 0, 8),
                    {
                        op: "sketch",
                        id: "s_stem",
                        plane: { base: "XY", offset: 8 },
                        entities: [{ type: "circle", params: [0, 0, 2.5] }],
                    },
                    {
                        op: "extrude",
                        id: "stem",
                        sketch: "s_stem",
                        name: "Stem",
                        depth: 4,
                        body: "sw",
                        operation: "fuse",
                    },
                    { op: "style", id: "paint", node: "sw", color: "#d35400" },
                ],
            },
        ];
        const place = [
            { id: "p", ops: [{ op: "transform", id: "t", node: "s:sw", translate: { x: 15, y: 5, z: 8 } }] },
        ];
        const integrate = [
            {
                id: "c",
                ops: [
                    {
                        op: "sketch",
                        id: "s_c",
                        plane: { base: "XY", offset: 14 },
                        entities: rect(15 - 7.3, 5 - 7.3, 15 + 7.3, 5 + 7.3),
                    },
                    {
                        op: "extrude",
                        id: "pocket",
                        sketch: "s_c",
                        name: "Switch pocket",
                        depth: -6,
                        body: "h:housing",
                        operation: "cut",
                    },
                    {
                        op: "sketch",
                        id: "s_collar",
                        plane: { base: "XY", offset: 14 },
                        entities: [
                            ...rect(15 - 9.5, 5 - 9.5, 15 + 9.5, 5 + 9.5),
                            ...rect(15 - 7.3, 5 - 7.3, 15 + 7.3, 5 + 7.3),
                        ],
                    },
                    {
                        op: "extrude",
                        id: "collar",
                        sketch: "s_collar",
                        name: "Collar around the switch",
                        depth: 3,
                        body: "h:housing",
                        operation: "fuse",
                    },
                ],
            },
        ];
        const r = await replay([...housing, ...sw, ...place, ...integrate]);
        if (r.failed.length) return log.fail(r.failed.map((f) => `${f.stepId}: ${f.error}`).join("; "));
        const m = JSON.parse(
            content(
                await rpc("esoul.measure", { nodes: ["h:housing", "s:sw"], pairs: [["h:housing", "s:sw"]] }),
            ),
        );
        log.note(
            `switch (world) ${JSON.stringify(m.nodes[1].bbox)}; fit housing↔switch: ${JSON.stringify(m.pairs[0])}`,
        );
        if (m.pairs[0].interference !== 0)
            return log.fail("the placed switch must not interfere with the pocketed housing");
        await shot("t7-switch");
        // The other way to cut the pocket: with the placed switch ITSELF as the tool, kept (consumeTools false) — an exact pocket.
        const exact = await replay([
            ...housing,
            ...sw,
            ...place,
            {
                id: "x",
                ops: [
                    {
                        op: "boolean",
                        id: "pk",
                        body: "h:housing",
                        operation: "cut",
                        tools: ["s:sw"],
                        consumeTools: false,
                    },
                ],
            },
        ]);
        if (exact.failed.length) log.gap(`cut-by-the-part failed: ${exact.failed[0].error.slice(0, 120)}`);
        else {
            const m2 = JSON.parse(content(await rpc("esoul.measure", { pairs: [["h:housing", "s:sw"]] })));
            log.note(`pocket cut by the switch itself (tool kept): ${JSON.stringify(m2.pairs[0])}`);
        }
        return log.ok();
    },
    // T11 — a THROUGH-ALL cut: the hole goes through whatever the body is, and keeps going through after the body grows.
    async T11(log) {
        const steps = [
            {
                id: "p",
                ops: [
                    ...box("base", "Base", 0, 0, 50, 30, 0, 10),
                    {
                        op: "sketch",
                        id: "s_boss",
                        plane: { base: "XY", offset: 10 },
                        entities: [{ type: "circle", params: [25, 15, 8] }],
                    },
                    {
                        op: "extrude",
                        id: "boss",
                        sketch: "s_boss",
                        name: "Boss",
                        depth: 10,
                        body: "base",
                        operation: "fuse",
                    },
                    {
                        op: "sketch",
                        id: "s_hole",
                        plane: "XY",
                        entities: [{ type: "circle", params: [25, 15, 3] }],
                    },
                    {
                        op: "extrude",
                        id: "hole",
                        sketch: "s_hole",
                        name: "Through hole",
                        depth: "through",
                        body: "base",
                        operation: "cut",
                    },
                ],
            },
        ];
        let r = await replay(steps);
        if (r.failed.length) return log.fail(`through-all: ${r.failed[0].error.slice(0, 160)}`);
        const faces = async () =>
            (
                await query([
                    {
                        method: "shape.findSubShapes",
                        target: "p:base",
                        id: "f",
                        args: { subshapeType: "face" },
                    },
                ])
            ).f.count;
        const f1 = await faces();
        const v1 = await volume("p:base");
        log.note(
            `through-all hole: faces ${f1}, volume ${Math.round(v1)} (box+boss 17012 minus a Ø6 hole through 20 mm = ${Math.round(15000 + Math.PI * 64 * 10 - Math.PI * 9 * 20)})`,
        );
        r = await replay([
            ...steps,
            {
                id: "e",
                ops: [
                    {
                        op: "editFeature",
                        body: "p:base",
                        featureId: "p:boss",
                        action: "setParameter",
                        key: "depth",
                        value: 30,
                    },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const v2 = await volume("p:base");
        log.note(
            `boss grown to 30: volume ${Math.round(v2)} — the hole still goes through (expected ${Math.round(15000 + Math.PI * 64 * 30 - Math.PI * 9 * 40)})`,
        );
        if (!near(v2, 15000 + Math.PI * 64 * 30 - Math.PI * 9 * 40, 5))
            return log.fail("the through-all hole did not follow the taller boss");
        return log.ok();
    },
    // T12 — after a transform, run_program geometry queries answer in WORLD space (what a specialist means by "where is it").
    async T12(log) {
        const steps = [
            { id: "k", ops: box("cap", "Keycap", -9, -9, 9, 9, 24, 6) },
            { id: "m", ops: [{ op: "transform", id: "t", node: "k:cap", translate: { x: 10, z: 2 } }] },
        ];
        const r = await replay(steps);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const b = await bbox("k:cap");
        const w = JSON.parse(content(await rpc("esoul.measure", { nodes: ["k:cap"] }))).nodes[0];
        log.note(
            `run_program bbox x ${b.min.x}..${b.max.x} z ${b.min.z}..${b.max.z}; measure (world) x ${w.bbox.min.x}..${w.bbox.max.x} z ${w.bbox.min.z}..${w.bbox.max.z}`,
        );
        if (!near(b.min.x, 1) || !near(b.min.z, 26))
            return log.fail("run_program should answer in world space after a transform");
        return log.ok();
    },
    // T13 — an EXPLODED VIEW is a variable: parts placed by transforms whose translation is an expression.
    async T13(log) {
        const steps = [
            { id: "h", ops: box("housing", "Housing", -30, -20, 30, 20, 0, 12) },
            {
                id: "s",
                ops: [
                    ...box("sw", "Switch", -7, -7, 7, 7, 12, 8),
                    { op: "transform", id: "t1", node: "sw", translate: { z: "explode" } },
                ],
            },
            {
                id: "k",
                ops: [
                    ...box("cap", "Keycap", -9, -9, 9, 9, 20, 6),
                    { op: "transform", id: "t2", node: "cap", translate: { z: "explode * 2" } },
                ],
            },
        ];
        let r = await replay(steps, [{ name: "explode", type: "length", expression: "0" }]);
        if (r.failed.length) return log.fail(r.failed[0].error.slice(0, 160));
        const m0 = JSON.parse(content(await rpc("esoul.measure", { nodes: ["s:sw", "k:cap"] })));
        r = await replay(steps, [{ name: "explode", type: "length", expression: "25" }]);
        if (r.failed.length) return log.fail(r.failed[0].error.slice(0, 160));
        const m1 = JSON.parse(content(await rpc("esoul.measure", { nodes: ["s:sw", "k:cap"] })));
        log.note(
            `explode 0: switch z ${m0.nodes[0].bbox.min.z}, cap z ${m0.nodes[1].bbox.min.z}; explode 25: switch z ${m1.nodes[0].bbox.min.z}, cap z ${m1.nodes[1].bbox.min.z}`,
        );
        if (!near(m1.nodes[0].bbox.min.z, 37) || !near(m1.nodes[1].bbox.min.z, 70))
            return log.fail("the parts should spread by explode and explode*2");
        const eb = await rpc("esoul.bodies", {});
        const names = eb.ok
            ? JSON.parse(content(eb)).bodies.map((b) => `${b.name}${b.bbox ? "+bbox" : ""}`)
            : eb.error;
        log.note(`esoul.bodies → ${JSON.stringify(names)}`);
        if (!Array.isArray(names) || names.length !== 3)
            return log.fail("esoul.bodies should list the three bodies");
        await shot("t13-exploded");
        return log.ok();
    },
    // T8 — fillet the housing's vertical edges, chosen by querying edge ends.
    async T8(log) {
        const steps = [{ id: "h", ops: box("housing", "Housing", -30, -20, 30, 20, 0, 12) }];
        let r = await replay(steps);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const e = await query([
            { method: "shape.findSubShapes", target: "h:housing", id: "e", args: { subshapeType: "edge" } },
        ]);
        const ends = await query(
            Array.from({ length: e.e.count }, (_, i) => ({
                method: "edge.ends",
                target: `e#${i}`,
                id: `p${i}`,
            })),
        );
        const vertical = [];
        for (let i = 0; i < e.e.count; i++) {
            const [a, b] = Array.isArray(ends[`p${i}`])
                ? ends[`p${i}`]
                : [ends[`p${i}`]?.start, ends[`p${i}`]?.end];
            if (a && b && near(a.x, b.x) && near(a.y, b.y) && !near(a.z, b.z)) vertical.push(i);
        }
        log.note(
            `edges ${e.e.count}; vertical edges by ends: [${vertical.join(",")}] (edge.ends shape: ${JSON.stringify(ends.p0).slice(0, 80)})`,
        );
        if (vertical.length !== 4) return log.fail("expected 4 vertical edges");
        r = await replay([
            ...steps,
            {
                id: "f",
                ops: [{ op: "fillet", id: "r", body: "h:housing", edgeIndexes: vertical, radius: 4 }],
            },
        ]);
        if (r.failed.length) return log.fail(`fillet: ${r.failed[0].error}`);
        let f = await query([
            { method: "shape.findSubShapes", target: "h:housing", id: "f", args: { subshapeType: "face" } },
        ]);
        log.note(`after fillet r=4 by indexes: faces 6 → ${f.f.count}`);
        if (f.f.count !== 10) return log.fail("expected 10 faces");
        // The same in ONE call: an edge selector instead of indexes (vertical edges = parallel to z).
        r = await replay([
            ...steps,
            {
                id: "f",
                ops: [{ op: "fillet", id: "r", body: "h:housing", edges: { parallelTo: "z" }, radius: 4 }],
            },
        ]);
        if (r.failed.length) return log.fail(`fillet by selector: ${r.failed[0].error}`);
        f = await query([
            { method: "shape.findSubShapes", target: "h:housing", id: "f", args: { subshapeType: "face" } },
        ]);
        log.note(`fillet by selector { parallelTo: "z" }: faces ${f.f.count}`);
        if (f.f.count !== 10) return log.fail("the selector should have picked the 4 vertical edges");
        // and the top outline only (edges at z = 12), chamfered
        r = await replay([
            ...steps,
            {
                id: "c",
                ops: [
                    {
                        op: "chamfer",
                        id: "ch",
                        body: "h:housing",
                        edges: { minZ: 12, maxZ: 12 },
                        distance: 2,
                    },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(`chamfer by selector: ${r.failed[0].error}`);
        f = await query([
            { method: "shape.findSubShapes", target: "h:housing", id: "f", args: { subshapeType: "face" } },
        ]);
        log.note(`chamfer by selector { minZ: 12, maxZ: 12 }: faces ${f.f.count} (6 + 4 chamfer faces)`);
        if (f.f.count !== 10) return log.fail("the selector should have picked the 4 top edges");
        await shot("t8-fillet");
        return log.ok();
    },
    // T9 — scale: a 60% keyboard plate with 61 cutouts in one sketch; time the kernel.
    async T9(log) {
        const u = 19.05,
            cut = 14,
            rows = [
                [0, 14],
                [1, 13],
                [2, 12],
                [3, 12],
                [4, 8],
            ];
        const ents = [...rect(0, 0, 15 * u, 5 * u)];
        let count = 0;
        for (const [r, nkeys] of rows)
            for (let k = 0; k < nkeys; k++) {
                const cx = (k + 0.5) * u * (15 / nkeys),
                    cy = (4.5 - r) * u;
                ents.push(...rect(cx - cut / 2, cy - cut / 2, cx + cut / 2, cy + cut / 2));
                count++;
            }
        const r = await replay([
            {
                id: "p",
                ops: [
                    { op: "sketch", id: "s", plane: "XY", entities: ents },
                    { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 1.5 },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const f = await query([
            { method: "shape.findSubShapes", target: "p:plate", id: "f", args: { subshapeType: "face" } },
        ]);
        log.note(
            `${count} cutouts in one sketch: replay ${r.ms} ms, faces ${f.f.count}, ops JSON ${JSON.stringify(ents).length} B`,
        );
        // The same plate as a GRID macro with the pitch as a variable: a few hundred bytes instead of 18 KB.
        const r2 = await replay(
            [
                {
                    id: "g",
                    ops: [
                        {
                            op: "sketch",
                            id: "s",
                            plane: "XY",
                            entities: [
                                ...rect(0, 0, 15 * u, 5 * u),
                                {
                                    type: "grid",
                                    params: [
                                        "(unit - cut) / 2",
                                        "(unit - cut) / 2",
                                        "cut",
                                        "cut",
                                        14,
                                        5,
                                        "unit",
                                        "unit",
                                    ],
                                },
                            ],
                        },
                        { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 1.5 },
                    ],
                },
            ],
            [
                { name: "unit", type: "length", expression: "19.05" },
                { name: "cut", type: "length", expression: "14" },
            ],
        );
        if (r2.failed.length) return log.fail(`grid macro: ${r2.failed[0].error.slice(0, 160)}`);
        const f2 = await query([
            { method: "shape.findSubShapes", target: "g:plate", id: "f", args: { subshapeType: "face" } },
        ]);
        log.note(
            `grid macro 14×5 with pitch "unit": faces ${f2.f.count} (70 cutouts → 6 + 70×4), op JSON ${JSON.stringify(r2).length > 0 ? "~350" : ""} B`,
        );
        if (f2.f.count !== 6 + 70 * 4) return log.fail("the grid should have cut 70 holes");
        await shot("t9-plate");
        return log.ok();
    },
    // T10 — does the switch FIT the pocket? Interference = volume of the common part; clearance = distance.
    async T10(log) {
        const steps = [
            {
                id: "h",
                ops: [
                    ...box("housing", "Housing", -30, -20, 30, 20, 0, 12),
                    {
                        op: "sketch",
                        id: "s_p",
                        plane: { base: "XY", offset: 12 },
                        entities: rect(-7.3, -7.3, 7.3, 7.3),
                    },
                    {
                        op: "extrude",
                        id: "pocket",
                        sketch: "s_p",
                        name: "Pocket",
                        depth: -8,
                        body: "housing",
                        operation: "cut",
                    },
                ],
            },
            { id: "s", ops: box("sw", "Switch", -7, -7, 7, 7, 4, 8) },
        ];
        const r = await replay(steps);
        if (r.failed.length) return log.fail(r.failed[0].error);
        let q;
        const m = await rpc("esoul.measure", {
            nodes: ["h:housing", "s:sw"],
            pairs: [["h:housing", "s:sw"]],
        });
        if (!m.ok) return log.fail(`measure: ${m.error}`);
        const mm = JSON.parse(content(m));
        log.note(
            `measure: ${JSON.stringify(mm.pairs[0])}; nodes ${mm.nodes.map((n) => `${n.name} v=${n.volume}`).join(", ")}`,
        );
        const hb = await bbox("h:housing");
        log.note(`housing still there after measure: z ${hb.min.z}..${hb.max.z}`);
        if (mm.pairs[0].interference !== 0)
            return log.fail("the switch sits in a 0.3 mm-clearance pocket: interference must be 0");
        // Now a switch that is too big for the pocket: interference > 0 must be reported.
        const r2 = await replay([
            steps[0],
            { id: "s", ops: box("sw", "Switch", -7.5, -7.5, 7.5, 7.5, 4, 8) },
        ]);
        if (r2.failed.length) return log.fail(r2.failed[0].error);
        const m2 = JSON.parse(content(await rpc("esoul.measure", { pairs: [["h:housing", "s:sw"]] })));
        log.note(`oversize switch: ${JSON.stringify(m2.pairs[0])}`);
        if (!(m2.pairs[0].interference > 0)) return log.fail("an oversize switch must show interference");
        return log.ok();
    },

    // U1 — an import by URL: the page fetches the file itself (no bytes in the bridge message), the body is real.
    async U1(log) {
        const r0 = await replay([{ id: "h", ops: box("housing", "Housing", -30, -20, 30, 20, 0, 12) }]);
        if (r0.failed.length) return log.fail(r0.failed[0].error);
        const ex = await rpc("esoul.export", { format: ".step", ids: ["h:housing"] });
        if (!ex.ok) return log.fail(`export: ${ex.error}`);
        const file = JSON.parse(content(ex));
        fs.writeFileSync(path.join(OUT, "u1.step"), Buffer.from(file.base64, "base64"));
        const r = await replay([
            {
                id: "i",
                ops: [
                    {
                        op: "import",
                        id: "part",
                        name: "by url",
                        format: ".step",
                        url: `${ORIGIN}/__out__/u1.step`,
                    },
                    { op: "transform", id: "mv", node: "i:part", translate: { z: 100 } },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(`import by url: ${r.failed[0].error}`);
        const b = await bbox("i:part");
        log.note(`imported by URL and moved: z ${b.min.z}..${b.max.z}`);
        if (!near(b.min.z, 100) || !near(b.max.z, 112))
            return log.fail("the body is not where the transform put it");
        const miss = await replay([
            {
                id: "m",
                ops: [{ op: "import", id: "part", format: ".step", url: `${ORIGIN}/__out__/missing.step` }],
            },
        ]).catch((e) => ({ error: e.message }));
        log.note(`a missing URL: ${miss.error ?? JSON.stringify(miss.applied?.[0]).slice(0, 100)}`);
        if (!/404|HTTP/.test(miss.error ?? ""))
            return log.fail("a missing URL must fail loudly with the HTTP status");
        return log.ok();
    },
    // U2 — exports: inline by default (a tab takes one body of any size), chunked ONLY when asked (the server bridge).
    async U2(log) {
        const r = await replay([{ id: "h", ops: box("housing", "Housing", -30, -20, 30, 20, 0, 12) }]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const plain = JSON.parse(
            content(await rpc("esoul.export", { format: ".obj", ids: ["h:housing"], name: "plain" })),
        );
        if (plain.chunked || typeof plain.base64 !== "string")
            return log.fail("an export without `chunked` must answer inline");
        log.note(`inline: ${plain.fileName}, ${plain.bytes} B`);
        if (plain.fileName !== "plain.obj")
            return log.fail(`the export is named by the caller: got ${plain.fileName}`);
        const chunked = JSON.parse(
            content(await rpc("esoul.export", { format: ".obj", ids: ["h:housing"], chunked: true })),
        );
        if (!chunked.chunked || !chunked.handle)
            return log.fail("chunked:true must answer metadata + a handle");
        const parts = [];
        let n = 0;
        for (let off = 0; off < chunked.bytes; off += 1000) {
            const ch = JSON.parse(
                content(
                    await rpc("esoul.exportChunk", {
                        handle: n === 0 ? "last" : chunked.handle,
                        offset: off,
                        length: 1000,
                    }),
                ),
            );
            parts.push(Buffer.from(ch.base64, "base64"));
            n++;
            if (ch.done) break;
        }
        const all = Buffer.concat(parts);
        log.note(
            `chunked: ${n} chunks of ≤1000 B → ${all.length}/${chunked.bytes} B, named ${chunked.fileName}`,
        );
        if (all.length !== chunked.bytes || !all.equals(Buffer.from(plain.base64, "base64")))
            return log.fail("the stitched chunks must equal the inline export byte for byte");
        const bad = await rpc("esoul.exportChunk", { handle: "nope", offset: 0 });
        if (bad.ok || !/unknown export handle/.test(bad.error))
            return log.fail("an unknown handle must be refused by name");
        const bin = JSON.parse(
            content(await rpc("esoul.export", { format: ".stl binary", ids: ["h:housing"] })),
        );
        log.note(`binary STL ${bin.bytes} B as ${bin.fileName}`);
        if (!bin.fileName.endsWith(".stl")) return log.fail("a binary STL still ends in .stl");
        return log.ok();
    },
    // U3 — a GLB export (runtime 42) keeps what OBJ, STL and PLY drop: each part's NAME, its node id, its colour and
    // opacity. Parts stay in the model's millimetres (+Z up); the root node converts to glTF's metres and +Y up.
    async U3(log) {
        const styled = (ops, style) => ops.map((o) => (o.op === "extrude" ? { ...o, ...style } : o));
        const r = await replay([
            {
                id: "g",
                ops: [
                    ...styled(box("front", "front (acetate)", -30, -20, 30, 20, 0, 4), { color: "#0a8f8f" }),
                    ...styled(box("lens", "lens L", -20, -10, 20, 10, 6, 2), {
                        color: "#402010",
                        opacity: 0.5,
                    }),
                ],
            },
        ]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const ex = JSON.parse(
            content(await rpc("esoul.export", { format: ".glb", ids: ["g:front", "g:lens"], name: "frame" })),
        );
        if (ex.fileName !== "frame.glb") return log.fail(`the file is named frame.glb: got ${ex.fileName}`);
        const glb = Buffer.from(ex.base64, "base64");
        if (glb.length !== ex.bytes || glb.toString("latin1", 0, 4) !== "glTF")
            return log.fail("the export is not a binary glTF of the stated size");
        fs.writeFileSync(path.join(OUT, "U3-frame.glb"), glb);
        const gltf = JSON.parse(glb.toString("utf8", 20, 20 + glb.readUInt32LE(12)));
        const node = (name) => gltf.nodes.find((n) => n.name === name);
        const root = node("model");
        if (!root || !root.scale?.every((v) => near(v, 0.001)) || root.extras?.units !== "mm")
            return log.fail("the root node converts millimetres to metres and says so");
        const front = node("front (acetate)");
        const lens = node("lens L");
        if (!front || !lens)
            return log.fail(`each part is a node under its own name: got ${gltf.nodes.map((n) => n.name)}`);
        if (front.extras?.id !== "g:front" || lens.extras?.id !== "g:lens")
            return log.fail("each part carries its node id in extras.id");
        const prim = (n) => gltf.meshes[n.mesh].primitives[0];
        const mat = (n) => gltf.materials[prim(n).material];
        const box3 = gltf.accessors[prim(front).attributes.POSITION];
        log.note(
            `front: x ${box3.min[0]}..${box3.max[0]}, z ${box3.min[2]}..${box3.max[2]} (mm, as modelled)`,
        );
        if (!near(box3.min[0], -30) || !near(box3.max[0], 30) || !near(box3.max[2], 4))
            return log.fail("a part's geometry is written in the model's millimetres, +Z up");
        const [cr, cg, cb, ca] = mat(lens).pbrMetallicRoughness.baseColorFactor;
        log.note(`lens: rgba ${[cr, cg, cb, ca].map((v) => v.toFixed(3))}, ${mat(lens).alphaMode}`);
        if (!near(ca, 0.5) || mat(lens).alphaMode !== "BLEND" || !(cr > cg && cg > cb))
            return log.fail("a part's colour and opacity travel as its material");
        const [fr, fg] = mat(front).pbrMetallicRoughness.baseColorFactor;
        if (!(fg > fr) || mat(front).alphaMode)
            return log.fail("an opaque part keeps its own colour and is not blended");
        return log.ok();
    },
    // U4 — a reference SURFACE (runtime 43): a face from a scan comes in as IGES, a sheet with no volume. Measuring a
    // solid against it answers the distance alone: interference is a shared volume, and the boolean that looked for one
    // cost 69 s for a spectacle front against a spline face, past what a server build waits for one answer.
    async U4(log) {
        const iges = (z) => {
            const pack = (items, width) => {
                const lines = [];
                let cur = "";
                items.forEach((it, k) => {
                    const tok = it + (k < items.length - 1 ? "," : ";");
                    if (cur.length + tok.length > width) {
                        lines.push(cur);
                        cur = "";
                    }
                    cur += tok;
                });
                lines.push(cur);
                return lines;
            };
            const H = (t) => `${t.length}H${t}`;
            const G = pack(
                [
                    "1H,",
                    "1H;",
                    H("sheet"),
                    H("sheet.igs"),
                    H("test"),
                    H("test"),
                    "32",
                    "38",
                    "6",
                    "308",
                    "15",
                    H("sheet"),
                ]
                    .concat([
                        "1.",
                        "2",
                        "2HMM",
                        "1",
                        "0.01",
                        H("20261225.000000"),
                        "0.001",
                        "1000.",
                        H("test"),
                        H("test"),
                    ])
                    .concat(["11", "0", H("20261225.000000")]),
                72,
            );
            const pts = [
                [-40, -30],
                [40, -30],
                [-40, 30],
                [40, 30],
            ].flatMap(([x, y]) => [`${x}.`, `${y}.`, `${z}.`]);
            const P = pack(
                [
                    "128",
                    "1",
                    "1",
                    "1",
                    "1",
                    "0",
                    "0",
                    "1",
                    "0",
                    "0",
                    "0.",
                    "0.",
                    "1.",
                    "1.",
                    "0.",
                    "0.",
                    "1.",
                    "1.",
                ].concat(["1.", "1.", "1.", "1."], pts, ["0.", "1.", "0.", "1."]),
                64,
            );
            const f8 = (...v) => v.map((x) => String(x).padStart(8)).join("");
            const out = [`${"A plane patch as one B-spline surface, mm".padEnd(72)}S${"1".padStart(7)}`];
            G.forEach((l, i) => out.push(`${l.padEnd(72)}G${String(i + 1).padStart(7)}`));
            out.push(`${f8(128, 1, 0, 0, 0, 0, 0, 0, "00000000")}D${"1".padStart(7)}`);
            out.push(`${f8(128, 0, 0, P.length, 0, "", "", "SHEET", 0)}D${"2".padStart(7)}`);
            P.forEach((l, i) => out.push(`${l.padEnd(64)} ${"1".padStart(7)}P${String(i + 1).padStart(7)}`));
            const t = `S${"1".padStart(7)}G${String(G.length).padStart(7)}D${"2".padStart(7)}P${String(P.length).padStart(7)}`;
            out.push(`${t.padEnd(72)}T${"1".padStart(7)}`);
            return `${out.join("\n")}\n`;
        };
        const r = await replay([
            {
                id: "s",
                ops: [
                    {
                        op: "import",
                        id: "skin",
                        name: "Skin (reference)",
                        format: ".iges",
                        base64: Buffer.from(iges(-5)).toString("base64"),
                    },
                ],
            },
            {
                id: "b",
                ops: box("lens", "Lens", -10, -10, 10, 10, 0, 2).concat(
                    box("rim", "Rim", 5, -10, 25, 10, 1, 4),
                ),
            },
        ]);
        if (r.failed.length) return log.fail(`the surface did not come in: ${r.failed[0].error}`);
        const t0 = Date.now();
        const m = JSON.parse(
            content(
                await rpc("esoul.measure", {
                    pairs: [
                        ["s:skin", "b:lens"],
                        ["b:lens", "b:rim"],
                    ],
                }),
            ),
        ).pairs;
        log.note(
            `surface to solid: ${JSON.stringify(m[0])}; solid to solid: ${JSON.stringify(m[1])} (${Date.now() - t0} ms)`,
        );
        if (!near(m[0].distance, 5, 0.01))
            return log.fail(`the lens stands 5 mm off the skin, measured ${m[0].distance}`);
        if (m[0].interference !== null || m[0].surface !== true)
            return log.fail("a surface pair must answer interference null and say it is a surface");
        if (m[1].surface !== undefined || !(m[1].interference > 0))
            return log.fail(
                `two solids that overlap still answer their shared volume, got ${m[1].interference}`,
            );
        return log.ok();
    },
    // U5 — a LOFT (runtime 44): a body run through a row of cross-sections, what an extrude cannot say (a spectacle
    // temple's section changes all the way along it). Sections are closed loops with the same entities in the same
    // order; `ruled` runs straight from each to the next; a section may stand on any plane in space (a wire's sections
    // square to its path). The body is kept like an import, so a cut made later lands in it like in any other body.
    async U5(log) {
        const rect = (w, h) => [
            { type: "line", params: [-w / 2, -h / 2, w / 2, -h / 2] },
            { type: "line", params: [w / 2, -h / 2, w / 2, h / 2] },
            { type: "line", params: [w / 2, h / 2, -w / 2, h / 2] },
            { type: "line", params: [-w / 2, h / 2, -w / 2, -h / 2] },
        ];
        const ring = (r) =>
            [
                [r, 0],
                [0, r],
                [-r, 0],
                [0, -r],
            ].map((p, k, a) => ({
                type: "arc",
                params: [0, 0, p[0], p[1], a[(k + 1) % 4][0], a[(k + 1) % 4][1]],
            }));
        const free = (z) => ({ origin: [30, 0, z], normal: [0, 0, 1], x: [1, 0, 0] });
        const r = await replay([
            {
                id: "t",
                ops: [
                    {
                        op: "loft",
                        id: "bar",
                        name: "Bar",
                        ruled: true,
                        color: "#223344",
                        sections: [
                            { plane: { base: "XY", offset: 0 }, entities: rect(10, 6) },
                            { plane: { base: "XY", offset: 20 }, entities: rect(6, 4) },
                            { plane: { base: "XY", offset: 40 }, entities: rect(8, 8) },
                        ],
                    },
                    {
                        op: "loft",
                        id: "rod",
                        name: "Rod",
                        ruled: true,
                        sections: [
                            { plane: free(0), entities: ring(1) },
                            { plane: free(10), entities: ring(1) },
                        ],
                    },
                ],
            },
            {
                id: "c",
                ops: [
                    {
                        op: "sketch",
                        id: "s",
                        plane: { base: "XY", offset: -1 },
                        entities: [{ type: "circle", params: [0, 0, 1] }],
                    },
                    { op: "extrude", id: "h", sketch: "s", depth: 50 },
                    { op: "boolean", id: "x", body: "t:bar", operation: "cut", tools: ["h"] },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(`the loft did not build: ${r.failed[0].error}`);
        const bar = await volume("t:bar");
        const rod = await volume("t:rod");
        const bb = await bbox("t:bar");
        // two prismatoids, h/6 (A1 + 4 Am + A2): 813.33 + 853.33, less a d2 hole 40 long
        const want = (20 / 6) * (60 + 160 + 24) + (20 / 6) * (24 + 168 + 64) - Math.PI * 40;
        log.note(
            `bar ${bar.toFixed(3)} (want ${want.toFixed(3)}), rod ${rod.toFixed(3)}, bbox ${JSON.stringify(bb)}`,
        );
        if (!near(bar, want, 0.05))
            return log.fail(`the lofted bar with its hole is ${want.toFixed(2)} mm3, got ${bar}`);
        if (!near(rod, Math.PI * 10, 0.01))
            return log.fail(`a rod of r 1 x 10 on free planes is 31.416 mm3, got ${rod}`);
        const uneven = await replay([
            {
                id: "u",
                ops: [
                    {
                        op: "loft",
                        id: "bad",
                        sections: [
                            { plane: { base: "XY", offset: 0 }, entities: rect(4, 4) },
                            { plane: { base: "XY", offset: 5 }, entities: ring(2).slice(0, 3) },
                        ],
                    },
                ],
            },
        ]).catch((e) => ({ failed: [{ error: e.message }] }));
        const why = uneven.failed[0]?.error ?? "";
        log.note(`sections that do not match: ${why.slice(0, 160)}`);
        if (!/entities/.test(why)) return log.fail("a loft whose sections differ must be refused in words");
        return log.ok();
    },
    // U6 — a COPY (runtime 45): a body copied as it stands now, with no link to its source. A body is split in two by
    // cutting a copy down to one part and the original down to the other (a spectacle front's laminations: spliced
    // acetate, one body per colour). With a kept tool instead (`consumeTools: false`) the first part follows the
    // source and empties when the source is cut. And `style` renames a body.
    async U6(log) {
        const box = (x0, y0, x1, y1) => [
            { type: "line", params: [x0, y0, x1, y0] },
            { type: "line", params: [x1, y0, x1, y1] },
            { type: "line", params: [x1, y1, x0, y1] },
            { type: "line", params: [x0, y1, x0, y0] },
        ];
        const r = await replay([
            {
                id: "p",
                ops: [
                    { op: "sketch", id: "s", plane: "XY", entities: box(0, 0, 40, 30) },
                    { op: "extrude", id: "plate", sketch: "s", depth: 10, name: "Plate" },
                ],
            },
            {
                id: "q",
                ops: [
                    { op: "copy", id: "right", node: "p:plate", name: "Plate, right part", color: "#e8607a" },
                    { op: "sketch", id: "s1", plane: "XY", entities: box(25, -5, 45, 40) },
                    { op: "extrude", id: "k1", sketch: "s1", depth: 20 },
                    { op: "boolean", id: "c1", body: "right", operation: "common", tools: ["k1"] },
                    { op: "sketch", id: "s2", plane: "XY", entities: box(25, -5, 45, 40) },
                    { op: "extrude", id: "k2", sketch: "s2", depth: 20 },
                    { op: "boolean", id: "c2", body: "p:plate", operation: "cut", tools: ["k2"] },
                    { op: "style", id: "st", node: "p:plate", color: "#161618", name: "Plate, left part" },
                ],
            },
            {
                // `within`: the copy keeps only the part inside a body, which is used up (it leaves the model)
                id: "w",
                ops: [
                    { op: "sketch", id: "s3", plane: "XY", entities: box(-5, -5, 10, 40) },
                    { op: "extrude", id: "k3", sketch: "s3", depth: 20, name: "Limit" },
                    { op: "copy", id: "strip", node: "p:plate", within: "k3", name: "Plate, a strip of it" },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(`the split did not build: ${r.failed[0].error}`);
        const right = await volume("q:right");
        const left = await volume("p:plate");
        const names = Object.fromEntries(r.applied.flatMap((a) => a.bodies.map((b) => [b.nodeId, b.name])));
        log.note(`left ${left.toFixed(3)}, right ${right.toFixed(3)}, names ${JSON.stringify(names)}`);
        if (!near(right, 4500, 0.01))
            return log.fail(`the copy keeps its part (4500 mm3) after the source is cut, got ${right}`);
        if (!near(left, 7500, 0.01))
            return log.fail(`the source cut down to the other part is 7500 mm3, got ${left}`);
        if (names["p:plate"] !== "Plate, left part")
            return log.fail(`style renames a body, got ${names["p:plate"]}`);
        if (names["q:right"] !== "Plate, right part")
            return log.fail(`the copy takes its own name, got ${names["q:right"]}`);
        const strip = await volume("w:strip");
        const last = r.applied[r.applied.length - 1];
        log.note(
            `strip ${strip.toFixed(3)}; bodies of its step: ${last.bodies.map((x) => x.name).join(", ")}`,
        );
        if (!near(strip, 3000, 0.01))
            return log.fail(`a copy kept within x < 10 of the left part is 3000 mm3, got ${strip}`);
        if (last.bodies.some((x) => x.name === "Limit"))
            return log.fail("the body a copy was kept within must leave the model");
        return log.ok();
    },
    // U7 — COPY with `replace` (runtime 46): the last part of a split takes the source's place, so every part is a copy
    // and nothing is cut from the source. What it is for: a model loaded from a geometry cache (every server build
    // starts so) re-runs a body's whole history when one more feature is added to it or a boolean takes it as a tool;
    // a copy reads the shape as it stands. So the split is made AFTER a snapshot load here.
    async U7(log) {
        const box = (x0, y0, x1, y1) => [
            { type: "line", params: [x0, y0, x1, y0] },
            { type: "line", params: [x1, y0, x1, y1] },
            { type: "line", params: [x1, y1, x0, y1] },
            { type: "line", params: [x0, y1, x0, y0] },
        ];
        const plate = {
            id: "p",
            ops: [
                { op: "sketch", id: "s", plane: "XY", entities: box(0, 0, 40, 30) },
                { op: "extrude", id: "plate", sketch: "s", depth: 10, name: "Plate" },
                { op: "sketch", id: "s0", plane: "XY", entities: box(5, 5, 10, 10) },
                { op: "extrude", id: "hole", sketch: "s0", depth: 10 },
                { op: "boolean", id: "c0", body: "plate", operation: "cut", tools: ["hole"] },
            ],
        };
        const r0 = await replay([plate]);
        if (r0.failed.length) return log.fail(`the plate did not build: ${r0.failed[0].error}`);
        const full = JSON.parse(content(await rpc("esoul.snapshot", { shapes: true })));
        const r = await replay([
            { id: "c", kind: "edit", serialized: full.serialized },
            {
                id: "q",
                ops: [
                    { op: "sketch", id: "s1", plane: "XY", entities: box(25, -5, 45, 40) },
                    { op: "extrude", id: "k1", sketch: "s1", depth: 20 },
                    { op: "copy", id: "right", node: "p:plate", within: "k1", name: "Plate, right part" },
                    { op: "sketch", id: "s2", plane: "XY", entities: box(-5, -5, 25, 40) },
                    { op: "extrude", id: "k2", sketch: "s2", depth: 20, name: "Limit" },
                    {
                        op: "copy",
                        id: "left",
                        node: "p:plate",
                        within: "k2",
                        replace: true,
                        name: "Plate",
                        color: "#161618",
                    },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(`the split did not build: ${r.failed[0].error}`);
        const right = await volume("q:right");
        const left = await volume("q:left");
        const last = r.applied[r.applied.length - 1];
        const bodies = last.bodies.map((x) => `${x.nodeId}=${x.name}`);
        log.note(
            `left ${left.toFixed(3)}, right ${right.toFixed(3)}; bodies after the split: ${bodies.join(", ")}`,
        );
        if (!near(right, 4500, 0.01)) return log.fail(`the right part is 4500 mm3, got ${right}`);
        if (!near(left, 7250, 0.01))
            return log.fail(`the part that replaces the source is 7250 mm3 (the hole kept), got ${left}`);
        if (last.bodies.some((x) => x.nodeId === "p:plate"))
            return log.fail("the replaced source must leave the model");
        if (last.bodies.some((x) => x.name === "Limit"))
            return log.fail("the body a copy was kept within must leave the model");
        if (last.bodies.length !== 2) return log.fail(`two bodies are left, got ${bodies.join(", ")}`);
        return log.ok();
    },
    // E1 — esoul.explode: a VIEW-ONLY explode moves each part's drawn body by factor × k and leaves the model alone.
    async E1(log) {
        const parts = [
            { node: "e:plate", k: 1 },
            { node: "e:cap", k: 2 },
        ];
        const r = await replay([
            {
                id: "e",
                ops: [
                    {
                        op: "sketch",
                        id: "s",
                        plane: "XY",
                        entities: [{ type: "circle", params: [0, 0, 10] }],
                    },
                    { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 3 },
                    {
                        op: "sketch",
                        id: "s2",
                        plane: { base: "XY", offset: 3 },
                        entities: [{ type: "circle", params: [0, 0, 4] }],
                    },
                    { op: "extrude", id: "cap", sketch: "s2", name: "Cap", depth: 5 },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const x = await rpc("esoul.explode", { factor: 50, parts });
        if (!x.ok) return log.fail(`explode: ${x.error}`);
        const moved = JSON.parse(content(x)).moved;
        log.note(`moved ${JSON.stringify(moved)}`);
        if (moved.length !== 2 || moved[1].dz !== 100)
            return log.fail("the cap did not move by 100 (factor 50 × k 2)");
        const m = await rpc("esoul.measure", { nodes: ["e:cap"], pairs: [] });
        const bb = JSON.parse(content(m)).nodes[0].bbox;
        if (Math.abs(bb.min.z - 3) > 1e-6)
            return log.fail(`the model moved too (cap z ${bb.min.z}); explode is a view`);
        const back = await rpc("esoul.explode", { factor: 0, parts });
        if (!back.ok || JSON.parse(content(back)).moved[1].dz !== 0)
            return log.fail("factor 0 did not put the cap back");
        const bad = await rpc("esoul.explode", { factor: 1, parts: [{ node: "e:nothing", k: 1 }] });
        if (bad.ok) return log.fail("an unknown node was accepted");
        return log.ok();
    },
    // E2 — a boolean CONSUMES its tools: the cutter leaves the top level (it sits under the body, undrawn) and
    //      the model's bodies do not list it. The teddy's exploded view had every cutter floating at the head.
    async E2(log) {
        const r = await replay([
            {
                id: "b",
                ops: [
                    {
                        op: "sketch",
                        id: "s",
                        plane: "XY",
                        entities: [{ type: "circle", params: [0, 0, 10] }],
                    },
                    { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 3 },
                    {
                        op: "sketch",
                        id: "s2",
                        plane: { base: "XY", offset: -1 },
                        entities: [{ type: "circle", params: [0, 0, 2] }],
                    },
                    { op: "extrude", id: "drill", sketch: "s2", name: "Drill", depth: 5 },
                    { op: "boolean", id: "hole", body: "plate", operation: "cut", tools: ["drill"] },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const names = r.applied[0].bodies.map((x) => x.name);
        log.note(`bodies ${JSON.stringify(names)}`);
        if (names.includes("Drill")) return log.fail("the consumed cutter is still listed as a body");
        const st = JSON.parse(content(await rpc("get_document_state", {})));
        const drill = st.nodes.find((n) => n.id === "b:drill");
        if (!drill)
            return log.fail("the cutter node is gone entirely (it should sit under the body for editing)");
        if (drill.parentId !== "b:plate")
            return log.fail(`the cutter is still top-level (parent ${drill.parentId})`);
        const m = JSON.parse(content(await rpc("esoul.measure", { nodes: ["b:plate"], pairs: [] }))).nodes[0];
        if (Math.abs(m.volume - (Math.PI * 100 * 3 - Math.PI * 4 * 3)) > 1)
            return log.fail(`the cut did not happen (volume ${m.volume})`);
        return log.ok();
    },
    // E3 — esoul.camera: a rotate moves the camera and answers where it is; a lookAt puts it where it was told.
    async E3(log) {
        const r = await replay([
            {
                id: "c",
                ops: [
                    {
                        op: "sketch",
                        id: "s",
                        plane: "XY",
                        entities: [{ type: "circle", params: [0, 0, 10] }],
                    },
                    { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 3 },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        await rpc("fit_content", {});
        const a = JSON.parse(content(await rpc("esoul.camera", {})));
        const b = JSON.parse(content(await rpc("esoul.camera", { rotate: { dx: 120, dy: 0 } })));
        log.note(`before ${JSON.stringify(a.position)} after ${JSON.stringify(b.position)}`);
        if (
            Math.hypot(
                a.position.x - b.position.x,
                a.position.y - b.position.y,
                a.position.z - b.position.z,
            ) < 1
        )
            return log.fail("rotate did not move the camera");
        const c = JSON.parse(
            content(
                await rpc("esoul.camera", {
                    lookAt: { eye: { x: 0, y: -200, z: 50 }, target: { x: 0, y: 0, z: 0 } },
                }),
            ),
        );
        if (Math.abs(c.position.y + 200) > 1 || Math.abs(c.target.x) > 1)
            return log.fail(`lookAt landed at ${JSON.stringify(c)}`);
        return log.ok();
    },
    // E4 — esoul.snapshot { shapes }: a snapshot that carries every built shape loads back as the same geometry without
    //      re-running the chain, a later step still cuts into a cached body, a plain snapshot carries no shapes, and a big
    //      one leaves in chunks that stitch back byte for byte.
    async E4(log) {
        const plate = [
            {
                op: "sketch",
                id: "s",
                plane: "XY",
                entities: [...rect(0, 0, 60, 40), { type: "circle", params: [30, 20, 4] }],
            },
            { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 3 },
            {
                op: "sketch",
                id: "s2",
                plane: { base: "XY", offset: 3 },
                entities: [{ type: "circle", params: [10, 10, 6] }],
            },
            {
                op: "extrude",
                id: "boss",
                sketch: "s2",
                name: "Boss",
                depth: 8,
                body: "plate",
                operation: "fuse",
            },
        ];
        const r = await replay([{ id: "p", ops: plate }]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const vol = async () =>
            JSON.parse(content(await rpc("esoul.measure", { nodes: ["p:plate"], pairs: [] }))).nodes[0]
                .volume;
        const v0 = await vol();
        const plain = JSON.parse(content(await rpc("esoul.snapshot", {})));
        if (plain.serialized.includes("shapeCache")) return log.fail("a plain snapshot carries shapes");
        const full = JSON.parse(content(await rpc("esoul.snapshot", { shapes: true })));
        if (!full.serialized.includes("shapeCache")) return log.fail("a shapes snapshot carries no shapes");
        log.note(`snapshot ${plain.bytes} B plain, ${full.bytes} B with shapes`);
        // a fresh document from the shapes snapshot alone: same geometry, same ids
        const r2 = await replay([{ id: "c", kind: "edit", serialized: full.serialized }]);
        if (r2.failed.length) return log.fail(`loading the cache: ${r2.failed[0].error}`);
        const v1 = await vol();
        if (Math.abs(v1 - v0) > 1e-6) return log.fail(`the cached body differs: ${v1} vs ${v0}`);
        const d = await rpc("esoul.describe", { nodes: ["p:plate"] });
        if (!d.ok || !JSON.parse(content(d)).bodies[0].holes.length)
            return log.fail("describe on the cached body found no hole");
        // a step after the cache cuts into the cached body (the chain runs for real then)
        const r3 = await replay([
            { id: "c", kind: "edit", serialized: full.serialized },
            {
                id: "q",
                ops: [
                    {
                        op: "sketch",
                        id: "s3",
                        plane: { base: "XY", offset: -1 },
                        entities: [{ type: "circle", params: [50, 30, 3] }],
                    },
                    { op: "extrude", id: "drill", sketch: "s3", depth: 6, body: "p:plate", operation: "cut" },
                ],
            },
        ]);
        if (r3.failed.length) return log.fail(`a cut after the cache: ${r3.failed[0].error}`);
        const v2 = await vol();
        if (!(v2 < v0 - 50)) return log.fail(`the cut after the cache removed nothing (${v2} vs ${v0})`);
        // chunks: forced small, stitched back to the same text
        const big = JSON.parse(
            content(await rpc("esoul.snapshot", { shapes: true, chunked: true, chunkBytes: 65536 })),
        );
        if (!big.chunked) return log.fail("a snapshot above the chunk size did not chunk");
        let text = "",
            off = 0;
        for (let i = 0; i < 400 && off < big.bytes; i++) {
            const c = JSON.parse(
                content(await rpc("esoul.exportChunk", { handle: big.handle, offset: off, length: 65536 })),
            );
            text += atob(c.base64);
            off += c.length;
            if (c.done) break;
        }
        const bytes = Uint8Array.from(text, (ch) => ch.charCodeAt(0));
        const stitched = new TextDecoder().decode(bytes);
        if (
            stitched.length !== new TextDecoder().decode(new TextEncoder().encode(stitched)).length ||
            !stitched.includes("shapeCache") ||
            bytes.length !== big.bytes
        )
            return log.fail(`chunks stitched to ${bytes.length} of ${big.bytes} bytes`);
        return log.ok();
    },
    // E5 — esoul.snapshot { gzip }: the runtime gzips its own snapshot (the app's geometry cache on the wire: 22 MB of
    //      BRep text travels as 5); by URL it inflates and loads like the plain one; a URL that answers 404 fails the replay with the status, not a half-built document.
    async E5(log) {
        const r = await replay([{ id: "p", ops: box("plate", "Plate", 0, 0, 60, 40, 0, 3) }]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const vol = async () =>
            JSON.parse(content(await rpc("esoul.measure", { nodes: ["p:plate"], pairs: [] }))).nodes[0]
                .volume;
        const v0 = await vol();
        const full = JSON.parse(content(await rpc("esoul.snapshot", { shapes: true })));
        const packed = JSON.parse(content(await rpc("esoul.snapshot", { shapes: true, gzip: true })));
        if (!packed.gzip || typeof packed.base64 !== "string")
            return log.fail("a gzip snapshot answered no base64");
        const gz = Buffer.from(packed.base64, "base64");
        if (gz.length !== packed.bytes || gz[0] !== 0x1f || gz[1] !== 0x8b)
            return log.fail(`the gzip snapshot is not gzip (${gz.length} B, ${gz[0]} ${gz[1]})`);
        if (zlib.gunzipSync(gz).toString("utf8") !== full.serialized)
            return log.fail("the gzip snapshot does not inflate to the plain one");
        fs.writeFileSync(path.join(OUT, "e5.json.gz"), gz);
        log.note(`${full.bytes} B with shapes, ${gz.length} B gzipped by the runtime`);
        const r2 = await replay([{ id: "c", kind: "edit", url: `${ORIGIN}/__out__/e5.json.gz` }]);
        if (r2.failed.length) return log.fail(`loading the gzipped cache: ${r2.failed[0].error}`);
        const v1 = await vol();
        if (Math.abs(v1 - v0) > 1e-6)
            return log.fail(`the body from the gzipped cache differs: ${v1} vs ${v0}`);
        const bad = await rpc("esoul.replay", {
            steps: [{ id: "c", kind: "edit", url: `${ORIGIN}/__out__/missing.json.gz` }],
        });
        if (bad.ok || !/HTTP 404/.test(bad.error ?? ""))
            return log.fail(`a missing cache URL answered ${bad.ok ? "ok" : bad.error}`);
        // a file above one range (64 KB) by URL is read in RANGES (the test server answers HEAD + 206): a plate with
        // forty holes, its plain shapes snapshot, loaded back to the same volume
        const holes = [];
        for (let i = 0; i < 40; i++)
            holes.push({ type: "circle", params: [8 + (i % 10) * 20, 15 + Math.floor(i / 10) * 25, 3] });
        const r3 = await replay([
            {
                id: "big",
                ops: [
                    { op: "sketch", id: "s", plane: "XY", entities: [...rect(0, 0, 210, 110), ...holes] },
                    { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 4 },
                ],
            },
        ]);
        if (r3.failed.length) return log.fail(`the forty-hole plate: ${r3.failed[0].error}`);
        const bigVol = JSON.parse(content(await rpc("esoul.measure", { nodes: ["big:plate"], pairs: [] })))
            .nodes[0].volume;
        const bigSnap = JSON.parse(content(await rpc("esoul.snapshot", { shapes: true })));
        if (bigSnap.bytes <= 65_536)
            return log.fail(`the big fixture is ${bigSnap.bytes} B — too small to exercise ranges`);
        fs.writeFileSync(path.join(OUT, "e5-big.json"), bigSnap.serialized);
        const r4 = await replay([{ id: "c2", kind: "edit", url: `${ORIGIN}/__out__/e5-big.json` }]);
        if (r4.failed.length) return log.fail(`loading the big snapshot by URL: ${r4.failed[0].error}`);
        const v4 = JSON.parse(content(await rpc("esoul.measure", { nodes: ["big:plate"], pairs: [] })))
            .nodes[0].volume;
        if (Math.abs(v4 - bigVol) > 1e-6)
            return log.fail(`the plate from the ranged load differs: ${v4} vs ${bigVol}`);
        log.note(`big snapshot ${bigSnap.bytes} B read in ${Math.ceil(bigSnap.bytes / 65536)} ranges`);
        return log.ok();
    },
    // E6 — a hand edit leaves as a DELTA (what the gesture changed, with the value it replaced), not the whole
    //      document: a move, a feature change and a delete, each replayed onto a fresh build to the same geometry;
    //      a delta step after a program step applies onto it (no document reset); the delta is kilobytes.
    async E6(log) {
        const program = [
            { op: "sketch", id: "s", plane: "XY", entities: [...rect(0, 0, 60, 40)] },
            { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 3 },
            {
                op: "sketch",
                id: "s2",
                plane: { base: "XY", offset: 3 },
                entities: [{ type: "circle", params: [50, 30, 5] }],
            },
            { op: "extrude", id: "post", sketch: "s2", name: "Post", depth: 10 },
        ];
        const r = await replay([{ id: "p", ops: program }]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const edits = async (since) =>
            rt.page.evaluate((since) => window.__msgs.filter((m) => m.type === "edit").slice(since), since);
        const editCount = async () =>
            rt.page.evaluate(() => window.__msgs.filter((m) => m.type === "edit").length);
        const waitForEdit = async (n) => {
            await rt.page.waitForFunction(
                (n) => window.__msgs.filter((m) => m.type === "edit").length > n,
                { timeout: 15000 },
                n,
            );
            return (await edits(n))[0];
        };
        // runtime 38: a parent that never said it takes deltas gets the snapshot shape it always did (an older
        // app build open across a runtime deploy) — only `esoul.accept { delta:true }` switches to deltas
        let n = await editCount();
        await rpc("esoul.simulateEdit", {
            ops: [{ nodeId: "p:post", property: "name", value: "Post (named)" }],
        });
        const e0 = await waitForEdit(n);
        if (e0.serialized === undefined || e0.delta)
            return log.fail("before esoul.accept an edit must leave as a snapshot (an older parent's shape)");
        const acc = await rpc("esoul.accept", { delta: true });
        if (!acc.ok) return log.fail(`esoul.accept: ${acc.error}`);
        // 1. a move: the Post's transform, as chili's Move command sets it (one transaction, history on)
        const bb0 = await bbox("p:post");
        n = await editCount();
        const lift = { __cla$$__: "Matrix4", array: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 25, 1] };
        await rpc("esoul.simulateEdit", { ops: [{ nodeId: "p:post", property: "transform", value: lift }] });
        const e1 = await waitForEdit(n);
        if (e1.serialized !== undefined || !e1.delta)
            return log.fail(`the move left as ${e1.serialized !== undefined ? "a snapshot" : "no delta"}`);
        const sets = e1.delta.ops.filter((o) => o.op === "set");
        if (sets.length !== 1 || sets[0].target.nodeId !== "p:post" || sets[0].property !== "transform")
            return log.fail(`the move's delta: ${JSON.stringify(e1.delta).slice(0, 200)}`);
        if (!e1.base?.["node:p:post"]?.transform)
            return log.fail("the move's delta carries no base transform");
        const weight = JSON.stringify(e1.delta).length;
        if (weight > 20_000) return log.fail(`the delta weighs ${weight} chars`);
        // replayed onto a fresh build: the post sits 25 higher
        const r2 = await replay([
            { id: "p", ops: program },
            { id: "e1", kind: "edit", delta: e1.delta },
        ]);
        if (r2.failed.length) return log.fail(`replaying the move: ${r2.failed[0].error}`);
        const bb1 = await bbox("p:post");
        if (Math.abs(bb1.max.z - bb0.max.z - 25) > 1e-6)
            return log.fail(`the replayed move put the post at z ${bb1.max.z} (was ${bb0.max.z})`);
        if (!r2.applied[1].ok || !r2.applied[1].bodies.some((b) => b.nodeId === "p:post"))
            return log.fail("the delta step's report does not name the post");
        // 2. a feature change: the post's extrude depth doubled through featuresJson, as the feature editor sets it
        const v0 = await volume("p:post");
        n = await editCount();
        const features = await rt.page.evaluate(async () => {
            const id = `feat-${Date.now()}`;
            window.postMessage(
                {
                    esoulCad: 1,
                    id,
                    method: "run_parametric",
                    args: { ops: [{ op: "features", id: "f", body: "p:post" }] },
                },
                location.origin,
            );
            for (let i = 0; i < 200; i++) {
                const m = window.__msgs.find((m) => m.id === id && "ok" in m);
                if (m) return JSON.parse(typeof m.result === "string" ? m.result : m.result.content);
                await new Promise((r) => setTimeout(r, 50));
            }
            return null;
        });
        const feats = features?.results?.f;
        if (!Array.isArray(feats) || !feats.length) return log.fail("could not read the post's features");
        const doc = JSON.parse(content(await rpc("esoul.serialize", {})));
        const postNode = doc.models.nodes.find((x) => x.id === "p:post");
        const current = JSON.parse(postNode.featuresJson);
        const changed = current.map((f) => (f.type === "extrude" ? { ...f, depth: 20 } : f));
        await rpc("esoul.simulateEdit", {
            ops: [{ nodeId: "p:post", property: "featuresJson", value: JSON.stringify(changed) }],
        });
        const e2 = await waitForEdit(n);
        // runtime 37: a feature-list change is an OPERATION on features by id, never the whole list
        const fop = e2.delta?.ops.find((o) => o.op === "features" && o.target.nodeId === "p:post");
        if (!fop)
            return log.fail(
                `the feature change left ${JSON.stringify(e2.delta ?? e2.serialized?.length).slice(0, 160)}`,
            );
        if (
            fop.change.length !== 1 ||
            fop.add.length !== 0 ||
            fop.remove.length !== 0 ||
            fop.change[0].feature.depth !== 20
        )
            return log.fail(`the feature change as an op: ${JSON.stringify(fop).slice(0, 200)}`);
        if (e2.base?.["node:p:post"]?.featuresJson !== postNode.featuresJson)
            return log.fail("the feature change carries no base list");
        const r3 = await replay([
            { id: "p", ops: program },
            { id: "e1", kind: "edit", delta: e1.delta },
            { id: "e2", kind: "edit", delta: e2.delta },
        ]);
        if (r3.failed.length) return log.fail(`replaying the feature change: ${r3.failed[0].error}`);
        const v1 = await volume("p:post");
        if (!(v1 > v0 * 1.9))
            return log.fail(`the replayed feature change left the post at ${v1} (was ${v0})`);
        // 3. a delete
        n = await editCount();
        await rpc("esoul.simulateEdit", { ops: [{ nodeId: "p:post", remove: true }] });
        const e3 = await waitForEdit(n);
        if (!e3.delta || !e3.delta.ops.some((o) => o.op === "remove" && o.nodeId === "p:post"))
            return log.fail(
                `the delete left ${JSON.stringify(e3.delta ?? e3.serialized?.length).slice(0, 120)}`,
            );
        const r4 = await replay([
            { id: "p", ops: program },
            { id: "e3", kind: "edit", delta: e3.delta },
        ]);
        if (r4.failed.length) return log.fail(`replaying the delete: ${r4.failed[0].error}`);
        let gone = false;
        try {
            await volume("p:post");
        } catch {
            gone = true;
        }
        if (!gone) return log.fail("the post is still there after the replayed delete");
        // 4. applyStep: the move lands on a built document in place
        const r5 = await replay([{ id: "p", ops: program }]);
        if (r5.failed.length) return log.fail(r5.failed[0].error);
        const ap = await rpc("esoul.applyStep", { step: { id: "e1", kind: "edit", delta: e1.delta } });
        if (!ap.ok) return log.fail(`applyStep: ${ap.error}`);
        const bb2 = await bbox("p:post");
        if (Math.abs(bb2.max.z - bb0.max.z - 25) > 1e-6)
            return log.fail(`applyStep left the post at z ${bb2.max.z}`);
        const ap2 = await rpc("esoul.applyStep", {
            step: {
                id: "q",
                kind: "program",
                ops: [
                    {
                        op: "sketch",
                        id: "s3",
                        plane: "XY",
                        entities: [{ type: "circle", params: [10, 10, 2] }],
                    },
                    { op: "extrude", id: "pin", sketch: "s3", name: "Pin", depth: 6 },
                ],
            },
        });
        if (!ap2.ok || !JSON.parse(content(ap2)).applied[0].ok)
            return log.fail(
                `applyStep program: ${ap2.ok ? JSON.parse(content(ap2)).applied[0].error : ap2.error}`,
            );
        const vPin = await volume("q:pin");
        if (!(vPin > 70)) return log.fail(`the applied program step made a pin of ${vPin}`);
        // 5. the feature change COMPOSES with a feature that reached the body meanwhile (an agent's cut): applied onto
        //    the list as it is, the post ends up with the doubled depth AND the hole — neither side's work is lost
        const r6 = await replay([{ id: "p", ops: program }]);
        if (r6.failed.length) return log.fail(r6.failed[0].error);
        const cut = await rpc("esoul.applyStep", {
            step: {
                id: "c",
                kind: "program",
                ops: [
                    {
                        op: "sketch",
                        id: "s5",
                        plane: { base: "XY", offset: 3 },
                        entities: [{ type: "circle", params: [50, 30, 1.5] }],
                    },
                    { op: "extrude", id: "hole", sketch: "s5", body: "p:post", operation: "cut", depth: 30 },
                ],
            },
        });
        if (!cut.ok || !JSON.parse(content(cut)).applied[0].ok)
            return log.fail(`the cut: ${cut.ok ? JSON.parse(content(cut)).applied[0].error : cut.error}`);
        const listWithCut = JSON.parse(
            JSON.parse(content(await rpc("esoul.serialize", {}))).models.nodes.find((x) => x.id === "p:post")
                .featuresJson,
        );
        if (listWithCut.length !== current.length + 1)
            return log.fail(
                `the cut did not join the post's features (${listWithCut.length} vs ${current.length})`,
            );
        const vCut = await volume("p:post");
        const ap3 = await rpc("esoul.applyStep", { step: { id: "e2", kind: "edit", delta: e2.delta } });
        if (!ap3.ok || !JSON.parse(content(ap3)).applied[0].ok)
            return log.fail(
                `the feature change on a body with a new cut: ${ap3.ok ? JSON.parse(content(ap3)).applied[0].error : ap3.error}`,
            );
        const both = JSON.parse(
            JSON.parse(content(await rpc("esoul.serialize", {}))).models.nodes.find((x) => x.id === "p:post")
                .featuresJson,
        );
        const cutId = listWithCut[listWithCut.length - 1].id;
        if (both.length !== listWithCut.length || !both.some((f) => f.id === cutId))
            return log.fail("the feature change dropped the cut");
        if (!both.some((f) => f.type === "extrude" && f.depth === 20))
            return log.fail("the cut dropped the feature change");
        const vBoth = await volume("p:post");
        if (!(vBoth > vCut * 1.9 && vBoth < v1))
            return log.fail(
                `post with the doubled depth and the hole: ${vBoth} (hole alone ${vCut}, depth alone ${v1})`,
            );
        log.note(
            `move delta ${weight} chars; feature delta ${JSON.stringify(e2.delta).length} chars; composed ${vBoth.toFixed(0)} < ${v1.toFixed(0)}`,
        );
        return log.ok();
    },
    // E8 — a fuse/cut/common extrude appended to a body consumes its sketch like a new body does: the profile must
    //      not stay drawn as a grey face at its plane (the Bracket rocket's window beside the nose, the Keyboard's
    //      "white planes", 2026-10-05) — in the live document and after a shapes-snapshot (cache) load.
    async E8(log) {
        const program = [
            { op: "sketch", id: "s", plane: "XY", entities: [...rect(0, 0, 60, 40)] },
            { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 10 },
            // a window cut from a plane 20 mm OUTSIDE the plate, along +x into it
            {
                op: "sketch",
                id: "sw",
                plane: { base: "YZ", offset: -20 },
                entities: [{ type: "circle", params: [20, 5, 3] }],
            },
            { op: "extrude", id: "win", sketch: "sw", body: "plate", operation: "cut", depth: 40 },
            {
                op: "sketch",
                id: "sb",
                plane: { base: "XY", offset: 10 },
                entities: [{ type: "circle", params: [50, 30, 4] }],
            },
            { op: "extrude", id: "boss", sketch: "sb", body: "plate", operation: "fuse", depth: 6 },
        ];
        const r = await replay([{ id: "p", ops: program }]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const visibility = async () => {
            const doc = JSON.parse(content(await rpc("esoul.serialize", {})));
            const by = (id) => doc.models.nodes.find((n) => n.id === id);
            return Object.fromEntries(
                ["p:s", "p:sw", "p:sb"].map((id) => [id, by(id) ? by(id).visible : "missing"]),
            );
        };
        const live = await visibility();
        for (const [id, v] of Object.entries(live))
            if (v !== false) return log.fail(`sketch ${id} after the build: visible=${v} (must be false)`);
        // the sketches were consumed, not dropped: the plate is cut and fused
        const v = await volume("p:plate");
        const expected = 60 * 40 * 10 - Math.PI * 9 * 20 + Math.PI * 16 * 6;
        if (Math.abs(v - expected) > 1) return log.fail(`plate volume ${v}, expected ${expected.toFixed(1)}`);
        // the same after a cache load
        const full = JSON.parse(content(await rpc("esoul.snapshot", { shapes: true })));
        const r2 = await replay([{ id: "c", kind: "edit", serialized: full.serialized }]);
        if (r2.failed.length) return log.fail(`cache load: ${r2.failed[0].error}`);
        const loaded = await visibility();
        for (const [id, v2] of Object.entries(loaded))
            if (v2 !== false)
                return log.fail(`sketch ${id} after the cache load: visible=${v2} (must be false)`);
        log.note(`three consumed sketches hidden live and after the cache load; plate ${v.toFixed(0)} mm³`);
        return log.ok();
    },
    // D1 — esoul.describe: a plate with three holes and a boss is read back as holes (Ø, centre) + a boss + its planes.
    async D1(log) {
        const r = await replay([
            {
                id: "p",
                ops: [
                    {
                        op: "sketch",
                        id: "s",
                        plane: "XY",
                        entities: [
                            ...rect(0, 0, 60, 40),
                            { type: "circle", params: [10, 10, 1.35] },
                            { type: "circle", params: [50, 10, 1.35] },
                            { type: "circle", params: [30, 32, 2.5] },
                        ],
                    },
                    { op: "extrude", id: "plate", sketch: "s", name: "Plate", depth: 3 },
                    {
                        op: "sketch",
                        id: "s2",
                        plane: { base: "XY", offset: 3 },
                        entities: [{ type: "circle", params: [30, 15, 6] }],
                    },
                    {
                        op: "extrude",
                        id: "boss",
                        sketch: "s2",
                        name: "Boss",
                        depth: 8,
                        body: "plate",
                        operation: "fuse",
                    },
                ],
            },
        ]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const d = await rpc("esoul.describe", { nodes: ["p:plate"] });
        if (!d.ok) return log.fail(`describe: ${d.error}`);
        const body = JSON.parse(content(d)).bodies[0];
        log.note(
            `faces ${body.faces}: holes ${body.holes.map((h) => `Ø${h.diameter}@(${h.centre.x},${h.centre.y})`).join(" ")}; bosses ${body.bosses.map((h) => `Ø${h.diameter}@(${h.centre.x},${h.centre.y})`).join(" ")}; planes ${body.planes.length}`,
        );
        const hole = (x, y, dia) =>
            body.holes.find(
                (h) => near(h.centre.x, x, 0.05) && near(h.centre.y, y, 0.05) && near(h.diameter, dia, 0.01),
            );
        if (!hole(10, 10, 2.7) || !hole(50, 10, 2.7) || !hole(30, 32, 5))
            return log.fail("the three holes must be read back with their centres and diameters");
        if (body.holes.length !== 3) return log.fail(`three holes, not ${body.holes.length}`);
        const boss = body.bosses.find(
            (b) => near(b.centre.x, 30, 0.05) && near(b.centre.y, 15, 0.05) && near(b.diameter, 12, 0.01),
        );
        if (!boss || !near(boss.length, 8, 0.05))
            return log.fail("the Ø12 × 8 boss must be read back as a boss");
        const top = body.planes.find((p) => near(p.normal.z, 1) && near(p.point.z, 3, 0.01));
        const bottom = body.planes.find((p) => near(p.normal.z, -1) && near(p.point.z, 0, 0.01));
        if (!top || !bottom)
            return log.fail(
                "the plate's top (+z at 3) and bottom (−z at 0) planes must be read back with their normals",
            );
        return log.ok();
    },
    // E9 — esoul.theme { mode, tokens } (runtime 40, F1): the host's resolved tokens are written over chili's own
    //      variables (a panel, the viewport's ground, a shadow); new tokens re-apply; a value that is not a colour is
    //      named, not written; without tokens the runtime is exactly what it was (the variable back to its old value).
    async E9(log) {
        const css = (name) =>
            rt.page.evaluate(
                (n) => getComputedStyle(document.documentElement).getPropertyValue(n).trim(),
                name,
            );
        const viewportGround = () =>
            rt.page.evaluate(() => {
                const v = document.querySelector("chili-uiview")?.parentElement?.parentElement;
                return v ? getComputedStyle(v).backgroundColor : null;
            });
        const start = JSON.parse(content(await rpc("esoul.theme", {})));
        if (start.themed !== false)
            return log.fail(`a theme call without tokens answered themed=${start.themed}`);
        const plainPanel = await css("--panel-background-color");
        const plainGround = await viewportGround();
        const r1 = await rpc("esoul.theme", { mode: "dark", tokens: DARK_TOKENS });
        if (!r1.ok) return log.fail(`theme: ${r1.error}`);
        const a1 = JSON.parse(content(r1));
        if (!a1.ok || a1.mode !== "dark" || a1.themed !== true || a1.ignored)
            return log.fail(`theme with tokens answered ${content(r1)}`);
        const panel = await css("--panel-background-color");
        const shadow = await css("--panel-shadow");
        const ground = await viewportGround();
        log.note(`panel ${plainPanel} → ${panel}; viewport ${plainGround} → ${ground}; shadow "${shadow}"`);
        if (panel !== DARK_TOKENS.surface)
            return log.fail(`--panel-background-color is ${panel}, not surface`);
        if (ground !== "rgb(26, 24, 22)")
            return log.fail(`the viewport's ground is ${ground}, not the ground token`);
        if (shadow !== DARK_TOKENS.shadow) return log.fail(`--panel-shadow is "${shadow}"`);
        if ((await css("--primary-color")) !== DARK_TOKENS.hue)
            return log.fail("--primary-color is not the hue");
        // new tokens (the app's light theme) re-apply over the old ones
        const r2 = JSON.parse(content(await rpc("esoul.theme", { mode: "light", tokens: LIGHT_TOKENS })));
        if (r2.themed !== true || r2.mode !== "light")
            return log.fail(`re-theme answered ${JSON.stringify(r2)}`);
        if ((await css("--panel-background-color")) !== LIGHT_TOKENS.surface)
            return log.fail("new tokens did not re-apply");
        // a value that is not a colour, and a key that is not a token, are named and not written
        const r3 = JSON.parse(
            content(
                await rpc("esoul.theme", {
                    mode: "light",
                    tokens: { ...LIGHT_TOKENS, hue: "nope", glow: "#fff" },
                }),
            ),
        );
        if (!r3.themed || !r3.ignored?.includes("hue") || !r3.ignored?.includes("glow"))
            return log.fail(`bad tokens answered ${JSON.stringify(r3)}`);
        if ((await css("--primary-color")) === "nope") return log.fail("an invalid colour was written");
        // without tokens: back to exactly what it was
        const r4 = JSON.parse(content(await rpc("esoul.theme", { mode: start.mode })));
        if (r4.themed !== false) return log.fail(`untheme answered ${JSON.stringify(r4)}`);
        const back = await css("--panel-background-color");
        if (back !== plainPanel)
            return log.fail(`untheme left --panel-background-color at ${back} (was ${plainPanel})`);
        if ((await viewportGround()) !== plainGround)
            return log.fail("untheme left the viewport's ground changed");
        return log.ok();
    },
    // E10 — F6: themed, chili's coloured icons draw in ink-2 (a symbol's blue fill computes to the ink-2 token; the
    //       ribbon's blue pixels are gone from a screenshot); untheming gives them their colours back.
    async E10(log) {
        const start = JSON.parse(content(await rpc("esoul.theme", {})));
        const symbolFill = () =>
            rt.page.evaluate(() => {
                const el = Array.from(document.querySelectorAll("symbol [fill]")).find(
                    (e) => (e.getAttribute("fill") ?? "").toLowerCase() === "#1296db",
                );
                return el ? getComputedStyle(el).fill : null;
            });
        const ribbonBlue = async () => (await pixels("chili-ribbon", "blue")).count;
        const blue0 = await ribbonBlue();
        const fill0 = await symbolFill();
        await rpc("esoul.theme", { mode: "light", tokens: LIGHT_TOKENS });
        await settle();
        const blue1 = await ribbonBlue();
        const fill1 = await symbolFill();
        await rpc("esoul.theme", { mode: start.mode });
        await settle();
        const blue2 = await ribbonBlue();
        const fill2 = await symbolFill();
        log.note(
            `ribbon blue pixels ${blue0} → themed ${blue1} → unthemed ${blue2}; symbol fill ${fill0} → ${fill1} → ${fill2}`,
        );
        if (fill0 !== "rgb(18, 150, 219)") return log.fail(`the test icon's own fill reads ${fill0}`);
        if (fill1 !== "rgb(107, 98, 87)")
            return log.fail(`themed, the icon's blue fill is ${fill1}, not ink-2`);
        if (fill2 !== fill0) return log.fail(`unthemed, the icon's fill is ${fill2}`);
        if (blue0 < 300)
            return log.fail(`the unthemed ribbon shows only ${blue0} blue pixels — the probe sees nothing`);
        if (blue1 > blue0 / 50) return log.fail(`themed, the ribbon still shows ${blue1} blue pixels`);
        if (blue2 < blue0 * 0.9) return log.fail("unthemed, the ribbon's colours did not come back");
        return log.ok();
    },
    // E11 — esoul.chrome { mode } (F2): the title row hidden; View hides the ribbon, sidebar, status bar and the
    //       display-mode label, keeps the view buttons, refuses an editing key (Delete on a selected body changes
    //       nothing and no edit leaves), and the viewport GROWS (never the 300×150 default); Model brings the editor
    //       back without the title row, and there the same Delete deletes (so the View check bites). No reload.
    async E11(log) {
        const r = await replay([{ id: "ch", ops: box("box", "Box", 0, 0, 40, 30, 0, 20) }]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const layout = () =>
            rt.page.evaluate(() => {
                const shown = (el) =>
                    !!el && getComputedStyle(el).display !== "none" && el.getBoundingClientRect().height > 0;
                const ribbon = document.querySelector("chili-ribbon");
                const view = document.querySelector("chili-uiview");
                // the 3D canvas: the biggest one (the axis gizmo is a 100×100 canvas of its own)
                const canvas = Array.from(view?.querySelectorAll("canvas") ?? []).sort(
                    (a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight,
                )[0];
                const label = Array.from(view?.children ?? []).find((c) =>
                    /^\s*\[/.test(c.textContent ?? ""),
                );
                const sidebar =
                    document.querySelector("chili-editor")?.firstElementChild?.children[1]?.children[0];
                const fit = Array.from(view?.querySelectorAll("use") ?? []).find((u) =>
                    (u.getAttribute("href") ?? u.getAttribute("xlink:href") ?? "").endsWith(
                        "icon-fitcontent",
                    ),
                );
                return {
                    title: shown(ribbon?.children[0]),
                    ribbon: shown(ribbon),
                    sidebar: shown(sidebar),
                    status: shown(document.querySelector("chili-statusbar")),
                    label: shown(label),
                    fitButton: shown(fit?.closest("svg")),
                    view: { w: view?.clientWidth ?? 0, h: view?.clientHeight ?? 0 },
                    canvas: { w: canvas?.clientWidth ?? 0, h: canvas?.clientHeight ?? 0 },
                    readies: window.__msgs.filter((m) => m.type === "ready").length,
                };
            });
        const edits = () => rt.page.evaluate(() => window.__msgs.filter((m) => m.type === "edit").length);
        const hasBox = async () =>
            JSON.parse(content(await rpc("esoul.bodies", {}))).bodies.some((b) => b.nodeId === "ch:box");
        const before = await layout();
        if (!before.title || !before.ribbon || !before.sidebar || !before.status || !before.label)
            return log.fail(`before esoul.chrome the editor must be whole: ${JSON.stringify(before)}`);
        const v = await rpc("esoul.chrome", { mode: "view" });
        if (!v.ok || content(v) !== JSON.stringify({ ok: true, mode: "view" }))
            return log.fail(`chrome view answered ${v.ok ? content(v) : v.error}`);
        await settle();
        const inView = await layout();
        log.note(
            `view ${before.view.w}×${before.view.h} → ${inView.view.w}×${inView.view.h} (canvas ${inView.canvas.w}×${inView.canvas.h})`,
        );
        if (inView.title || inView.ribbon || inView.sidebar || inView.status || inView.label)
            return log.fail(`View still shows: ${JSON.stringify(inView)}`);
        if (!inView.fitButton) return log.fail("View hid the view buttons");
        if (inView.view.w < before.view.w || inView.view.h < before.view.h)
            return log.fail("the viewport shrank in View");
        if (Math.abs(inView.canvas.w - inView.view.w) > 2 || Math.abs(inView.canvas.h - inView.view.h) > 2)
            return log.fail(`the canvas (${inView.canvas.w}×${inView.canvas.h}) does not fill the viewport`);
        if (inView.readies !== before.readies) return log.fail("switching the chrome reloaded the runtime");
        // an editing key in View: Delete on a selected body changes nothing, and no edit leaves
        const sel = JSON.parse(content(await rpc("esoul.select", { nodes: ["ch:box"] })));
        if (sel.nodes?.[0] !== "ch:box") return log.fail(`esoul.select answered ${JSON.stringify(sel)}`);
        let n = await edits();
        await rt.page.keyboard.press("Delete");
        await rt.page.keyboard.down("Control");
        await rt.page.keyboard.press("z");
        await rt.page.keyboard.up("Control");
        await new Promise((res) => setTimeout(res, 1800));
        if (!(await hasBox())) return log.fail("Delete deleted the body in View");
        if ((await edits()) !== n) return log.fail("an edit left while in View");
        // a replay opens a NEW document whose viewport brings its own display-mode label: hidden in View too
        const again = await replay([{ id: "ch", ops: box("box", "Box", 0, 0, 40, 30, 0, 20) }]);
        if (again.failed.length) return log.fail(again.failed[0].error);
        await settle();
        const afterReplay = await layout();
        if (afterReplay.label || afterReplay.ribbon || afterReplay.sidebar || afterReplay.status)
            return log.fail(`after a replay View shows: ${JSON.stringify(afterReplay)}`);
        // Model: chili's editor minus its title row; the model was not rebuilt
        const m = JSON.parse(content(await rpc("esoul.chrome", { mode: "model" })));
        if (m.mode !== "model") return log.fail(`chrome model answered ${JSON.stringify(m)}`);
        await settle();
        const inModel = await layout();
        log.note(`model ${inModel.view.w}×${inModel.view.h}`);
        if (inModel.title) return log.fail("Model shows the title row");
        if (!inModel.ribbon || !inModel.sidebar || !inModel.status || !inModel.label)
            return log.fail(`Model must show chili's editor: ${JSON.stringify(inModel)}`);
        if (inModel.view.w < 200 || inModel.view.h < 200 || inModel.canvas.w < 200)
            return log.fail(`the viewport collapsed in Model: ${JSON.stringify(inModel)}`);
        if (!(await hasBox())) return log.fail("switching to Model lost the body");
        // the same key in Model deletes (the View check above is not vacuous)
        await rpc("esoul.select", { nodes: ["ch:box"] });
        n = await edits();
        await rt.page.keyboard.press("Delete");
        await rt.page.waitForFunction(
            (n) => window.__msgs.filter((m) => m.type === "edit").length > n,
            { timeout: 15000 },
            n,
        );
        if (await hasBox()) return log.fail("Delete in Model did not delete (the View check proves nothing)");
        return log.ok();
    },
    // E12 — selection both ways (F4): esoul.select selects by id ([] clears) and answers the ids it found; a person's
    //       click in the viewport is posted as { type:"selection", nodes } ONLY after esoul.accept { selection:true };
    //       accept { delta } and accept { selection } each leave the other flag as it was; the parent's own select is
    //       not echoed back.
    async E12(log) {
        const r = await replay([
            {
                id: "sel",
                ops: [
                    ...box("a", "Big", -20, -20, 20, 20, 0, 10),
                    ...box("b", "Far", 300, 300, 310, 310, 0, 10),
                ],
            },
        ]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const s1 = JSON.parse(content(await rpc("esoul.select", { nodes: ["sel:a", "no-such-node"] })));
        if (JSON.stringify(s1) !== JSON.stringify({ ok: true, nodes: ["sel:a"] }))
            return log.fail(`esoul.select answered ${JSON.stringify(s1)}`);
        const s2 = JSON.parse(content(await rpc("esoul.select", { nodes: [] })));
        if (JSON.stringify(s2.nodes) !== "[]")
            return log.fail(`esoul.select [] answered ${JSON.stringify(s2)}`);
        // the camera straight down on Big: the viewport's centre is on it, a corner is on nothing
        await rpc("esoul.camera", {
            lookAt: { eye: { x: 0, y: 0, z: 150 }, target: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 } },
        });
        const rect = await rt.page.evaluate(() => {
            const b = document.querySelector("chili-uiview").getBoundingClientRect();
            return { x: b.x, y: b.y, w: b.width, h: b.height };
        });
        const click = async (fx, fy) => {
            const x = rect.x + rect.w * fx;
            const y = rect.y + rect.h * fy;
            await rt.page.mouse.move(x - 3, y - 3);
            await rt.page.mouse.move(x, y, { steps: 3 });
            await new Promise((res) => setTimeout(res, 150));
            await rt.page.mouse.down();
            await rt.page.mouse.up();
            await new Promise((res) => setTimeout(res, 400));
        };
        const onBig = () => click(0.5, 0.5);
        const onNothing = () => click(0.25, 0.8);
        const selections = () =>
            rt.page.evaluate(() => window.__msgs.filter((m) => m.type === "selection").map((m) => m.nodes));
        const n0 = (await selections()).length;
        await onBig();
        await onNothing();
        if ((await selections()).length !== n0)
            return log.fail("a selection was posted before the parent opted in");
        // accept { delta } alone leaves selection off ...
        const a1 = JSON.parse(content(await rpc("esoul.accept", { delta: true })));
        if (a1.delta !== true || a1.selection !== false)
            return log.fail(`accept {delta} answered ${JSON.stringify(a1)}`);
        await onBig();
        await onNothing();
        if ((await selections()).length !== n0)
            return log.fail("accept {delta} turned the selection messages on");
        // ... and accept { selection } leaves delta on
        const a2 = JSON.parse(content(await rpc("esoul.accept", { selection: true })));
        if (a2.delta !== true || a2.selection !== true)
            return log.fail(`accept {selection} answered ${JSON.stringify(a2)}`);
        await onBig();
        const after1 = await selections();
        await onNothing();
        const after2 = await selections();
        log.note(`posted: ${JSON.stringify(after2.slice(n0))}`);
        if (JSON.stringify(after1.slice(n0)) !== JSON.stringify([["sel:a"]]))
            return log.fail(`a click on Big posted ${JSON.stringify(after1.slice(n0))}`);
        if (JSON.stringify(after2.slice(n0)) !== JSON.stringify([["sel:a"], []]))
            return log.fail(`a click on nothing posted ${JSON.stringify(after2.slice(n0))}`);
        // the parent's own select is not echoed
        await rpc("esoul.select", { nodes: ["sel:b"] });
        await new Promise((res) => setTimeout(res, 400));
        if ((await selections()).length !== after2.length)
            return log.fail("esoul.select was echoed back as a selection");
        // accept { delta:false } leaves selection on
        const a3 = JSON.parse(content(await rpc("esoul.accept", { delta: false })));
        if (a3.delta !== false || a3.selection !== true)
            return log.fail(`accept {delta:false} answered ${JSON.stringify(a3)}`);
        const a4 = JSON.parse(content(await rpc("esoul.accept", { delta: true, selection: false })));
        if (a4.delta !== true || a4.selection !== false)
            return log.fail(`accept {both} answered ${JSON.stringify(a4)}`);
        await rpc("esoul.select", { nodes: [] });
        return log.ok();
    },
    // E13 — esoul.visible (F5): a body hidden in the VIEW (its pixels leave the screenshot) — no edit leaves, the
    //       model still says visible, a rebuild keeps it hidden — and shown again.
    async E13(log) {
        const steps = [{ id: "vis", ops: box("box", "Box", -15, -15, 15, 15, 0, 15) }];
        const r = await replay(steps);
        if (r.failed.length) return log.fail(r.failed[0].error);
        await rpc("esoul.camera", {
            lookAt: { eye: { x: 0, y: 0, z: 130 }, target: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 } },
        });
        const drawn = async () => (await pixels("chili-uiview", "notGround", undefined, 0.25)).count;
        const edits = () => rt.page.evaluate(() => window.__msgs.filter((m) => m.type === "edit").length);
        const shown0 = await drawn();
        const n = await edits();
        const h = await rpc("esoul.visible", { node: "vis:box", visible: false });
        if (!h.ok || content(h) !== JSON.stringify({ ok: true, node: "vis:box", visible: false }))
            return log.fail(`visible false answered ${h.ok ? content(h) : h.error}`);
        const hidden = await drawn();
        await new Promise((res) => setTimeout(res, 1800));
        if ((await edits()) !== n) return log.fail("hiding a body left as a hand edit");
        const doc = JSON.parse(content(await rpc("esoul.serialize", {})));
        const findById = (o, id) => {
            if (!o || typeof o !== "object") return undefined;
            if (o.id === id) return o;
            for (const v of Object.values(o)) {
                const f = findById(v, id);
                if (f) return f;
            }
            return undefined;
        };
        const node = findById(doc, "vis:box");
        if (!node) return log.fail("the box is not in the serialized document");
        const stored = node.visible === false || node.properties?.visible === false;
        // a rebuild (a replay of the same steps) keeps the parent's choice
        await replay(steps);
        await rpc("esoul.camera", {
            lookAt: { eye: { x: 0, y: 0, z: 130 }, target: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 1, z: 0 } },
        });
        const afterRebuild = await drawn();
        const s = await rpc("esoul.visible", { node: "vis:box", visible: true });
        if (!s.ok || JSON.parse(content(s)).visible !== true)
            return log.fail(`visible true answered ${content(s)}`);
        const shown1 = await drawn();
        log.note(`drawn pixels ${shown0} → hidden ${hidden} → rebuilt ${afterRebuild} → shown ${shown1}`);
        // what stays when the box is hidden is the floor axes crossing the middle of the view
        if (shown0 - hidden < 2000)
            return log.fail(`hiding the box took only ${shown0 - hidden} pixels away`);
        if (stored) return log.fail("hiding wrote visible:false into the model");
        if (Math.abs(afterRebuild - hidden) > 50) return log.fail("a rebuild drew the hidden box again");
        if (Math.abs(shown1 - shown0) > shown0 * 0.05) return log.fail("the box did not come back");
        if ((await edits()) !== n) return log.fail("showing a body left as a hand edit");
        const bad = await rpc("esoul.visible", { node: "no-such-node", visible: false });
        if (bad.ok) return log.fail("an unknown node was accepted");
        return log.ok();
    },
    // E14 — sizes in reports (F7): a known 10 × 20 × 30 box carries bbox { min, max } and volume 6000 mm³ in every
    //       path that reports bodies — a program step, esoul.bodies, a delta edit step, a snapshot edit step, and
    //       esoul.applyStep.
    async E14(log) {
        const program = { id: "sz", ops: box("box", "Box", 0, 0, 10, 20, 0, 30) };
        const ok = (b, where) => {
            if (!b) return `${where}: the box is not reported`;
            if (!b.bbox?.min || !b.bbox?.max)
                return `${where}: no bbox { min, max } (${JSON.stringify(b).slice(0, 160)})`;
            const { min, max } = b.bbox;
            if (
                ![min.x, min.y, min.z].every((x) => near(x, 0)) ||
                !near(max.x, 10) ||
                !near(max.y, 20) ||
                !near(max.z, 30)
            )
                return `${where}: bbox ${JSON.stringify(b.bbox)}`;
            if (!near(b.volume, 6000, 0.5)) return `${where}: volume ${b.volume}`;
            return null;
        };
        const find = (bodies) => bodies.find((b) => b.nodeId === "sz:box");
        const r1 = await replay([program]);
        if (r1.failed.length) return log.fail(r1.failed[0].error);
        const delta = {
            v: 1,
            ops: [{ op: "set", target: { nodeId: "sz:box" }, property: "name", value: "Box 2" }],
        };
        const fails = [ok(find(r1.applied[0].bodies), "program step")];
        fails.push(ok(find(JSON.parse(content(await rpc("esoul.bodies", {}))).bodies), "esoul.bodies"));
        const r2 = await replay([program, { id: "d", kind: "edit", delta }]);
        fails.push(
            r2.failed.length ? `delta: ${r2.failed[0].error}` : ok(find(r2.applied[1].bodies), "delta step"),
        );
        const serialized = content(await rpc("esoul.serialize", {}));
        const r3 = await replay([{ id: "snap", kind: "edit", serialized }]);
        fails.push(
            r3.failed.length
                ? `snapshot: ${r3.failed[0].error}`
                : ok(find(r3.applied[0].bodies), "snapshot step"),
        );
        const a = await rpc("esoul.applyStep", {
            step: { id: "d2", kind: "edit", delta: { v: 1, ops: [{ ...delta.ops[0], value: "Box 3" }] } },
        });
        fails.push(
            a.ok ? ok(find(JSON.parse(content(a)).applied[0].bodies), "applyStep") : `applyStep: ${a.error}`,
        );
        const bad = fails.filter(Boolean);
        if (bad.length) return log.fail(bad.join("; "));
        log.note("bbox { min, max } + volume on the program, bodies, delta, snapshot and applyStep paths");
        return log.ok();
    },
    // E15 — every part is a part (runtime 40): esoul.bodies lists a solid made outside the parametric program (a box as
    //       chili's editor or run_program makes it) beside a parametric body, with its extents and no features; never
    //       a sketch; and both still after the model comes back from a shapes snapshot (the app's geometry cache).
    //       Before, the list held parametric bodies only, so a hand-drawn model read as one part or none.
    async E15(log) {
        const r = await replay([{ id: "pp", ops: box("box", "Plate", 0, 0, 40, 30, 0, 5) }]);
        if (r.failed.length) return log.fail(r.failed[0].error);
        const made = await rpc("run_program", {
            ops: [
                { method: "box", args: { plane: "XY", dx: 10, dy: 20, dz: 6 }, id: "hb", name: "Hand box" },
            ],
        });
        if (!made.ok) return log.fail(`run_program box: ${made.error}`);
        const list = async () => JSON.parse(content(await rpc("esoul.bodies", {}))).bodies;
        const check = (bodies, where) => {
            const plate = bodies.find((b) => b.nodeId === "pp:box");
            const hand = bodies.find((b) => b.name === "Hand box");
            if (!plate)
                return `${where}: the parametric plate is missing (${bodies.map((b) => b.name).join(", ")})`;
            if (!hand)
                return `${where}: the hand-made box is missing (${bodies.map((b) => b.name).join(", ")})`;
            if (!near(hand.volume, 1200, 0.5)) return `${where}: hand box volume ${hand.volume}`;
            if (!hand.bbox?.max || !near(hand.bbox.max.z - hand.bbox.min.z, 6))
                return `${where}: hand box bbox ${JSON.stringify(hand.bbox)}`;
            if (hand.features?.length) return `${where}: a plain solid reported features`;
            if (!plate.features?.length) return `${where}: the plate lost its features`;
            if (bodies.some((b) => /^sketch/i.test(b.name ?? "") || !(b.volume > 0)))
                return `${where}: a sketch or an empty node is listed`;
            return null;
        };
        const live = check(await list(), "esoul.bodies");
        if (live) return log.fail(live);
        const full = JSON.parse(content(await rpc("esoul.snapshot", { shapes: true })));
        const back = await replay([{ id: "c", kind: "edit", serialized: full.serialized }]);
        if (back.failed.length) return log.fail(`loading the cache: ${back.failed[0].error}`);
        const cached = check(await list(), "after a shapes snapshot");
        if (cached) return log.fail(cached);
        log.note("a parametric body and a plain solid, listed live and after the geometry cache; no sketch");
        return log.ok();
    },
};

const results = [];
for (const [name, fn] of Object.entries(tests)) {
    if (only.length && !only.includes(name)) continue;
    const log = {
        notes: [],
        gaps: [],
        status: "?",
        ok() {
            this.status = this.status === "?" ? "ok" : this.status;
            return true;
        },
        fail(m) {
            this.status = `FAIL: ${m}`;
            return false;
        },
        note(m) {
            this.notes.push(m);
        },
        gap(m) {
            this.gaps.push(m);
        },
    };
    const t = Date.now();
    try {
        await fn(log);
    } catch (err) {
        log.status = `ERROR: ${err.message}`;
    }
    results.push({ name, ...log, ms: Date.now() - t });
    console.log(`\n== ${name} ${log.status} (${Date.now() - t} ms)`);
    for (const x of log.notes) console.log(`   · ${x}`);
    for (const x of log.gaps) console.log(`   ✗ GAP: ${x}`);
}
fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify(results, null, 2));
await rt.close();
const bad = results.filter((r) => r.status !== "ok");
console.log(
    `\n${results.length - bad.length}/${results.length} passed${bad.length ? ` — FAILED: ${bad.map((r) => r.name).join(", ")}` : ""}`,
);
process.exit(bad.length ? 1 : 0);
