/// <reference lib="webworker" />

type Point = { x: number; y: number };

type WorkerRequest =
    | { type: 'init'; opencvUrl: string }
    | {
          type: 'process';
          frameId: number;
          width: number;
          height: number;
          rgbaBuffer: ArrayBuffer;
          minAreaRatio: number;
          /** Min interior content density to accept the quad as a real ID/passport.
           *  Lower for the back side (backs can be sparse). */
          minInteriorDensity: number;
      }
    | {
          type: 'capture';
          requestId: number;
          width: number;
          height: number;
          rgbaBuffer: ArrayBuffer;
          corners: [Point, Point, Point, Point];
          jpegQuality: number;
          maxOutputWidth: number | null;
      };

type ProcessResponse =
    | { type: 'ready' }
    | {
          type: 'processResult';
          frameId: number;
          detected: false;
      }
    | {
          type: 'processResult';
          frameId: number;
          detected: true;
          corners: [Point, Point, Point, Point];
      }
    | {
          type: 'captureResult';
          requestId: number;
          imageDataUrl: string | null;
          error?: string;
      }
    | {
          type: 'error';
          error: string;
      };

type OpenCvNamespace = {
    onRuntimeInitialized?: () => void;
    Mat: new (...args: unknown[]) => OpenCvMat;
    MatVector: new () => OpenCvMatVector;
    Size: new (width: number, height: number) => OpenCvSize;
    Scalar: new (v0?: number, v1?: number, v2?: number, v3?: number) => OpenCvScalar;
    Point: new (x: number, y: number) => OpenCvPoint;
    matFromArray: (rows: number, cols: number, type: number, arr: number[]) => OpenCvMat;
    cvtColor: (src: OpenCvMat, dst: OpenCvMat, code: number) => void;
    GaussianBlur: (
        src: OpenCvMat,
        dst: OpenCvMat,
        ksize: OpenCvSize,
        sigmaX: number,
        sigmaY: number,
        borderType: number,
    ) => void;
    Canny: (
        src: OpenCvMat,
        dst: OpenCvMat,
        threshold1: number,
        threshold2: number,
        apertureSize?: number,
        L2gradient?: boolean,
    ) => void;
    getStructuringElement: (shape: number, ksize: OpenCvSize) => OpenCvMat;
    dilate: (
        src: OpenCvMat,
        dst: OpenCvMat,
        kernel: OpenCvMat,
        anchor: OpenCvPoint,
        iterations: number,
    ) => void;
    findContours: (
        image: OpenCvMat,
        contours: OpenCvMatVector,
        hierarchy: OpenCvMat,
        mode: number,
        method: number,
    ) => void;
    contourArea: (contour: OpenCvMat, oriented?: boolean) => number;
    arcLength: (curve: OpenCvMat, closed: boolean) => number;
    approxPolyDP: (
        curve: OpenCvMat,
        approxCurve: OpenCvMat,
        epsilon: number,
        closed: boolean,
    ) => void;
    isContourConvex: (contour: OpenCvMat) => boolean;
    getPerspectiveTransform: (src: OpenCvMat, dst: OpenCvMat) => OpenCvMat;
    warpPerspective: (
        src: OpenCvMat,
        dst: OpenCvMat,
        m: OpenCvMat,
        dsize: OpenCvSize,
        flags?: number,
        borderMode?: number,
        borderValue?: OpenCvScalar,
    ) => void;
    COLOR_RGBA2GRAY: number;
    COLOR_RGBA2RGB: number;
    COLOR_RGB2RGBA: number;
    CV_8UC4: number;
    CV_32FC2: number;
    RETR_LIST: number;
    CHAIN_APPROX_SIMPLE: number;
    MORPH_RECT: number;
    INTER_LINEAR: number;
    BORDER_REPLICATE: number;
    BORDER_DEFAULT: number;
    bilateralFilter: (
        src: OpenCvMat,
        dst: OpenCvMat,
        d: number,
        sigmaColor: number,
        sigmaSpace: number,
        borderType?: number,
    ) => void;
    convertScaleAbs: (src: OpenCvMat, dst: OpenCvMat, alpha?: number, beta?: number) => void;
};

type OpenCvMat = {
    rows: number;
    cols: number;
    data: Uint8Array;
    data32S: Int32Array;
    delete: () => void;
};

type OpenCvMatVector = {
    size: () => number;
    get: (index: number) => OpenCvMat;
    delete: () => void;
};

type OpenCvSize = unknown;
type OpenCvPoint = unknown;
type OpenCvScalar = unknown;

let cv: OpenCvNamespace | null = null;
let cvReadyPromise: Promise<void> | null = null;

function postMessageSafe(message: ProcessResponse): void {
    postMessage(message);
}

function ensureCvReady(opencvUrl: string): Promise<void> {
    if (cvReadyPromise) return cvReadyPromise;

    cvReadyPromise = new Promise<void>((resolve, reject) => {
        try {
            importScripts(opencvUrl);
            const maybeCv = (self as unknown as { cv?: OpenCvNamespace }).cv;
            if (!maybeCv) {
                reject(new Error('OpenCV failed to load in worker.'));
                return;
            }

            cv = maybeCv;
            if (typeof cv.onRuntimeInitialized === 'function') {
                const prev = cv.onRuntimeInitialized;
                cv.onRuntimeInitialized = () => {
                    prev();
                    resolve();
                };
            } else {
                resolve();
            }
        } catch (error) {
            reject(error instanceof Error ? error : new Error('Failed to initialize OpenCV.'));
        }
    });

    return cvReadyPromise;
}

function orderCorners(points: Point[]): [Point, Point, Point, Point] {
    const sums = points.map((p) => p.x + p.y);
    const diffs = points.map((p) => p.x - p.y);

    const topLeft = points[sums.indexOf(Math.min(...sums))];
    const bottomRight = points[sums.indexOf(Math.max(...sums))];
    const topRight = points[diffs.indexOf(Math.max(...diffs))];
    const bottomLeft = points[diffs.indexOf(Math.min(...diffs))];

    return [topLeft, topRight, bottomRight, bottomLeft];
}

// ── Card-shape selection constants ───────────────────────────────────────────
// An ID-1 card is 85.6 × 54 mm → 1.586:1; a passport (open) ≈ 1.42:1. When the
// card is held at an angle the *apparent* aspect of the detected quad shrinks,
// so the accepted band is deliberately wider than the physical ratio.
//
// Why this matters: a laptop's fixed wide-FOV webcam frames the whole desk, so
// the LARGEST 4-corner quad is frequently a monitor / window / book / keyboard,
// not the ID — and those are perfectly still, so they auto-capture instantly.
// Scoring by card-likeness (aspect + centeredness, weighted by area) instead of
// raw area keeps the real ID winning on laptops while not regressing phones
// (where the ID already dominates the frame).
const CARD_ASPECT_MIN = 1.2;
const CARD_ASPECT_MAX = 2.05;
const CARD_ASPECT_IDEAL = 1.55;
const CARD_ASPECT_TOL = 0.5;

/**
 * Card-likeness score for an ordered quad, or null when its aspect ratio isn't
 * card-shaped. Higher = larger, closer to an ID aspect, nearer the frame centre.
 */
function scoreCardQuad(
    ordered: [Point, Point, Point, Point],
    width: number,
    height: number,
    area: number,
): number | null {
    const [tl, tr, br, bl] = ordered;
    const wAvg = (distance(tl, tr) + distance(bl, br)) / 2;
    const hAvg = (distance(tl, bl) + distance(tr, br)) / 2;
    const longSide = Math.max(wAvg, hAvg);
    const shortSide = Math.min(wAvg, hAvg);
    const aspect = shortSide > 0 ? longSide / shortSide : 0;

    // Reject anything that isn't card-shaped (keyboards, windows, portrait
    // paper, square frames, etc.).
    if (aspect < CARD_ASPECT_MIN || aspect > CARD_ASPECT_MAX) return null;

    const areaNorm = area / (width * height);
    const aspectErr = Math.min(1, Math.abs(aspect - CARD_ASPECT_IDEAL) / CARD_ASPECT_TOL);
    const cx = (tl.x + tr.x + br.x + bl.x) / 4;
    const cy = (tl.y + tr.y + br.y + bl.y) / 4;
    const centerErr = Math.min(1, Math.hypot(cx - width / 2, cy - height / 2) / (Math.hypot(width, height) / 2));
    return areaNorm * (1 - 0.7 * aspectErr) * (1 - 0.3 * centerErr);
}

/*
 * ── A card held in a hand (2026-12-02) ──────────────────────────────────────
 * A thumb or fingers across the card's edge break its outline: the contour runs
 * round the finger, so it is no longer a clean convex 4-gon. Either it was thrown
 * away (no detection with the card in a hand), or approxPolyDP rounded it to a
 * quad with a corner pulled out onto the hand (the hand merged into the card).
 *
 * The card's SIDES survive the fingers: long straight runs, even when a finger
 * cuts one in two. So the outline is also rebuilt from them — simplified finely,
 * its segments grouped into straight lines (same direction, same offset: the two
 * halves of a side cut by a thumb join up), the four with the most length taken
 * as the sides, and the corners put where those lines meet. A finger's outline
 * is short and crooked and never wins.
 */
type Line = { nx: number; ny: number; c: number; len: number; angle: number; mx: number; my: number };

/** Two lines' meeting point, or null when (nearly) parallel. */
function meet(a: Line, b: Line): Point | null {
    const det = a.nx * b.ny - a.ny * b.nx;
    if (Math.abs(det) < 1e-6) return null;
    return { x: (a.c * b.ny - b.c * a.ny) / det, y: (a.nx * b.c - b.nx * a.c) / det };
}

/** The card's quad rebuilt from the outline's four longest straight runs (see above). */
function quadFromSides(pts: Point[], perimeter: number): [Point, Point, Point, Point] | null {
    const n = pts.length;
    if (n < 5) return null;
    const groups: Line[] = [];
    const ANGLE_TOL = (9 * Math.PI) / 180;
    const OFFSET_TOL = perimeter * 0.015;
    for (let i = 0; i < n; i += 1) {
        const a = pts[i];
        const b = pts[(i + 1) % n];
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const len = Math.hypot(dx, dy);
        if (len < perimeter * 0.04) continue; // a finger's wiggle, not a side
        // Undirected line: angle in [0, π), normal form nx·x + ny·y = c.
        let angle = Math.atan2(dy, dx);
        if (angle < 0) angle += Math.PI;
        if (angle >= Math.PI) angle -= Math.PI;
        const nx = -Math.sin(angle);
        const ny = Math.cos(angle);
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        const same = groups.find((g) => {
            let d = Math.abs(g.angle - angle);
            d = Math.min(d, Math.PI - d);
            return d < ANGLE_TOL && Math.abs(g.nx * mx + g.ny * my - g.c) < OFFSET_TOL;
        });
        if (same) {
            // Length-weighted: the longer run keeps the line where it is.
            const w = same.len + len;
            same.mx = (same.mx * same.len + mx * len) / w;
            same.my = (same.my * same.len + my * len) / w;
            same.len = w;
            same.c = same.nx * same.mx + same.ny * same.my;
        } else {
            groups.push({ nx, ny, c: nx * mx + ny * my, len, angle, mx, my });
        }
    }
    if (groups.length < 4) return null;
    const sides = groups.sort((p, q) => q.len - p.len).slice(0, 4);
    // Most of the outline must be these four sides — a hand is not a card.
    if (sides.reduce((s, g) => s + g.len, 0) < perimeter * 0.55) return null;
    // In order round the outline's centre, so neighbours meet at the corners.
    const cx = pts.reduce((s, p) => s + p.x, 0) / n;
    const cy = pts.reduce((s, p) => s + p.y, 0) / n;
    sides.sort((p, q) => Math.atan2(p.my - cy, p.mx - cx) - Math.atan2(q.my - cy, q.mx - cx));
    // Neighbouring sides must cross, not run alongside (two of the same edge).
    for (let i = 0; i < 4; i += 1) {
        let d = Math.abs(sides[i].angle - sides[(i + 1) % 4].angle);
        d = Math.min(d, Math.PI - d);
        if (d < Math.PI / 5) return null;
    }
    const corners: Point[] = [];
    for (let i = 0; i < 4; i += 1) {
        const p = meet(sides[i], sides[(i + 1) % 4]);
        if (!p) return null;
        corners.push({ x: Math.round(p.x), y: Math.round(p.y) });
    }
    return orderCorners(corners);
}

/** Area of a quad (shoelace). */
function quadArea(q: [Point, Point, Point, Point]): number {
    let a = 0;
    for (let i = 0; i < 4; i += 1) {
        const p = q[i];
        const r = q[(i + 1) % 4];
        a += p.x * r.y - r.x * p.y;
    }
    return Math.abs(a) / 2;
}

/**
 * One detection pass: blur → Canny → dilate → contours → pick the best card-
 * shaped 4-corner convex quad. This is the original (working) algorithm; the
 * Canny thresholds are passed in so a low-contrast retry can use lower values.
 */
function detectCardQuadPass(
    gray: OpenCvMat,
    width: number,
    height: number,
    minArea: number,
    maxArea: number,
    cannyLow: number,
    cannyHigh: number,
): [Point, Point, Point, Point] | null {
    if (!cv) return null;
    const blurred = new cv.Mat();
    const edges = new cv.Mat();
    const dilated = new cv.Mat();
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    let bestScore = 0;
    let best: [Point, Point, Point, Point] | null = null;
    try {
        cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0, 0, 0);
        cv.Canny(blurred, edges, cannyLow, cannyHigh, 3, false);
        cv.dilate(edges, dilated, kernel, new cv.Point(-1, -1), 1);
        cv.findContours(dilated, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

        for (let i = 0; i < contours.size(); i += 1) {
            const contour = contours.get(i);
            const approx = new cv.Mat();
            try {
                const area = cv.contourArea(contour, false);
                if (area < minArea || area > maxArea) continue;
                const perimeter = cv.arcLength(contour, true);
                cv.approxPolyDP(contour, approx, 0.035 * perimeter, true);
                let ordered: [Point, Point, Point, Point] | null = null;
                let quadAreaPx = area;
                if (approx.rows === 4 && cv.isContourConvex(approx)) {
                    const points: Point[] = [];
                    const raw = approx.data32S;
                    for (let p = 0; p < 4; p += 1) {
                        points.push({ x: raw[p * 2], y: raw[p * 2 + 1] });
                    }
                    ordered = orderCorners(points);
                }
                // Also rebuilt from its sides (quadFromSides): that wins when the
                // outline was no clean quad, or when it gives a card-shaped quad
                // clearly SMALLER than the outline — the outline having taken in a hand.
                const fine = new cv.Mat();
                try {
                    cv.approxPolyDP(contour, fine, 0.008 * perimeter, true);
                    const pts: Point[] = [];
                    const raw = fine.data32S;
                    for (let p = 0; p < fine.rows; p += 1) pts.push({ x: raw[p * 2], y: raw[p * 2 + 1] });
                    const rebuilt = fine.rows > 4 ? quadFromSides(pts, perimeter) : null;
                    if (rebuilt) {
                        const ra = quadArea(rebuilt);
                        const inFrame = rebuilt.every(
                            (p) =>
                                p.x >= -width * 0.02 &&
                                p.y >= -height * 0.02 &&
                                p.x <= width * 1.02 &&
                                p.y <= height * 1.02,
                        );
                        // The card is most of the outline — not a sliver of it, and
                        // not much more than it encloses (a covered corner, filled in).
                        if (inFrame && ra >= area * 0.55 && ra <= area * 1.25 && (!ordered || ra < area * 0.92)) {
                            ordered = rebuilt.map((p) => ({
                                x: Math.max(0, Math.min(width - 1, p.x)),
                                y: Math.max(0, Math.min(height - 1, p.y)),
                            })) as [Point, Point, Point, Point];
                            quadAreaPx = ra;
                        }
                    }
                } finally {
                    fine.delete();
                }
                if (!ordered || quadAreaPx < minArea) continue;
                const score = scoreCardQuad(ordered, width, height, quadAreaPx);
                if (score !== null && score > bestScore) {
                    bestScore = score;
                    best = ordered;
                }
            } finally {
                contour.delete();
                approx.delete();
            }
        }
        return best;
    } finally {
        blurred.delete();
        edges.delete();
        dilated.delete();
        contours.delete();
        hierarchy.delete();
        kernel.delete();
    }
}

// Below this interior luminance spread (std-dev) the region is effectively
// uniform — a blank sheet — and is rejected outright regardless of lighting.
const INTERIOR_MIN_CONTRAST = 6;
// The "busy pixel" gradient floor scales with the interior's own contrast so the
// measure is lighting-invariant (a dim ID and a bright ID score alike). Clamped.
const INTERIOR_FLOOR_K = 0.5;
const INTERIOR_FLOOR_MIN = 14;
const INTERIOR_FLOOR_MAX = 40;

/**
 * Lighting-normalized interior "busyness" of the quad, [0..1]. Text/photo create
 * strong local gradients; a blank page is uniform. We sample the quad's interior
 * (inset so the card border doesn't count), derive a gradient floor from the
 * region's OWN contrast (so dim and bright IDs score the same), and return the
 * fraction of pixels above that floor. A near-uniform region returns 0.
 */
function interiorContentScore(
    grayData: Uint8Array,
    width: number,
    height: number,
    quad: [Point, Point, Point, Point],
): number {
    const xs = quad.map((p) => p.x);
    const ys = quad.map((p) => p.y);
    const bw = Math.max(...xs) - Math.min(...xs);
    const bh = Math.max(...ys) - Math.min(...ys);
    // Inset 18% so the printed border / card edge is excluded from the sample.
    const minX = Math.max(1, Math.floor(Math.min(...xs) + bw * 0.18));
    const maxX = Math.min(width - 2, Math.ceil(Math.max(...xs) - bw * 0.18));
    const minY = Math.max(1, Math.floor(Math.min(...ys) + bh * 0.18));
    const maxY = Math.min(height - 2, Math.ceil(Math.max(...ys) - bh * 0.18));
    if (maxX <= minX || maxY <= minY) return 0;

    // Pass 1 — interior luminance contrast (Welford std-dev) for lighting
    // normalization. Subsample every 2px to keep it cheap.
    let n = 0;
    let mean = 0;
    let m2 = 0;
    for (let y = minY; y <= maxY; y += 2) {
        const row = y * width;
        for (let x = minX; x <= maxX; x += 2) {
            const v = grayData[row + x];
            n += 1;
            const d = v - mean;
            mean += d / n;
            m2 += d * (v - mean);
        }
    }
    const stddev = n > 1 ? Math.sqrt(m2 / (n - 1)) : 0;
    // Uniform region (blank paper) → reject regardless of brightness.
    if (stddev < INTERIOR_MIN_CONTRAST) return 0;

    // Adaptive, lighting-invariant gradient floor.
    const floor = Math.min(INTERIOR_FLOOR_MAX, Math.max(INTERIOR_FLOOR_MIN, INTERIOR_FLOOR_K * stddev));

    // Pass 2 — fraction of interior pixels whose gradient exceeds the floor.
    let total = 0;
    let busy = 0;
    for (let y = minY; y <= maxY; y += 2) {
        const row = y * width;
        for (let x = minX; x <= maxX; x += 2) {
            const i = row + x;
            const gx = Math.abs(grayData[i + 1] - grayData[i - 1]);
            const gy = Math.abs(grayData[i + width] - grayData[i - width]);
            if (gx + gy > floor) busy += 1;
            total += 1;
        }
    }
    return total > 0 ? busy / total : 0;
}

function largestQuadFromFrame(
    width: number,
    height: number,
    rgbaBuffer: ArrayBuffer,
    minAreaRatio: number,
    minInteriorDensity: number,
): [Point, Point, Point, Point] | null {
    if (!cv) return null;

    const rgba = new cv.Mat(height, width, cv.CV_8UC4);
    const gray = new cv.Mat();
    try {
        rgba.data.set(new Uint8Array(rgbaBuffer));
        cv.cvtColor(rgba, gray, cv.COLOR_RGBA2GRAY);

        const minArea = width * height * minAreaRatio;
        const maxArea = width * height * 0.95;

        /*
          ── Contrast ladder, not a single guess ──────────────────────────────
          This used to be ONE pass at Canny(30, 120), even though the pass
          function takes its thresholds as arguments precisely "so a low-contrast
          retry can use lower values" (see its doc comment). The retry was never
          written, so the scanner had exactly one idea of what an edge looks like.

          That is the whole difference against a dedicated scanner app on a dim
          desk or an ID held in a dark room: a fixed hysteresis pair is tuned for
          one lighting level. Above it the card's border is found instantly;
          below it Canny suppresses the border as noise and the frame comes back
          with no quad at all — not a worse quad, NONE — so the brackets never
          leave their resting corners and the screen looks broken while a phone
          camera app two icons away outlines the same card immediately.

          Each rung is tried only if the one before found nothing, so a
          well-lit card still resolves on the first pass and costs exactly what
          it cost before. The extra work is spent only on the frames that were
          previously being thrown away.

          Going lower than this is not free: Canny below ~8 starts promoting
          sensor noise and fabric/wood grain into contours, and the aspect +
          convexity + interior-density gates downstream are what stop those
          becoming false locks. If a real ID is still missed, prefer raising the
          light on the card over adding a fourth rung.
        */
        const CANNY_LADDER: ReadonlyArray<readonly [number, number]> = [
            [30, 120], // normal indoor lighting — the original pass
            [15, 60], // dim room, or a card darker than its background
            [8, 30], // very low contrast: dark desk, ID in shadow, night
        ];

        let best: [Point, Point, Point, Point] | null = null;
        for (const [low, high] of CANNY_LADDER) {
            best = detectCardQuadPass(gray, width, height, minArea, maxArea, low, high);
            if (best) break;
        }

        // Reject the full-frame border (≥3 corners hug the edge) but allow a card
        // whose corner is slightly cut off (≤2 corners at the boundary).
        if (best) {
            const margin = 5;
            const nearEdge = best.filter(
                (p) =>
                    p.x < margin || p.y < margin || p.x > width - margin || p.y > height - margin,
            ).length;
            if (nearEdge >= 3) {
                best = null;
            }
        }

        // CONTENT GATE — lock onto a REAL ID/passport, ignore a blank sheet (or any
        // empty rectangle): the interior must be busy with text/photo. The
        // threshold is lighting-normalized and passed per side (lower for backs,
        // which can be sparse).
        if (best) {
            const density = interiorContentScore(gray.data, width, height, best);
            if (density < minInteriorDensity) {
                best = null;
            }
        }

        return best;
    } finally {
        rgba.delete();
        gray.delete();
    }
}

function distance(a: Point, b: Point): number {
    const dx = a.x - b.x;
    const dy = a.y - b.y;
    return Math.hypot(dx, dy);
}
async function dewarpCapture(
    width: number,
    height: number,
    rgbaBuffer: ArrayBuffer,
    corners: [Point, Point, Point, Point],
    jpegQuality: number,
    maxOutputWidth: number | null,
): Promise<string | null> {
    if (!cv) return null;

    const src = new cv.Mat(height, width, cv.CV_8UC4);
    const [tl, tr, br, bl] = corners;

    const topWidth = distance(tl, tr);
    const bottomWidth = distance(bl, br);
    const leftHeight = distance(tl, bl);
    const rightHeight = distance(tr, br);

    let outputWidth = Math.max(1, Math.round(Math.max(topWidth, bottomWidth)));
    let outputHeight = Math.max(1, Math.round(Math.max(leftHeight, rightHeight)));

    /*
     * ── The document's TRUE shape (2026-12-01) ──────────────────────────────
     * The sides measured in the picture are foreshortened by perspective — most
     * of all with the card held at an angle, or in portrait — so the flattened
     * card came out a little stretched. Documents have fixed shapes: an ID card is
     * 85.6 × 54 mm (1.586), a passport's data page about 125 × 88 mm (1.42). The
     * output is snapped to the nearer one, keeping its longer side and its
     * orientation; a shape far from both is left as measured.
     */
    {
        const long = Math.max(outputWidth, outputHeight);
        const short = Math.min(outputWidth, outputHeight);
        const measured = long / short;
        if (measured >= 1.2 && measured <= 1.95) {
            const ratio = Math.abs(measured - 1.586) <= Math.abs(measured - 1.42) ? 1.586 : 1.42;
            const fixedShort = Math.max(1, Math.round(long / ratio));
            if (outputWidth >= outputHeight) outputHeight = fixedShort;
            else outputWidth = fixedShort;
        }
    }

    if (maxOutputWidth && outputWidth > maxOutputWidth) {
        const scale = maxOutputWidth / outputWidth;
        outputWidth = Math.max(1, Math.round(outputWidth * scale));
        outputHeight = Math.max(1, Math.round(outputHeight * scale));
    }

    const srcQuad = cv.matFromArray(4, 1, cv.CV_32FC2, [
        tl.x,
        tl.y,
        tr.x,
        tr.y,
        br.x,
        br.y,
        bl.x,
        bl.y,
    ]);
    const dstQuad = cv.matFromArray(4, 1, cv.CV_32FC2, [
        0,
        0,
        outputWidth - 1,
        0,
        outputWidth - 1,
        outputHeight - 1,
        0,
        outputHeight - 1,
    ]);

    const matrix = cv.getPerspectiveTransform(srcQuad, dstQuad);
    const dst = new cv.Mat();

    try {
        src.data.set(new Uint8Array(rgbaBuffer));

        // قص الصورة وتسويتها (Dewarping)
        cv.warpPerspective(
            src,
            dst,
            matrix,
            new cv.Size(outputWidth, outputHeight),
            cv.INTER_LINEAR,
            cv.BORDER_REPLICATE,
            new cv.Scalar(0, 0, 0, 255),
        );

        // ── لا فلاتر ولا زيادة سطوع (نستخدم الصورة الطبيعية كما لقطتها الكاميرا) ──
        const canvas = new OffscreenCanvas(outputWidth, outputHeight);
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;

        const imageData = new ImageData(
            new Uint8ClampedArray(dst.data), // أخذنا البيكسلات الخام مباشرة!
            outputWidth,
            outputHeight,
        );
        ctx.putImageData(imageData, 0, 0);

        const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: jpegQuality });
        const reader = new FileReaderSync();
        return reader.readAsDataURL(blob);
    } finally {
        // تنظيف الذاكرة (حذفنا المتغيرات القديمة اللي بطلنا نستخدمها)
        src.delete();
        srcQuad.delete();
        dstQuad.delete();
        matrix.delete();
        dst.delete();
    }
}

addEventListener('message', async (event: MessageEvent<WorkerRequest>) => {
    const data = event.data;

    try {
        if (data.type === 'init') {
            await ensureCvReady(data.opencvUrl);
            postMessageSafe({ type: 'ready' });
            return;
        }

        if (!cv) {
            postMessageSafe({ type: 'error', error: 'OpenCV worker is not initialized.' });
            return;
        }

        if (data.type === 'process') {
            const corners = largestQuadFromFrame(
                data.width,
                data.height,
                data.rgbaBuffer,
                data.minAreaRatio,
                data.minInteriorDensity,
            );

            if (!corners) {
                postMessageSafe({
                    type: 'processResult',
                    frameId: data.frameId,
                    detected: false,
                });
                return;
            }

            postMessageSafe({
                type: 'processResult',
                frameId: data.frameId,
                detected: true,
                corners,
            });
            return;
        }

        if (data.type === 'capture') {
            const imageDataUrl = await dewarpCapture(
                data.width,
                data.height,
                data.rgbaBuffer,
                data.corners,
                data.jpegQuality,
                data.maxOutputWidth,
            );
            postMessageSafe({ type: 'captureResult', requestId: data.requestId, imageDataUrl });
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown worker error';

        if (data.type === 'capture') {
            postMessageSafe({
                type: 'captureResult',
                requestId: data.requestId,
                imageDataUrl: null,
                error: message,
            });
            return;
        }

        postMessageSafe({ type: 'error', error: message });
    }
});

export {};
