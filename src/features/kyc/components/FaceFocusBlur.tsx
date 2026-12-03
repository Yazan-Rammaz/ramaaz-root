'use client';

import { useEffect } from 'react';
import { animate, motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react';
import type { StillMesh } from '@/features/kyc/hooks/useStillMesh';
import { coverCrop } from '@/features/kyc/services/faceMesh';

/** The blur at the edges once settled (px). */
const BLUR_PX = 8;
/** The blur at the top of each breath while the model works (px). */
const SCAN_BLUR_PX = 12;
/** The window's size at the top of each breath, as a share of its rest size. */
const SCAN_SCALE = 1.12;
/** How large the window starts — wider than the frame, so the photo is clear. */
const OPEN_SCALE = 2.6;
/** One breath while scanning (s). */
const BREATH_S = 2.8;
/** The window closing onto the face when the screen opens (s). */
const LOCK_S = 1.4;
const EASE_OUT = [0.22, 1, 0.36, 1] as const;
/** The veil on the verdict: the window shrinks to nothing, the blur deepens. */
const VEIL_SCALE = 0.004;
const VEIL_BLUR_PX = 5;
/** Starts as the pass mesh begins to leave (VerdictMesh: 420 sweep + 180 hold). */
const VEIL_DELAY_S = 0.6;
const VEIL_S = 1.1;

/**
 * A photo of a face, clear on the face and blurring GRADUALLY toward the edges
 * (2026-12-01) — the same look as the live camera's glass (liveness.css,
 * `--live-glass-mask`), for a still: the face comparison.
 *
 * A blurred copy of the photo over the sharp one, masked by an ellipse round the
 * face: transparent on the face, rising smoothly to full at the edges. The face's
 * place comes from the face model's reading of this photo (`useStillMesh`); with
 * none, it is centred a little high, where a face in this frame sits.
 *
 * ── Animated (2026-12-03) ───────────────────────────────────────────────────
 * The same "the AI has found you" beat the live camera and the ID scan have:
 *   - on mount the clear window closes from past the frame's edges onto the
 *     face while the blur rises, so focus visibly LOCKS ON;
 *   - while `scanning`, the window breathes a little wider and the blur a
 *     little deeper, on a slow loop — activity without a promise of duration;
 *   - when scanning stops it eases back to rest and holds;
 *   - when the face model's reading arrives late, the window glides to it
 *     rather than jumping.
 * Everything is motion values, so a state change mid-breath continues from
 * where it is — nothing restarts or snaps. Reduced motion: rest state, no loop.
 */
export function FaceFocusBlur({
    src,
    mesh,
    box,
    scanning = false,
    veiled = false,
    className = '',
}: {
    /**
     * True on the verdict (2026-12-03): the clear window closes and the WHOLE
     * photo blurs, timed to begin as the mesh leaves — the face is kept
     * covered once the check is over, pass or fail.
     */
    veiled?: boolean;
    src: string;
    mesh: StillMesh;
    /** The frame's size in XD px — the photo fills it like `object-cover`. */
    box: { w: number; h: number };
    /** True while the comparison runs — the window breathes. */
    scanning?: boolean;
    /** e.g. the mirror class, so the copy lines up with the photo under it. */
    className?: string;
}) {
    const reduce = useReducedMotion();

    // The face's centre and half-size in the frame, 0..1 — in the UNMIRRORED
    // picture: the mask mirrors with the copy it is on.
    let face = { cx: 0.5, cy: 0.44, rx: 0.26, ry: 0.3 };
    if (mesh.points && mesh.natural) {
        const { w, h } = mesh.natural;
        const { sx, sy, sw, sh } = coverCrop(w, h, box.w, box.h);
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (let i = 0; i < mesh.points.length; i += 3) {
            const x = (mesh.points[i] * w - sx) / sw;
            const y = (mesh.points[i + 1] * h - sy) / sh;
            x0 = Math.min(x0, x);
            x1 = Math.max(x1, x);
            y0 = Math.min(y0, y);
            y1 = Math.max(y1, y);
        }
        if (x1 > x0 && y1 > y0) {
            face = { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, rx: (x1 - x0) / 2, ry: (y1 - y0) / 2 };
        }
    }

    const cx = useMotionValue(face.cx);
    const cy = useMotionValue(face.cy);
    const rx = useMotionValue(face.rx);
    const ry = useMotionValue(face.ry);
    const scale = useMotionValue(reduce ? 1 : OPEN_SCALE);
    const blur = useMotionValue(reduce ? BLUR_PX : 0);

    const mask = useTransform(() => {
        const s = scale.get();
        const w = (rx.get() * 260 * s).toFixed(1);
        const h = (ry.get() * 260 * s).toFixed(1);
        const x = (cx.get() * 100).toFixed(1);
        const y = (cy.get() * 100).toFixed(1);
        return `radial-gradient(ellipse ${w}% ${h}% at ${x}% ${y}%, transparent 0%, transparent 34%, rgb(0 0 0 / 0.08) 42%, rgb(0 0 0 / 0.22) 52%, rgb(0 0 0 / 0.42) 63%, rgb(0 0 0 / 0.65) 75%, rgb(0 0 0 / 0.86) 88%, #000 100%)`;
    });
    const filter = useTransform(() => `blur(${blur.get().toFixed(2)}px) saturate(1.1)`);

    // The face's place: glide to a late reading instead of jumping.
    useEffect(() => {
        const opts = reduce ? { duration: 0 } : { type: 'spring' as const, stiffness: 120, damping: 22 };
        const runs = [
            animate(cx, face.cx, opts),
            animate(cy, face.cy, opts),
            animate(rx, face.rx, opts),
            animate(ry, face.ry, opts),
        ];
        return () => runs.forEach((r) => r.stop());
    }, [face.cx, face.cy, face.rx, face.ry, reduce, cx, cy, rx, ry]);

    // Lock on, then breathe while scanning; settle when it stops — or veil.
    useEffect(() => {
        if (veiled) {
            if (reduce) {
                scale.set(VEIL_SCALE);
                blur.set(VEIL_BLUR_PX);
                return;
            }
            const opts = { duration: VEIL_S, delay: VEIL_DELAY_S, ease: EASE_OUT };
            const runs = [animate(scale, VEIL_SCALE, opts), animate(blur, VEIL_BLUR_PX, opts)];
            return () => runs.forEach((r) => r.stop());
        }
        if (reduce) {
            scale.set(1);
            blur.set(BLUR_PX);
            return;
        }
        let stopped = false;
        let runs: { stop: () => void }[] = [];
        const settle = (duration: number) => {
            runs = [
                animate(scale, 1, { duration, ease: EASE_OUT }),
                animate(blur, BLUR_PX, { duration, ease: EASE_OUT }),
            ];
            return Promise.all(runs);
        };
        // Coming from the open frame it is the lock-on; from mid-breath, a settle.
        const opening = scale.get() > SCAN_SCALE + 0.01;
        settle(opening ? LOCK_S : 0.9).then(() => {
            if (stopped || !scanning) return;
            runs = [
                animate(scale, [1, SCAN_SCALE, 1], { duration: BREATH_S, ease: 'easeInOut', repeat: Infinity }),
                animate(blur, [BLUR_PX, SCAN_BLUR_PX, BLUR_PX], { duration: BREATH_S, ease: 'easeInOut', repeat: Infinity }),
            ];
        });
        return () => {
            stopped = true;
            runs.forEach((r) => r.stop());
        };
    }, [scanning, veiled, reduce, scale, blur]);

    return (
        <motion.img
            src={src}
            alt=""
            aria-hidden
            className={`pointer-events-none absolute inset-0 h-full w-full object-cover ${className}`}
            style={{ filter, maskImage: mask, WebkitMaskImage: mask, willChange: 'filter, mask-image' }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.7, ease: EASE_OUT }}
        />
    );
}
