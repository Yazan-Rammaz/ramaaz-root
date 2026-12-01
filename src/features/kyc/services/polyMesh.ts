/**
 * The face mesh's geometry and drawing (2026-12-01) — a glowing, low-poly 3D
 * wireframe: light blue triangles, a faint lit point at every vertex, the eyes
 * glowing, and stars twinkling on random vertices.
 *
 * Shared by the two places a face wears it, so they can never drift apart:
 *   - `FaceMesh`    over the live camera, carried by landmarks every frame;
 *   - `VerdictMesh` over the frozen frame while the check runs and answers.
 *
 * ── The geometry ────────────────────────────────────────────────────────────
 * A few hundred of MediaPipe's landmarks, chosen where a face has its shape —
 * the outline, the eyes, the brows, the nose, the mouth, and a sparse spread
 * over the cheeks and forehead — joined into triangles ONCE (Delaunay) and then
 * carried by the landmarks. A mesh re-triangulated per frame would flicker as
 * edges flipped.
 *
 * ── Why it reads as 3D ──────────────────────────────────────────────────────
 * Every landmark has a depth (`z`). Each line and point is lit by how near that
 * part of the face is — the nose and cheeks bright, the sides fading as they
 * turn away — which wraps the wire round the face instead of laying it flat.
 *
 * Positions everywhere here are flat x,y,z triples per landmark (`Float32Array`,
 * landmark i at 3i), x,y in whatever 0..1 space the caller maps from.
 */

import { ringOrder, withAlpha, type Edges } from '@/features/kyc/services/faceMesh';

/** The wire's blue — light, so it reads as fine light rather than paint. */
export const MESH_BLUE = '#96CDFF';
/** The stars' green — light, a glow rather than a fill. */
export const STAR_GREEN = '#A6F5BD';
/** The stars' red, for a refusal on the verdict screen — light as well. */
export const STAR_RED = '#FFA59E';

/** How long the mesh takes to be sketched onto a face (ms). */
export const SKETCH_MS = 1400;

/** How many stars twinkle at once, and how long each lives (ms). */
export const STAR_COUNT = 20;
export const STAR_MIN_MS = 850;
export const STAR_MAX_MS = 2200;
/** A star's core, in CSS px. */
const STAR_RADIUS = 2.2;

/*
 * Landmarks besides the features' own contours: the nose's ridge, wings and tip,
 * and a sparse spread over the cheeks, jaw and forehead so the larger planes of
 * the face get larger triangles.
 */
const EXTRA_POINTS = [
    // Nose
    1, 2, 4, 5, 6, 19, 94, 97, 98, 326, 327, 168, 195, 197, 48, 278, 64, 294, 115, 344, 220, 440, 45, 275, 51, 281,
    // Forehead
    10, 151, 9, 8, 109, 338, 67, 297, 104, 333, 69, 299, 108, 337,
    // Cheeks
    50, 280, 101, 330, 36, 266, 205, 425, 187, 411, 123, 352, 116, 345, 147, 376, 117, 346, 118, 347,
    // Jaw and chin
    192, 416, 207, 427, 214, 434, 135, 364, 169, 394, 170, 395, 140, 369, 32, 262, 208, 428, 199, 175, 200, 18,
    201, 421, 57, 287, 43, 273, 106, 335, 182, 406,
];

/** Iris centres, when the model returns them (478 landmarks) — where the eyes glow. */
const IRIS_CENTRES = [468, 473];

/** The landmark sets the mesh is built from, from the model's own constants. */
export interface Contours {
    oval: number[];
    features: number[];
    eyes: [number[], number[]];
}

/** Read once from the module the landmarker already loaded (a cache hit). */
export async function loadContours(): Promise<Contours> {
    const { FaceLandmarker: L } = await import('@mediapipe/tasks-vision');
    const ids = (e: Edges) => [...new Set(e.flatMap(({ start, end }) => [start, end]))];
    return {
        oval: ringOrder(L.FACE_LANDMARKS_FACE_OVAL as Edges),
        features: [
            ...ids(L.FACE_LANDMARKS_LEFT_EYE as Edges),
            ...ids(L.FACE_LANDMARKS_RIGHT_EYE as Edges),
            ...ids(L.FACE_LANDMARKS_LEFT_EYEBROW as Edges),
            ...ids(L.FACE_LANDMARKS_RIGHT_EYEBROW as Edges),
            ...ids(L.FACE_LANDMARKS_LIPS as Edges),
        ],
        eyes: [ids(L.FACE_LANDMARKS_LEFT_EYE as Edges), ids(L.FACE_LANDMARKS_RIGHT_EYE as Edges)],
    };
}

/**
 * The mesh as built: which landmarks (`ids`), and the edges between them as
 * pairs of indices into `ids` — ordered from the middle of the face outward, so
 * anything that draws a SHARE of them (the verdict's reveal) spreads from the
 * centre.
 */
export interface Topology {
    ids: number[];
    edges: number[];
}

/**
 * Bowyer–Watson Delaunay triangulation of `n` x,y pairs. Returns index triples.
 * Run once per face, on ~200 points, so the simple O(n²) form is fine.
 */
function delaunay(pts: Float32Array, n: number): number[] {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < n; i++) {
        minX = Math.min(minX, pts[i * 2]);
        maxX = Math.max(maxX, pts[i * 2]);
        minY = Math.min(minY, pts[i * 2 + 1]);
        maxY = Math.max(maxY, pts[i * 2 + 1]);
    }
    const d = Math.max(maxX - minX, maxY - minY) * 20;
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const P = Array.from({ length: n }, (_, i) => [pts[i * 2], pts[i * 2 + 1]] as [number, number]);
    P.push([cx - d, cy - d], [cx + d, cy - d], [cx, cy + d]);

    type Tri = { a: number; b: number; c: number; x: number; y: number; r2: number };
    const circum = (a: number, b: number, c: number): Tri => {
        const [ax, ay] = P[a];
        const [bx, by] = P[b];
        const [qx, qy] = P[c];
        const dd = 2 * (ax * (by - qy) + bx * (qy - ay) + qx * (ay - by)) || 1e-12;
        const ux =
            ((ax * ax + ay * ay) * (by - qy) + (bx * bx + by * by) * (qy - ay) + (qx * qx + qy * qy) * (ay - by)) / dd;
        const uy =
            ((ax * ax + ay * ay) * (qx - bx) + (bx * bx + by * by) * (ax - qx) + (qx * qx + qy * qy) * (bx - ax)) / dd;
        return { a, b, c, x: ux, y: uy, r2: (ax - ux) ** 2 + (ay - uy) ** 2 };
    };

    let tris: Tri[] = [circum(n, n + 1, n + 2)];
    for (let i = 0; i < n; i++) {
        const [px, py] = P[i];
        const bad: Tri[] = [];
        const keep: Tri[] = [];
        for (const t of tris) ((px - t.x) ** 2 + (py - t.y) ** 2 < t.r2 ? bad : keep).push(t);
        // The hole's boundary: edges that belong to exactly one bad triangle.
        const ends = new Map<string, [number, number]>();
        const seen = new Map<string, number>();
        for (const t of bad) {
            for (const [u, v] of [
                [t.a, t.b],
                [t.b, t.c],
                [t.c, t.a],
            ]) {
                const k = u < v ? `${u},${v}` : `${v},${u}`;
                seen.set(k, (seen.get(k) ?? 0) + 1);
                ends.set(k, [u, v]);
            }
        }
        for (const [k, [u, v]] of ends) if (seen.get(k) === 1) keep.push(circum(u, v, i));
        tris = keep;
    }
    const out: number[] = [];
    for (const t of tris) if (t.a < n && t.b < n && t.c < n) out.push(t.a, t.b, t.c);
    return out;
}

/** Point in polygon, even–odd. */
function inside(x: number, y: number, poly: [number, number][]): boolean {
    let hit = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, yi] = poly[i];
        const [xj, yj] = poly[j];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
    }
    return hit;
}

/** Build the triangles from one face's landmarks. */
export function buildTopology(pos: Float32Array, c: Contours): Topology | null {
    const ids = [...new Set([...c.oval, ...c.features, ...EXTRA_POINTS])].filter((i) => i * 3 + 2 < pos.length);
    if (ids.length < 3) return null;
    const flat = new Float32Array(ids.length * 2);
    ids.forEach((id, k) => {
        flat[k * 2] = pos[id * 3];
        flat[k * 2 + 1] = pos[id * 3 + 1];
    });
    const tris = delaunay(flat, ids.length);
    // Only triangles inside the face's outline: Delaunay fills the convex hull,
    // which bridges across the dips between chin and cheeks.
    const oval = c.oval.filter((id) => id * 3 < pos.length).map((id) => [pos[id * 3], pos[id * 3 + 1]] as [number, number]);
    let mx = 0;
    let my = 0;
    for (let k = 0; k < ids.length; k++) {
        mx += flat[k * 2];
        my += flat[k * 2 + 1];
    }
    mx /= ids.length;
    my /= ids.length;

    const seen = new Set<string>();
    const order: [number, number, number][] = [];
    for (let t = 0; t < tris.length; t += 3) {
        const [a, b, q] = [tris[t], tris[t + 1], tris[t + 2]];
        const gx = (flat[a * 2] + flat[b * 2] + flat[q * 2]) / 3;
        const gy = (flat[a * 2 + 1] + flat[b * 2 + 1] + flat[q * 2 + 1]) / 3;
        if (!inside(gx, gy, oval)) continue;
        for (const [u, v] of [
            [a, b],
            [b, q],
            [q, a],
        ]) {
            const k = u < v ? `${u},${v}` : `${v},${u}`;
            if (seen.has(k)) continue;
            seen.add(k);
            const ex = (flat[u * 2] + flat[v * 2]) / 2 - mx;
            const ey = (flat[u * 2 + 1] + flat[v * 2 + 1]) / 2 - my;
            order.push([ex * ex + ey * ey, u, v]);
        }
    }
    if (!order.length) return null;
    // Centre outward.
    order.sort((p, q) => p[0] - q[0]);
    return { ids, edges: order.flatMap(([, u, v]) => [u, v]) };
}

/** A soft round glow, drawn once and stamped — far cheaper than a gradient per point. */
export function makeGlow(size = 64): HTMLCanvasElement {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d')!;
    const r = size / 2;
    const grad = g.createRadialGradient(r, r, 0, r, r, r);
    grad.addColorStop(0, 'rgba(240, 250, 255, 1)');
    grad.addColorStop(0.18, 'rgba(200, 228, 255, 0.85)');
    grad.addColorStop(0.5, 'rgba(150, 205, 255, 0.25)');
    grad.addColorStop(1, 'rgba(150, 205, 255, 0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    return c;
}

/** Where a landmark is on the canvas, and how near the camera (1 nearest, 0 farthest). */
export interface MeshView {
    X: (id: number) => number;
    Y: (id: number) => number;
    near: (id: number) => number;
}

/** A view of `pos` mapped by `map` (0..1 → canvas px), lit by its own depth range. */
export function meshView(pos: Float32Array, ids: number[], map: (x: number, y: number) => [number, number]): MeshView {
    let zMin = Infinity;
    let zMax = -Infinity;
    for (const id of ids) {
        const z = pos[id * 3 + 2];
        if (z < zMin) zMin = z;
        if (z > zMax) zMax = z;
    }
    const span = zMax - zMin || 1;
    return {
        X: (id) => map(pos[id * 3], pos[id * 3 + 1])[0],
        Y: (id) => map(pos[id * 3], pos[id * 3 + 1])[1],
        near: (id) => 1 - (pos[id * 3 + 2] - zMin) / span,
    };
}

/**
 * The wire, edges [from, to) in one colour. Bucketed by depth so each bucket is
 * one path — four strokes, not hundreds — and each is drawn twice: a faint wider
 * pass for the glow and a hairline for the line, instead of `shadowBlur`, which
 * is a blur pass per draw.
 */
export function drawWire(
    ctx: CanvasRenderingContext2D,
    topo: Topology,
    v: MeshView,
    o: {
        dpr: number;
        lineWidth: number;
        colour: string;
        alpha?: number;
        from?: number;
        to?: number;
        /**
         * Draw the mesh as if being SKETCHED, 0..1 (2026-12-01): each line grows
         * from one end to the other, the lines starting one after another from the
         * middle of the face outward (the topology's order), overlapping so it
         * reads as one continuous drawing. Omitted, every line is whole.
         */
        sketch?: number;
        /**
         * Extra light on a line, 0..1, from an effect passing over it — the checking
         * state's waves and scan beam (VerdictMesh). Lit lines draw brighter and a
         * little thicker, on top of their depth.
         */
        boost?: (p: number, q: number) => number;
    },
): void {
    const { ids, edges } = topo;
    const from = o.from ?? 0;
    const to = Math.min(o.to ?? edges.length, edges.length);
    if (to <= from || o.sketch === 0) return;
    const count = edges.length / 2;
    /** Each line's share of the whole sketch — long enough to overlap many others. */
    const STROKE = 0.18;
    // More brightness steps when an effect is lighting lines, so it reads smooth.
    const BUCKETS = o.boost ? 8 : 4;
    ctx.lineCap = 'round';
    for (let b = 0; b < BUCKETS; b++) {
        ctx.beginPath();
        let any = false;
        for (let e = from; e < to; e += 2) {
            let grown = 1;
            if (o.sketch !== undefined && o.sketch < 1) {
                const start = ((e / 2) / count) * (1 - STROKE);
                grown = Math.min(1, Math.max(0, (o.sketch - start) / STROKE));
                if (grown <= 0) continue;
            }
            const p = ids[edges[e]];
            const q = ids[edges[e + 1]];
            const d = Math.min(1, ((v.near(p) + v.near(q)) / 2) * (o.boost ? 0.55 : 1) + (o.boost ? o.boost(p, q) : 0));
            if (Math.min(BUCKETS - 1, Math.floor(d * BUCKETS)) !== b) continue;
            const px = v.X(p);
            const py = v.Y(p);
            ctx.moveTo(px, py);
            ctx.lineTo(px + (v.X(q) - px) * grown, py + (v.Y(q) - py) * grown);
            any = true;
        }
        if (!any) continue;
        const depth = (b + 0.5) / BUCKETS;
        const alpha = (0.12 + 0.4 * depth) * (o.alpha ?? 1);
        ctx.strokeStyle = withAlpha(o.colour, alpha * 0.25);
        ctx.lineWidth = Math.max(1, o.lineWidth * o.dpr * (1.5 + depth * 0.8));
        ctx.stroke();
        ctx.strokeStyle = withAlpha(o.colour, alpha);
        ctx.lineWidth = Math.max(0.5, o.lineWidth * o.dpr * (0.4 + depth * 0.3));
        ctx.stroke();
    }
}

/** A faint lit point at every vertex, brighter where nearer; and the eyes glowing. */
export function drawPoints(
    ctx: CanvasRenderingContext2D,
    topo: Topology,
    v: MeshView,
    o: {
        dpr: number;
        glow: HTMLCanvasElement;
        contours: Contours | null;
        landmarks: number;
        alpha?: number;
        /** Extra light on a point, 0..1 — see `drawWire`'s `boost`. */
        boost?: (id: number) => number;
    },
): void {
    const a = o.alpha ?? 1;
    const dot = 5 * o.dpr;
    for (const id of topo.ids) {
        const d = v.near(id);
        const lit = o.boost ? o.boost(id) : 0;
        ctx.globalAlpha = Math.min(1, (0.15 + 0.4 * d + 0.7 * lit) * a);
        const s = dot * (0.7 + d * 0.5 + lit * 1.4);
        ctx.drawImage(o.glow, v.X(id) - s / 2, v.Y(id) - s / 2, s, s);
    }
    const eyes: [number, number][] =
        o.landmarks > IRIS_CENTRES[1]
            ? IRIS_CENTRES.map((id) => [v.X(id), v.Y(id)])
            : (o.contours?.eyes ?? []).map((set) => [
                  set.reduce((s, id) => s + v.X(id), 0) / set.length,
                  set.reduce((s, id) => s + v.Y(id), 0) / set.length,
              ]);
    // Sized from the face: a share of the distance between the eyes.
    if (eyes.length === 2) {
        const s = Math.hypot(eyes[0][0] - eyes[1][0], eyes[0][1] - eyes[1][1]) * 0.75;
        ctx.globalAlpha = 0.55 * a;
        for (const [ex, ey] of eyes) ctx.drawImage(o.glow, ex - s / 2, ey - s / 2, s, s);
    }
    ctx.globalAlpha = 1;
}

/** One star: which vertex (index into `ids`), whether it is coloured, and its life. */
export interface Star {
    at: number;
    coloured: boolean;
    born: number;
    life: number;
}

/**
 * The stars: STAR_COUNT on random vertices, each flaring and fading over its own
 * life, then respawning somewhere else — no path, no travel.
 *
 * `share` of them glow in `colour` (light green, or light red on a refusal),
 * scattered over the whole face; the rest are white. Decided at each star's
 * birth and kept for its life, so none changes colour mid-flare.
 */
export function drawStars(
    ctx: CanvasRenderingContext2D,
    stars: Star[],
    topo: Topology,
    v: MeshView,
    o: { now: number; dpr: number; share: number; colour: string; alpha?: number },
): void {
    const { ids } = topo;
    const a = o.alpha ?? 1;
    const pick = () => Math.floor(Math.random() * ids.length);
    const life = () => STAR_MIN_MS + Math.random() * (STAR_MAX_MS - STAR_MIN_MS);
    while (stars.length < STAR_COUNT) {
        // Born into the PAST, so the first set is already mid-life at different
        // points rather than all flaring together.
        stars.push({ at: pick(), coloured: Math.random() < o.share, born: o.now - Math.random() * STAR_MAX_MS, life: life() });
    }
    const core = STAR_RADIUS * o.dpr;
    for (const star of stars) {
        const t = (o.now - star.born) / star.life;
        if (t >= 1 || star.at >= ids.length) {
            star.at = pick();
            star.coloured = Math.random() < o.share;
            star.born = o.now;
            star.life = life();
            continue;
        }
        // Dark for most of its life, bright only briefly.
        const flare = Math.pow(Math.sin(t * Math.PI), 1.6);
        if (flare < 0.02) continue;
        const px = v.X(ids[star.at]);
        const py = v.Y(ids[star.at]);

        const halo = ctx.createRadialGradient(px, py, 0, px, py, core * 4);
        halo.addColorStop(0, star.coloured ? withAlpha(o.colour, 0.5 * flare * a) : `rgba(228, 243, 255, ${0.45 * flare * a})`);
        halo.addColorStop(1, star.coloured ? withAlpha(o.colour, 0) : 'rgba(190, 222, 255, 0)');
        ctx.fillStyle = halo;
        ctx.beginPath();
        ctx.arc(px, py, core * 4, 0, Math.PI * 2);
        ctx.fill();

        // A four-pointed star, growing as it brightens.
        const arm = core * (1 + flare * 2.6);
        const waist = core * 0.36;
        ctx.beginPath();
        ctx.moveTo(px, py - arm);
        ctx.lineTo(px + waist, py - waist);
        ctx.lineTo(px + arm, py);
        ctx.lineTo(px + waist, py + waist);
        ctx.lineTo(px, py + arm);
        ctx.lineTo(px - waist, py + waist);
        ctx.lineTo(px - arm, py);
        ctx.lineTo(px - waist, py - waist);
        ctx.closePath();
        ctx.fillStyle = star.coloured
            ? withAlpha(o.colour, (0.4 + 0.6 * flare) * a)
            : `rgba(255, 255, 255, ${(0.3 + 0.7 * flare) * a})`;
        ctx.fill();
    }
}
