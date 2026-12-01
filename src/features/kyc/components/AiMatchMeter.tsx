'use client';

import { useEffect, useRef } from 'react';

/** How many ticks make the ring. */
const TICKS = 72;
/** The oval, as a share of the frame: centre height, and its half-width / half-height. */
// Large round the face, still a little inside the frame (2026-12-01).
const OVAL = { cy: 0.47, rx: 0.44, ry: 0.42 };
/** How quickly the lit part glides to the match (time constant, ms). */
const GLIDE_MS = 220;
/** One lap of the shimmer around the lit part (ms). */
const SHIMMER_MS = 1500;
/** The pulse that rolls out when the ring completes (ms). */
const COMPLETE_MS = 900;

/**
 * The ring's colour at a point along it, 0..1 from the top, clockwise — GREEN
 * (2026-12-01): it fills green as the face matches, light at the start of the
 * sweep and deepening to the verdict's green as it closes.
 */
function tint(t: number): [number, number, number] {
    const stops: [number, [number, number, number]][] = [
        [0, [150, 245, 180]],
        [0.5, [100, 225, 140]],
        [1, [52, 199, 89]],
    ];
    for (let i = 1; i < stops.length; i++) {
        if (t <= stops[i][0]) {
            const [t0, c0] = stops[i - 1];
            const [t1, c1] = stops[i];
            const k = (t - t0) / (t1 - t0);
            return [0, 1, 2].map((j) => Math.round(c0[j] + (c1[j] - c0[j]) * k)) as [number, number, number];
        }
    }
    return stops[stops.length - 1][1];
}

/**
 * How well the face fits, as a Face ID-style ring (2026-12-01) — an oval of
 * ticks around the face, a little inside the frame, lighting up clockwise from
 * the top as the match grows. It replaced a bar at the foot of the frame, and
 * before that AWS's own bar.
 *
 * Alive while it works: the lit part GLIDES to each new value rather than
 * jumping, a shimmer races round it, and the leading tick pulses. It fills
 * GREEN; when the match completes, just before the capture, the whole ring is
 * green and a soft green glow rolls out from it once.
 *
 * `read` is polled every animation frame rather than passed as a prop: the value
 * lives in a ref the camera loop writes, and re-rendering React sixty times a
 * second to move a ring would be the wrong trade. It returns null while there is
 * no match to show — the ring then fades away (`data-on`, liveness.css).
 *
 * Symmetric, so it needs no mirroring with the picture.
 */
export function AiMatchMeter({ read }: { read: () => number | null }) {
    const ref = useRef<HTMLCanvasElement>(null);
    const readRef = useRef(read);
    useEffect(() => {
        readRef.current = read;
    }, [read]);

    useEffect(() => {
        let frame = 0;
        let shown = 0;
        let last = 0;
        let completeAt = 0;
        let on = false;
        const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

        const draw = (now: number) => {
            frame = requestAnimationFrame(draw);
            const canvas = ref.current;
            if (!canvas) return;
            const v = readRef.current();
            const want = v !== null;
            if (want !== on) {
                on = want;
                canvas.dataset.on = on ? 'on' : 'off';
            }
            const dt = last ? Math.min(100, now - last) : 0;
            last = now;
            const target = v === null ? shown : Math.min(1, Math.max(0, v));
            shown = still ? target : shown + (target - shown) * (1 - Math.exp(-dt / GLIDE_MS));
            if (shown > 0.995 && !completeAt) completeAt = now;
            if (shown < 0.9) completeAt = 0;

            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            const w = Math.round(canvas.clientWidth * dpr);
            const h = Math.round(canvas.clientHeight * dpr);
            if (!w || !h) return;
            if (canvas.width !== w || canvas.height !== h) {
                canvas.width = w;
                canvas.height = h;
            }
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.clearRect(0, 0, w, h);

            const cx = w / 2;
            const cy = h * OVAL.cy;
            const rx = w * OVAL.rx;
            const ry = h * OVAL.ry;
            const lit = shown * TICKS;
            const shimmer = still ? -1 : ((now % SHIMMER_MS) / SHIMMER_MS) * lit;
            const done = completeAt ? Math.min(1, (now - completeAt) / COMPLETE_MS) : 0;

            ctx.lineCap = 'round';
            for (let i = 0; i < TICKS; i++) {
                const t = i / TICKS;
                // From the top, clockwise.
                const a = t * Math.PI * 2 - Math.PI / 2;
                const px = cx + rx * Math.cos(a);
                const py = cy + ry * Math.sin(a);
                // Outward normal of the ellipse at this point.
                let nx = Math.cos(a) / rx;
                let ny = Math.sin(a) / ry;
                const nl = Math.hypot(nx, ny);
                nx /= nl;
                ny /= nl;

                // How lit this tick is: whole ticks behind the front, a partial one at it.
                const amount = Math.min(1, Math.max(0, lit - i));
                const near = shimmer < 0 ? 0 : Math.exp(-(((i - shimmer) / 3) ** 2));
                const front = amount > 0 && amount < 1 ? 0.5 + 0.5 * Math.sin(now / 160) : 0;
                const len = (5 + amount * 4 + near * 4 + front * 3) * dpr;
                const x0 = px - nx * len * 0.3;
                const y0 = py - ny * len * 0.3;
                const x1 = px + nx * len * 0.7;
                const y1 = py + ny * len * 0.7;

                if (amount <= 0) {
                    ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
                    ctx.lineWidth = 1.6 * dpr;
                    ctx.beginPath();
                    ctx.moveTo(x0, y0);
                    ctx.lineTo(x1, y1);
                    ctx.stroke();
                    continue;
                }
                const [r, g, b] = tint(t);
                const bright = Math.min(1, 0.55 + 0.45 * amount + 0.4 * near);
                // The glow under it, then the tick.
                ctx.globalCompositeOperation = 'lighter';
                ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${0.22 * bright})`;
                ctx.lineWidth = (5 + near * 3) * dpr;
                ctx.beginPath();
                ctx.moveTo(x0, y0);
                ctx.lineTo(x1, y1);
                ctx.stroke();
                ctx.globalCompositeOperation = 'source-over';
                ctx.strokeStyle = `rgba(${Math.min(255, r + 60 * near)}, ${Math.min(255, g + 60 * near)}, ${Math.min(255, b + 40 * near)}, ${bright})`;
                ctx.lineWidth = 2 * dpr;
                ctx.beginPath();
                ctx.moveTo(x0, y0);
                ctx.lineTo(x1, y1);
                ctx.stroke();
            }

            // Complete: a soft glow rolls out from the ring, once.
            if (done > 0 && done < 1) {
                const grow = 1 + done * 0.06;
                ctx.globalCompositeOperation = 'lighter';
                ctx.strokeStyle = `rgba(110, 235, 150, ${0.55 * (1 - done)})`;
                ctx.lineWidth = (6 + done * 10) * dpr;
                ctx.beginPath();
                ctx.ellipse(cx, cy, rx * grow, ry * grow, 0, 0, Math.PI * 2);
                ctx.stroke();
                ctx.globalCompositeOperation = 'source-over';
            }
        };
        frame = requestAnimationFrame(draw);
        return () => cancelAnimationFrame(frame);
    }, []);

    return <canvas ref={ref} aria-hidden className="rz-ai-meter" data-on="off" />;
}
