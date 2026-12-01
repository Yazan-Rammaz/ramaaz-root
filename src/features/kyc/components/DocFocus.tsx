'use client';

import { useEffect, useRef } from 'react';
import type { ScannerCorners } from '@/features/kyc/hooks/useDocumentScanner';

/**
 * How the clear window moves (time constant, ms) — close to the corner brackets'
 * own 0.7s ease-out (IDCaptureScreen BRACKET_TRANSITION), so the two move as one.
 */
const FOLLOW_MS = 190;
/** The fade, on the brackets' curve and time. */
const FADE = 'opacity 700ms cubic-bezier(0.22, 1, 0.36, 1)';
/** The blur outside the card (px), and the light dim with it. */
const BLUR_PX = 10;
const DIM = 0.14;
/** How soft the window's edge is, as a share of the frame's shorter side. */
const FEATHER = 0.045;

type P = { x: number; y: number };

/**
 * The surround of the ID, while we are sure it is the ID (2026-12-01): soft
 * focus — a gentle blur and a light dim — instead of the near-black mask that
 * was there, clear over the card and FADING into the blur past its edges.
 *
 * Fluid, and in step with the corner brackets: as they close onto the card the
 * clear window closes with them from the frame's edges and the layer fades in,
 * on the same curve; when they let go it opens back out and fades away. While
 * on, the window FOLLOWS the card every frame rather than jumping as detection
 * updates arrive.
 *
 * ⚠️ `backdrop-filter`, so this element must never carry a transform — a
 * transform makes it its own backdrop root and it would blur nothing. The
 * picture's mirror is therefore applied to the NUMBERS (`mirror`), not with CSS.
 *
 * Corners are in the scanner's frame (`width` × `height`), stretched to the box
 * exactly as the old SVG overlay was (`preserveAspectRatio="none"`).
 */
export function DocFocus({
    corners,
    width,
    height,
    mirror,
    on,
}: {
    corners: ScannerCorners | null;
    width: number;
    height: number;
    mirror: boolean;
    on: boolean;
}) {
    const ref = useRef<HTMLDivElement>(null);
    const targetRef = useRef<P[] | null>(null);
    const onRef = useRef(on);
    useEffect(() => {
        onRef.current = on;
    }, [on]);

    useEffect(() => {
        targetRef.current = corners
            ? [corners.topLeft, corners.topRight, corners.bottomRight, corners.bottomLeft].map((p) => ({
                  x: mirror ? width - p.x : p.x,
                  y: p.y,
              }))
            : null;
    }, [corners, width, height, mirror]);

    useEffect(() => {
        let frame = 0;
        let cur: P[] | null = null;
        let last = 0;
        let drawn = '';
        const feather = Math.max(1, Math.min(width, height) * FEATHER);
        /*
         * The mask is PAINTED, on a small canvas, rather than an SVG with a blur
         * filter (2026-12-01): iPhone Safari does not apply an SVG filter inside a
         * mask image, so there the whole layer came out masked away and the phone
         * never showed the soft focus. A canvas shadow is feathered the same in
         * every browser: the card's shape is drawn far off the canvas and only its
         * blurred SHADOW lands in place, punching a soft-edged hole.
         */
        const SCALE = 0.5;
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(width * SCALE));
        canvas.height = Math.max(1, Math.round(height * SCALE));
        const paint = canvas.getContext('2d');
        const draw = (now: number) => {
            frame = requestAnimationFrame(draw);
            const el = ref.current;
            if (!el) return;
            /*
             * The window closes onto the card WITH the brackets, and opens back out
             * to the frame's edges with them when they let go — never jumping.
             */
            const frameRect: P[] = [
                { x: 0, y: 0 },
                { x: width, y: 0 },
                { x: width, y: height },
                { x: 0, y: height },
            ];
            const target = onRef.current && targetRef.current ? targetRef.current : frameRect;
            const dt = last ? Math.min(100, now - last) : 0;
            last = now;
            const k = 1 - Math.exp(-dt / FOLLOW_MS);
            cur = cur ? cur.map((p, i) => ({ x: p.x + (target[i].x - p.x) * k, y: p.y + (target[i].y - p.y) * k })) : target.map((p) => ({ ...p }));
            const quad = cur.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
            // Only re-paint when the window has actually moved.
            if (quad === drawn || !paint) return;
            drawn = quad;
            const W = canvas.width;
            const H = canvas.height;
            paint.globalCompositeOperation = 'source-over';
            paint.shadowColor = 'transparent';
            paint.clearRect(0, 0, W, H);
            paint.fillStyle = '#000';
            paint.fillRect(0, 0, W, H);
            // The hole: the quad drawn W*3 to the left, its blurred shadow shifted back.
            const off = W * 3;
            paint.globalCompositeOperation = 'destination-out';
            paint.shadowColor = '#000';
            paint.shadowBlur = feather * SCALE * 2;
            paint.shadowOffsetX = off;
            paint.beginPath();
            cur.forEach((p, i) => {
                const x = p.x * SCALE - off;
                const y = p.y * SCALE;
                if (i === 0) paint.moveTo(x, y);
                else paint.lineTo(x, y);
            });
            paint.closePath();
            paint.fill();
            const url = `url("${canvas.toDataURL('image/png')}")`;
            el.style.maskImage = url;
            el.style.setProperty('-webkit-mask-image', url);
        };
        frame = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(frame);
    }, [width, height]);

    return (
        <div
            ref={ref}
            aria-hidden
            className="pointer-events-none absolute inset-0"
            style={{
                backdropFilter: `blur(${BLUR_PX}px) saturate(1.15)`,
                WebkitBackdropFilter: `blur(${BLUR_PX}px) saturate(1.15)`,
                background: `rgb(0 0 0 / ${DIM})`,
                maskSize: '100% 100%',
                WebkitMaskSize: '100% 100%',
                maskRepeat: 'no-repeat',
                WebkitMaskRepeat: 'no-repeat',
                opacity: on ? 1 : 0,
                transition: FADE,
            }}
        />
    );
}
