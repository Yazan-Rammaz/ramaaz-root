'use client';

import { useEffect, useRef } from 'react';

import {
    CAPTURE_LIVE_MESH,
    CAPTURE_MESH_FILL,
    CAPTURE_MIRROR,
} from '@/features/kyc/config/capture';
import { useFaceLandmarker } from '@/features/kyc/hooks/useFaceLandmarker';
import { coverCrop } from '@/features/kyc/services/faceMesh';
import {
    MESH_BLUE,
    SKETCH_MS,
    STAR_GREEN,
    buildTopology,
    drawPoints,
    drawStars,
    drawWire,
    loadContours,
    makeGlow,
    meshView,
    type Contours,
    type Star,
    type Topology,
} from '@/features/kyc/services/polyMesh';

/**
 * The face mesh over the live camera (2026-12-01): a glowing, low-poly 3D
 * wireframe wrapped on the face, with stars twinkling on it. The geometry and
 * the drawing live in `services/polyMesh`, shared with the verdict screen's
 * mesh (`VerdictMesh`) so the two can never differ; this file carries it on the
 * live landmarks.
 *
 * ── ⚠️ IT CANNOT AFFECT THE CHECK, and that is structural ───────────────────
 * AWS streams the MediaStream TRACK to Rekognition and runs its face-fit test
 * against the stream's own geometry. This is a sibling canvas painting over the
 * top; neither reads it. The capture is `drawImage` on AWS's video element,
 * which reads the decoded frame and ignores everything painted over it. Any
 * change that lets these pixels feed back into the check is a security
 * regression, not a visual one.
 *
 * ── The two clocks ──────────────────────────────────────────────────────────
 * The model runs at `detectFps`; the canvas draws on every animation frame. In
 * between, the landmarks EASE toward the newest ones, so the mesh moves at the
 * display's rate while the network runs at a fraction of it — and the same
 * easing takes out the model's own jitter.
 */
export function FaceMesh({
    videoRef,
    canvasRef,
    matchRef,
    onBounds,
    onFace,
    hidden = false,
}: {
    /**
     * AWS's own <video>. Owned by `LivenessCamera`'s sampling loop, which is
     * the only thing that can find it — the element is created inside the
     * detector's tree and appears asynchronously.
     */
    videoRef: React.RefObject<HTMLVideoElement | null>;
    /**
     * The canvas, owned by the caller.
     *
     * The viewfinder's zoom transforms the video, the glass and this together —
     * they share one coordinate space, so scaling any of them alone tears the
     * overlay off the face it describes. That makes the element the caller's to
     * move.
     */
    canvasRef: React.RefObject<HTMLCanvasElement | null>;
    /**
     * How full AWS's match bar is, 0..1 — read from their own DOM by the
     * caller. That share of the twinkling stars glows green, scattered over the
     * whole face. Their number rather than ours: a gauge that disagreed with the
     * hint beside it would be worse than no gauge.
     */
    matchRef: React.RefObject<number>;
    /**
     * The face's bounding box, in the frame's 0..1 space, reported on every
     * detection — so the glass oval can be exactly the mesh's footprint.
     */
    onBounds?: (b: { cx: number; cy: number; rx: number; ry: number }) => void;
    /**
     * Whether a face is on the camera right now (2026-12-01) — reported when it
     * changes. While it is, the mesh is on it and the caller fades in the glass
     * around it (clear on the face, blurred toward the edges); with no face
     * there is no mesh and no blur.
     */
    onFace?: (present: boolean) => void;
    /**
     * Fade the mesh out, without stopping anything behind it — set while the
     * frame is too dark or too soft to see a face in. A mesh drawn from landmarks
     * on such a frame is either wrong or, worse, says the camera can see you at
     * the moment the screen says it cannot. Only the canvas is faded; detection
     * and `onBounds` keep running.
     */
    hidden?: boolean;
}) {
    const { detect, isReady } = useFaceLandmarker();

    // Kept current for a loop that captured its closure once — written in
    // effects, never during render.
    const readyRef = useRef(isReady);
    const detectRef = useRef(detect);
    const boundsRef = useRef(onBounds);
    const faceRef = useRef(onFace);
    useEffect(() => {
        readyRef.current = isReady;
    }, [isReady]);
    useEffect(() => {
        detectRef.current = detect;
    }, [detect]);
    useEffect(() => {
        boundsRef.current = onBounds;
    }, [onBounds]);
    useEffect(() => {
        faceRef.current = onFace;
    }, [onFace]);

    /** Where every landmark IS and where it is HEADED: x, y (0..1 of the frame) and z. */
    const targetRef = useRef<Float32Array | null>(null);
    const currentRef = useRef<Float32Array | null>(null);
    const lastDetectRef = useRef(0);
    const contoursRef = useRef<Contours | null>(null);
    /** Built once, from the first face — see `buildTopology`. */
    const topologyRef = useRef<Topology | null>(null);
    /** The green share of the stars, eased toward `matchRef`. */
    const fillRef = useRef(0);
    const starsRef = useRef<Star[]>([]);

    useEffect(() => {
        let cancelled = false;
        loadContours()
            .then((c) => {
                if (!cancelled) contoursRef.current = c;
            })
            .catch(() => {
                // Nothing to draw without the contours — the overlay stays empty,
                // as it is before the model loads anyway.
            });
        return () => {
            cancelled = true;
        };
    }, []);

    useEffect(() => {
        if (!CAPTURE_LIVE_MESH.enabled) return;

        let frame = 0;
        const { detectFps, smoothing, lineWidth, maxDpr } = CAPTURE_LIVE_MESH;
        const detectEvery = 1000 / detectFps;
        const glow = makeGlow();

        /*
         * ⚠️ THE MESH MUST NOT OUTLIVE THE PICTURE IT DESCRIBES. When the stream
         * ends, AWS's <video> keeps its size and simply stops advancing, so the
         * mesh would carry on over a black frame. Shorter than
         * `FRAMES_STALLED_MS` in LivenessCamera: gone BEFORE the checking state.
         */
        const STALL_MS = 300;
        let lastShown = -1;
        let lastShownAt = 0;

        /*
         * ── A face, or no mesh (2026-12-01) ─────────────────────────────────
         * The mesh is only ever on a face that is there NOW. When the model has
         * not found one for FACE_LOST_MS it fades out (FADE_MS); when a face is
         * found it is SKETCHED back on, line by line, over SKETCH_MS — never
         * switched on whole. `sketch` is that drawing's progress, `shown` the
         * mesh's opacity.
         */
        const FACE_LOST_MS = 400;
        // In step with the glass fading around it (liveness.css, 700ms).
        const FADE_MS = 700;
        let faceAt = 0;
        let present = false;
        let sketch = 0;
        let shown = 0;
        let last = 0;

        const draw = (now: number) => {
            frame = requestAnimationFrame(draw);

            const canvas = canvasRef.current;
            if (!canvas) return;
            const wipe = () => canvas.getContext('2d')?.clearRect(0, 0, canvas.width, canvas.height);

            const video = videoRef.current;
            if (!video?.videoWidth) {
                wipe();
                return;
            }
            if (video.currentTime !== lastShown) {
                lastShown = video.currentTime;
                lastShownAt = now;
            }
            if (lastShownAt > 0 && now - lastShownAt > STALL_MS) {
                wipe();
                return;
            }

            // Sized to the element's CSS box every frame: the XD-pixel scale can
            // change it without React re-rendering anything here.
            const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
            const cssW = canvas.clientWidth;
            const cssH = canvas.clientHeight;
            if (!cssW || !cssH) return;
            const w = Math.round(cssW * dpr);
            const h = Math.round(cssH * dpr);
            if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w;
                canvas.height = h;
            }
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.clearRect(0, 0, w, h);

            // Landmarks are normalised over the VIDEO; the frame shows an
            // `object-fit: cover` crop of it — see `coverCrop`.
            const vw = video.videoWidth;
            const vh = video.videoHeight;
            const { sx, sy, sw, sh } = coverCrop(vw, vh, cssW, cssH);
            const dt = last ? Math.min(100, now - last) : 0;
            last = now;

            // ── The model, on its own clock ─────────────────────────────────
            if (readyRef.current && now - lastDetectRef.current >= detectEvery) {
                lastDetectRef.current = now;
                try {
                    const mesh = detectRef.current(video)?.faceLandmarks?.[0];
                    if (mesh?.length) {
                        faceAt = now;
                        const target = (targetRef.current ??= new Float32Array(mesh.length * 3));
                        let bx0 = Infinity;
                        let by0 = Infinity;
                        let bx1 = -Infinity;
                        let by1 = -Infinity;
                        for (let i = 0; i < mesh.length; i++) {
                            const x = (mesh[i].x * vw - sx) / sw;
                            const y = (mesh[i].y * vh - sy) / sh;
                            target[i * 3] = x;
                            target[i * 3 + 1] = y;
                            target[i * 3 + 2] = mesh[i].z;
                            if (x < bx0) bx0 = x;
                            if (x > bx1) bx1 = x;
                            if (y < by0) by0 = y;
                            if (y > by1) by1 = y;
                        }
                        boundsRef.current?.({
                            cx: (bx0 + bx1) / 2,
                            cy: (by0 + by1) / 2,
                            rx: (bx1 - bx0) / 2,
                            ry: (by1 - by0) / 2,
                        });
                        // The first landmarks are taken whole: easing from zero
                        // would fly the mesh in from the corner.
                        currentRef.current ??= target.slice();
                    }
                } catch {
                    // A frame the model would not take; keep the last mesh.
                }
            }

            // Is a face here now? Tell the caller when that changes (it blurs the picture).
            const isPresent = faceAt > 0 && now - faceAt < FACE_LOST_MS;
            if (isPresent !== present) {
                present = isPresent;
                faceRef.current?.(present);
            }
            if (present) {
                shown = 1;
                sketch = Math.min(1, sketch + dt / SKETCH_MS);
            } else {
                shown = Math.max(0, shown - dt / FADE_MS);
                // Fully gone: the next face is sketched on from the start.
                if (shown === 0) sketch = 0;
            }

            const target = targetRef.current;
            const cur = currentRef.current;
            const contours = contoursRef.current;
            if (!target || !cur || !contours || shown === 0) return;
            for (let i = 0; i < cur.length; i++) cur[i] += (target[i] - cur[i]) * smoothing;

            const topo = (topologyRef.current ??= buildTopology(cur, contours));
            if (!topo) return;
            const view = meshView(cur, topo.ids, (x, y) => [x * w, y * h]);

            // The share of the STARS that glow green — AWS's match bar, eased.
            const want = CAPTURE_MESH_FILL.enabled ? (matchRef.current ?? 0) : 0;
            fillRef.current += (want - fillRef.current) * CAPTURE_MESH_FILL.smoothing;

            ctx.globalCompositeOperation = 'lighter';
            // Sketched on, line by line; the points and stars come in once the
            // drawing is nearly done, so they never sit on lines not yet drawn.
            const ease = 1 - Math.pow(1 - sketch, 2);
            // Smoothstep on the fade, so it eases in and out rather than ramping.
            const fade = shown * shown * (3 - 2 * shown);
            drawWire(ctx, topo, view, { dpr, lineWidth, colour: MESH_BLUE, alpha: fade, sketch: ease });
            const after = Math.min(1, Math.max(0, (sketch - 0.8) / 0.2));
            if (after > 0) {
                drawPoints(ctx, topo, view, {
                    dpr,
                    glow,
                    contours,
                    landmarks: cur.length / 3,
                    alpha: fade * after,
                });
                drawStars(ctx, starsRef.current, topo, view, {
                    now,
                    dpr,
                    share: fillRef.current,
                    colour: STAR_GREEN,
                    alpha: fade * after,
                });
            }
            ctx.globalCompositeOperation = 'source-over';
        };

        frame = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(frame);
        // All three are REFS, stable for the component's life; the effect must
        // not re-run — it owns the animation frame and the built topology.
    }, [videoRef, canvasRef, matchRef]);

    if (!CAPTURE_LIVE_MESH.enabled) return null;

    return (
        <canvas
            ref={canvasRef}
            aria-hidden
            className="rz-live-mesh"
            style={{
                /*
                 * Mirrored with the preview, never independently: the landmarks
                 * are measured on the UNMIRRORED stream and the video is flipped
                 * by CSS, so the overlay takes the same transform.
                 */
                transform: CAPTURE_MIRROR.enabled ? 'scaleX(-1)' : 'none',
                /*
                 * ⚠️ HIDDEN, NOT UNMOUNTED — see the `hidden` prop: the draw loop,
                 * detection and `onBounds` keep running.
                 */
                opacity: hidden ? 0 : 1,
                transition: 'opacity 200ms ease-out',
            }}
        />
    );
}
