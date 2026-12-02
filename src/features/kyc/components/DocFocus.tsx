'use client';

import { useEffect, useRef } from 'react';
import type { ScannerCorners } from '@/features/kyc/hooks/useDocumentScanner';
import { coverCrop } from '@/features/kyc/services/faceMesh';

/**
 * How the clear window moves (time constant, ms) — close to the corner brackets'
 * own ease-out (IDCaptureScreen BRACKET_TRANSITION), so the two move as one.
 */
const FOLLOW_MS = 190;
/** The fade, on the brackets' curve and time. */
const FADE = 'opacity 1000ms cubic-bezier(0.22, 1, 0.36, 1)';
/** While it first sweeps in from the frame's edges — slow — then it follows the card. */
const SWEEP_MS = 1000;
const SWEEP_FOLLOW_MS = 360;
/** The light dim outside the card. */
const DIM = 0.14;
/** The soft edge of the window, as a share of the frame's shorter side. */
const FEATHER = 0.03;
/**
 * The blur is made by SHRINKING the picture and scaling it back up smoothly —
 * through STEP_SCALE to BLUR_SCALE, two steps, so the shrink averages rather than
 * flickers — and the result is drawn at COPY_SCALE. No CSS filter on the canvas:
 * a filter there smeared the blurred surround back over the clear window, a haze
 * on the card.
 */
const COPY_SCALE = 0.5;
const STEP_SCALE = 0.25;
const BLUR_SCALE = 0.06;

type P = { x: number; y: number };

/**
 * The surround of the ID, while we are sure it is the ID (2026-12-01): soft
 * focus — a gentle blur and a light dim — instead of the near-black mask that
 * was there, clear over the card and FADING into the blur past its edges.
 *
 * Fluid, and in step with the corner brackets: as they close onto the card the
 * clear window closes with them from the frame's edges and the layer fades in,
 * on the same curve; when they let go it opens back out and fades away.
 *
 * ── One canvas, redrawn every frame (2026-12-02) ────────────────────────────
 * The camera's current frame is copied into a small canvas, dimmed, and the
 * window round the card is CUT straight into it — every animation frame, so the
 * window glides with no steps. The blur is the picture shrunk and scaled back up
 * (see BLUR_SCALE); the cut's soft shadow is the gradient from clear to blurred.
 *
 * Why not what came before:
 *   - `backdrop-filter` under a mask — Safari drops a masked backdrop blur, so an
 *     iPhone never showed it;
 *   - an SVG blur filter inside the mask — Safari skips that too;
 *   - a mask image painted and re-encoded on the side — too heavy to do every
 *     frame, and throttled it moved in steps: the blur visibly shook.
 * Drawing into a canvas works everywhere and is cheap: a few small copies and one
 * fill per frame, no image encoding, no filter.
 *
 * Corners are in the scanner's frame (`width` × `height`), stretched to the box.
 * The canvas takes the picture's own mirror (`mirror`), so the corners are used
 * as measured.
 */
export function DocFocus({
    corners,
    width,
    height,
    mirror,
    on,
    source,
}: {
    corners: ScannerCorners | null;
    width: number;
    height: number;
    mirror: boolean;
    on: boolean;
    /** The <video> showing the picture — copied, blurred, round the card. */
    source: () => HTMLVideoElement | null;
}) {
    const ref = useRef<HTMLCanvasElement>(null);
    const targetRef = useRef<P[] | null>(null);
    const onRef = useRef(on);
    const sourceRef = useRef(source);
    useEffect(() => {
        onRef.current = on;
    }, [on]);
    useEffect(() => {
        sourceRef.current = source;
    }, [source]);

    useEffect(() => {
        targetRef.current = corners
            ? [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft].map((p) => ({ ...p }))
            : null;
    }, [corners]);

    useEffect(() => {
        let frame = 0;
        let cur: P[] | null = null;
        let last = 0;
        let offAt = 0;
        let onAt = 0;
        const step = document.createElement('canvas');
        const tiny = document.createElement('canvas');
        const mask = document.createElement('canvas');

        const draw = (now: number) => {
            frame = requestAnimationFrame(draw);
            const el = ref.current;
            if (!el) return;
            const dt = last ? Math.min(100, now - last) : 0;
            last = now;

            if (onRef.current) {
                offAt = 0;
                if (!onAt) onAt = now;
            } else {
                onAt = 0;
                if (!offAt) offAt = now;
            }
            // Nothing to draw once it has faded right out.
            if (!onRef.current && now - offAt > 1100) return;

            // ── The window: eased toward the card every frame ──────────────
            // It closes onto the card WITH the brackets, and opens back out to the
            // frame's edges with them when they let go.
            const frameRect: P[] = [
                { x: 0, y: 0 },
                { x: width, y: 0 },
                { x: width, y: height },
                { x: 0, y: height },
            ];
            const target = onRef.current && targetRef.current ? targetRef.current : frameRect;
            const sweeping = (onAt && now - onAt < SWEEP_MS) || (!onRef.current && offAt && now - offAt < SWEEP_MS);
            const k = 1 - Math.exp(-dt / (sweeping ? SWEEP_FOLLOW_MS : FOLLOW_MS));
            cur = cur
                ? cur.map((p, i) => ({ x: p.x + (target[i].x - p.x) * k, y: p.y + (target[i].y - p.y) * k }))
                : target.map((p) => ({ ...p }));

            // ── The picture, copied, dimmed, with the window cut out ───────
            const video = sourceRef.current();
            const ctx = el.getContext('2d');
            if (!video?.videoWidth || !ctx) return;
            const cw = Math.max(1, Math.round(el.clientWidth * COPY_SCALE));
            const ch = Math.max(1, Math.round(el.clientHeight * COPY_SCALE));
            if (el.width !== cw || el.height !== ch) {
                el.width = cw;
                el.height = ch;
            }
            const { sx, sy, sw, sh } = coverCrop(video.videoWidth, video.videoHeight, cw, ch);
            try {
                // The blur: shrink in two steps, then back up, smoothed.
                const fw = el.clientWidth;
                const fh = el.clientHeight;
                step.width = Math.max(1, Math.round(fw * STEP_SCALE));
                step.height = Math.max(1, Math.round(fh * STEP_SCALE));
                tiny.width = Math.max(1, Math.round(fw * BLUR_SCALE));
                tiny.height = Math.max(1, Math.round(fh * BLUR_SCALE));
                const sc = step.getContext('2d');
                const tc = tiny.getContext('2d');
                if (!sc || !tc) return;
                sc.imageSmoothingEnabled = true;
                tc.imageSmoothingEnabled = true;
                sc.drawImage(video, sx, sy, sw, sh, 0, 0, step.width, step.height);
                tc.drawImage(step, 0, 0, tiny.width, tiny.height);
                ctx.globalCompositeOperation = 'source-over';
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(tiny, 0, 0, cw, ch);
                ctx.fillStyle = `rgba(0, 0, 0, ${DIM})`;
                ctx.fillRect(0, 0, cw, ch);

                /*
                 * The window: the card drawn solid on its own layer, its shadow the
                 * soft edge round it — then that layer cut out of the blur. The cut
                 * is a plain drawImage. Drawing the card with its shadow straight
                 * under `destination-out` (as before, 2026-12-02) came out INVERTED in
                 * Chrome: the surround cleared and the card left blurred.
                 */
                if (mask.width !== cw || mask.height !== ch) {
                    mask.width = cw;
                    mask.height = ch;
                }
                const mc = mask.getContext('2d');
                if (!mc) return;
                mc.clearRect(0, 0, cw, ch);
                mc.fillStyle = '#000';
                mc.shadowColor = '#000';
                mc.shadowBlur = Math.min(cw, ch) * FEATHER;
                mc.beginPath();
                cur.forEach((p, i) => {
                    const x = (p.x / width) * cw;
                    const y = (p.y / height) * ch;
                    if (i === 0) mc.moveTo(x, y);
                    else mc.lineTo(x, y);
                });
                mc.closePath();
                mc.fill();
                ctx.globalCompositeOperation = 'destination-out';
                ctx.drawImage(mask, 0, 0);
                ctx.globalCompositeOperation = 'source-over';
            } catch {
                /* a frame not ready yet */
            }
        };
        frame = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(frame);
    }, [width, height]);

    return (
        <canvas
            ref={ref}
            aria-hidden
            className="pointer-events-none absolute inset-0 h-full w-full"
            style={{
                transform: mirror ? 'scaleX(-1)' : undefined,
                opacity: on ? 1 : 0,
                transition: FADE,
            }}
        />
    );
}
