'use client';

import { useEffect, useRef } from 'react';

import { CAPTURE_LIVE_MESH, MIRROR_CLASS } from '@/features/kyc/config/capture';
import type { StillMesh } from '@/features/kyc/hooks/useStillMesh';
import { coverCrop } from '@/features/kyc/services/faceMesh';
import {
    MESH_BLUE,
    STAR_GREEN,
    STAR_RED,
    drawPoints,
    drawStars,
    drawWire,
    makeGlow,
    meshView,
    type Star,
} from '@/features/kyc/services/polyMesh';

/**
 * The mark, for every state that has a face to put it on: THE MESH ITSELF.
 *
 * The same low-poly 3D mesh the live camera wore (`services/polyMesh`, shared
 * with `FaceMesh` so the two can never differ — 2026-12-01), laid on the frozen
 * frame: building out from the middle of the face while the servers decide, then
 * turning green or red, in one sweep from the same centre, when they answer.
 *
 * ── The three states, as three numbers ──────────────────────────────────────
 *   reveal  how much of the mesh is drawn — 0 to 1, centre outward, once, as the
 *           checking state opens. It BUILDS rather than appearing.
 *   fill    how much of it carries the verdict's colour — 0 while checking, and
 *           0 to 1 centre outward when a result lands.
 *   stars   twinkling on random vertices: white while checking; once answered,
 *           a share equal to `fill` glows in the verdict's light colour.
 *
 * `reveal` and `fill` share the topology's edge order — centre first — so both
 * travel the face the same way: the verdict is the arrival, finishing.
 *
 * ── ⚠️ It renders OUTSIDE `VerdictMark`'s phase key ─────────────────────────
 * `LivenessVerdict` keys the mark by phase so the verdict's own animations
 * replay from their first frame. This must NOT be inside that: remounting would
 * rebuild the mesh and replay the reveal at the moment the result lands, so the
 * face would appear to be scanned a second time. It takes `phase` as a prop and
 * times its own transitions from when that prop changes.
 *
 * ── ⚠️ It cannot affect the check ───────────────────────────────────────────
 * Same as the live mesh: this is a canvas painted over a picture that has
 * already been submitted. Nothing reads these pixels back.
 */

/** The two verdict colours. Every mark in this flow takes them from here. */
export const VERDICT_PASS = '#34C759';
export const VERDICT_FAIL = '#FF3B30';

/**
 * How long the web takes to spin, centre to rim, in ms.
 *
 * Slow enough to read as drawing and not as appearing; short enough to be over
 * well before a verdict can arrive, since a result landing mid-build would show
 * a colour sweep chasing a reveal up the same face.
 *
 * ⚠️ IT SETS A FLOOR ON THE WHOLE CHECKING STATE, which is the real reason to
 * keep it short. `MIN_CHECKING_MS` in `FaceLivenessScreen` exists to stop this
 * animation flashing past unseen, so it is derived from this number — and every
 * millisecond here is therefore a millisecond added to any run where the
 * servers answer quickly. 520 still reads as the web being spun rather than
 * switched on; the two move together, and that one points back here.
 */
const REVEAL_MS = 520;

/**
 * How long the verdict's colour takes to cross the face, in ms.
 *
 * Faster than the build. The wait is allowed to take its time; the answer is
 * not — a result that creeps up somebody's face reads as the check still
 * running.
 *
 * ⚠️ THESE THREE MUST SUM TO THE SCREEN'S GREEN HOLD, which is one second. See
 * the note on `MESH_HOLD_MS`.
 */
const SWEEP_MS = 420;

/**
 * ── ⚠️ ON A PASS, THE WEB LEAVES ─────────────────────────────────────────────
 * How long the finished green web is held, and how long it then takes to go.
 *
 * A pass is the END of the check, and the web is the thing that says a check is
 * happening. Leaving it up afterwards keeps the screen saying "being examined"
 * at the one moment it should be saying "done" — and it is drawn over the
 * person's face, which is the last place anybody wants a diagram once they have
 * been let through.
 *
 * So it holds long enough to be seen whole in green, then dissolves and hands
 * the frame back to the face. The light out of the mark and the green ring on
 * the frame carry the verdict from there; those belong to the frame and are
 * supposed to outlive the web.
 *
 * ⚠️ ONLY ON A PASS. A refusal keeps its web for the whole two seconds it is
 * shown — the red geometry ON the face is what makes it read as "your face was
 * not accepted" rather than as the app having broken — and `LivenessVerdict`
 * takes the whole frame away at `FAIL_HOLD_MS` anyway.
 *
 * ⚠️ NOT the screen's `PASS_HOLD_MS`, which is a different thing in
 * `FaceLivenessScreen`: how long the whole green verdict is held before the
 * commit navigates away. They are named apart on purpose and they are TIED
 * TOGETHER BY ARITHMETIC:
 *
 *     SWEEP_MS + MESH_HOLD_MS + MESH_FADE_MS  =  PASS_HOLD_MS
 *     420      + 180          + 400           =  1000
 *
 * The screen navigates the instant its hold ends, so anything left unfinished
 * here is simply cut off — a green sweep that never arrives, or a dissolve that
 * vanishes at half opacity. ⚠️ CHANGE ONE SIDE AND CHANGE THE OTHER. The same
 * warning sits beside `PASS_HOLD_MS`.
 *
 * At one second the whole verdict is tight but complete: the green crosses the
 * face, is seen whole for a beat, and is gone as the screen moves.
 */
/** The checking energy: one wave's travel, the beam's sweep, and their fade on the verdict (ms). */
const WAVE_MS = 2200;
const BEAM_MS = 900;
const ENERGY_FADE_MS = 400;

const MESH_HOLD_MS = 180;
const MESH_FADE_MS = 400;

/** Ease-out cubic. Fast at the start, settling — an arrival, not a crossing. */
const ease = (t: number) => 1 - Math.pow(1 - t, 3);

export function VerdictMesh({
    phase,
    mesh,
    beam = true,
    leaveOnFail = false,
}: {
    phase: 'checking' | 'passed' | 'failed';
    /** The wireframe read out of the still — see `useStillMesh`. */
    mesh: StillMesh;
    /**
     * Whether the light beam crosses the face while checking. Off where the
     * screen already has its own scan line (FaceMatchScreen, 2026-12-03) —
     * two lines at two speeds read as noise.
     */
    beam?: boolean;
    /**
     * Whether a refusal's red web also leaves after it has been seen, as a
     * pass's does. Off by default — see `MESH_HOLD_MS` — and on where the
     * screen keeps the face veiled afterwards (FaceMatchScreen, 2026-12-03).
     */
    leaveOnFail?: boolean;
}) {
    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const beamRef = useRef(beam);
    const leaveOnFailRef = useRef(leaveOnFail);
    useEffect(() => {
        beamRef.current = beam;
        leaveOnFailRef.current = leaveOnFail;
    }, [beam, leaveOnFail]);

    /*
     * The phase, and the moment it last changed, for a loop that captured its
     * closure once. Written in an effect, never during render — a ref assigned
     * in the component body keeps a value from work that may never commit.
     */
    const phaseRef = useRef(phase);
    const phaseAtRef = useRef(0);
    const meshRef = useRef(mesh);

    useEffect(() => {
        meshRef.current = mesh;
    }, [mesh]);

    useEffect(() => {
        phaseRef.current = phase;
        phaseAtRef.current = performance.now();
    }, [phase]);

    useEffect(() => {
        const { lineWidth, maxDpr } = CAPTURE_LIVE_MESH;

        /*
         * Reduced motion: no build, no sweep, no stars — the mesh is simply
         * there, in the colour the phase calls for. Both end states are legible
         * still frames; the information is in the colour, and only the delivery
         * of it was ever motion.
         */
        const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        const glow = makeGlow();
        const stars: Star[] = [];
        let frame = 0;

        const draw = (now: number) => {
            frame = requestAnimationFrame(draw);

            const canvas = canvasRef.current;
            const { points, topology, contours, natural } = meshRef.current;
            if (!canvas || !points || !topology || !natural) return;

            /*
             * Sized to the element's CSS box every frame, because the frame is
             * responsive: XD-pixel scaling changes this box's size in real
             * pixels on a window resize without React re-rendering anything.
             */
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

            // The picture is `object-fit: cover`; the landmarks are normalised
            // over the whole image. See `coverCrop`.
            const { sx, sy, sw, sh } = coverCrop(natural.w, natural.h, cssW, cssH);
            const view = meshView(points, topology.ids, (x, y) => [
                ((x * natural.w - sx) / sw) * w,
                ((y * natural.h - sy) / sh) * h,
            ]);

            const phase = phaseRef.current;
            const decided = phase !== 'checking';
            const elapsed = now - phaseAtRef.current;

            const reveal = still || decided ? 1 : ease(Math.min(1, elapsed / REVEAL_MS));
            const fill = !decided ? 0 : still ? 1 : ease(Math.min(1, elapsed / SWEEP_MS));

            /*
             * The mesh's own opacity, and the only thing that ever reduces it.
             * See `MESH_HOLD_MS` — a pass is the end of the check, so the mesh
             * goes once it has been seen finished. Not under reduced motion: the
             * still frame that announces a pass is the green mesh itself.
             */
            const leaving =
                (phase === 'passed' || (phase === 'failed' && leaveOnFailRef.current)) && !still
                    ? 1 - Math.min(1, Math.max(0, elapsed - SWEEP_MS - MESH_HOLD_MS) / MESH_FADE_MS)
                    : 1;
            if (leaving <= 0) return;

            const edges = topology.edges;
            // Whole EDGES — an odd index would pair one vertex with the next
            // edge's and draw a line across the face.
            const drawn = Math.floor((reveal * edges.length) / 2) * 2;
            const lit = Math.floor((fill * drawn) / 2) * 2;
            const verdict = phase === 'passed' ? VERDICT_PASS : VERDICT_FAIL;

            /*
             * ── The energy, while the servers decide (2026-12-01) ────────────
             * Two layers on their own rhythms, lighting the mesh as they pass:
             *   waves  rings of light rippling out from the middle of the face,
             *          two at a time, fading as they widen;
             *   beam   a band of light sweeping slowly up and down the face,
             *          slowing into each turn.
             * Eased out over ENERGY_FADE_MS when the answer lands, so the verdict
             * sweep takes over from something still moving rather than a stop.
             */
            const energy = still ? 0 : phase === 'checking' ? 1 : Math.max(0, 1 - elapsed / ENERGY_FADE_MS);
            let boostWire: ((p: number, q: number) => number) | undefined;
            let boostPoint: ((id: number) => number) | undefined;
            let fx = 0;
            let fy = 0;
            let fr = 1;
            let beamY = 0;
            if (energy > 0) {
                for (const id of topology.ids) {
                    fx += view.X(id);
                    fy += view.Y(id);
                }
                fx /= topology.ids.length;
                fy /= topology.ids.length;
                fr = 1;
                for (const id of topology.ids) fr = Math.max(fr, Math.hypot(view.X(id) - fx, view.Y(id) - fy));
                beamY = fy + fr * 0.92 * Math.sin(now / BEAM_MS);
                const rings = [0, 0.5].map((k) => ((now / WAVE_MS + k) % 1) * 1.15);
                const at = (x: number, y: number) => {
                    const d = Math.hypot(x - fx, y - fy) / fr;
                    let w = 0;
                    for (const r of rings) w += Math.exp(-(((d - r) / 0.09) ** 2)) * (1 - r / 1.15);
                    const b = Math.exp(-(((y - beamY) / (fr * 0.1)) ** 2));
                    return Math.min(1, (0.75 * w + 0.85 * b) * energy);
                };
                boostWire = (p, q) => at((view.X(p) + view.X(q)) / 2, (view.Y(p) + view.Y(q)) / 2);
                boostPoint = (id) => at(view.X(id), view.Y(id));
            }

            ctx.globalCompositeOperation = 'lighter';
            drawWire(ctx, topology, view, {
                dpr,
                lineWidth,
                colour: MESH_BLUE,
                alpha: leaving,
                from: lit,
                to: drawn,
                boost: boostWire,
            });
            drawWire(ctx, topology, view, { dpr, lineWidth, colour: verdict, alpha: leaving * 1.4, from: 0, to: lit });

            /*
             * ⚠️ NOT UNTIL THE MESH IS WHOLE. Points and stars sit on vertices,
             * and until the build reaches one there is no line there to sit on.
             * Waiting also separates the two events: the mesh arrives, and then
             * it is alive.
             */
            if (reveal >= 1) {
                drawPoints(ctx, topology, view, {
                    dpr,
                    glow,
                    contours,
                    landmarks: points.length / 3,
                    alpha: leaving,
                    boost: boostPoint,
                });
                // The beam itself: a soft line of light across the face.
                if (beamRef.current && energy > 0) {
                    const half = fr * 1.05;
                    const band = ctx.createLinearGradient(fx - half, 0, fx + half, 0);
                    band.addColorStop(0, 'rgba(160, 205, 255, 0)');
                    band.addColorStop(0.3, `rgba(160, 205, 255, ${0.35 * energy * leaving})`);
                    band.addColorStop(0.7, `rgba(196, 168, 255, ${0.35 * energy * leaving})`);
                    band.addColorStop(1, 'rgba(196, 168, 255, 0)');
                    ctx.fillStyle = band;
                    const thick = Math.max(1, 1.5 * dpr);
                    ctx.fillRect(fx - half, beamY - thick / 2, half * 2, thick);
                    ctx.globalAlpha = 0.18 * energy * leaving;
                    ctx.fillRect(fx - half, beamY - fr * 0.06, half * 2, fr * 0.12);
                    ctx.globalAlpha = 1;
                }
                if (!still) {
                    drawStars(ctx, stars, topology, view, {
                        now,
                        dpr,
                        share: fill,
                        colour: phase === 'passed' ? STAR_GREEN : STAR_RED,
                        alpha: leaving,
                    });
                }
            }
            ctx.globalCompositeOperation = 'source-over';
        };

        frame = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(frame);
    }, []);

    return (
        <canvas
            ref={canvasRef}
            aria-hidden
            /*
             * Above the glass, not under it. The checking state's whole idea is
             * a face nobody can study; the wireframe is the one thing on that
             * pane that must stay sharp.
             *
             * Mirrored with the picture it lies on — the landmarks were read
             * from the UNMIRRORED still, exactly as the live mesh reads them
             * from the unmirrored stream, so the overlay takes the same flip
             * the <img> does or it lands on the wrong side of the face.
             */
            className={`pointer-events-none absolute inset-0 h-full w-full ${MIRROR_CLASS}`}
        />
    );
}
