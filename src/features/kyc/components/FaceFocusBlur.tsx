'use client';

import { motion } from 'motion/react';
import type { StillMesh } from '@/features/kyc/hooks/useStillMesh';
import { coverCrop } from '@/features/kyc/services/faceMesh';

/** The blur at the edges (px). */
const BLUR_PX = 8;

/**
 * A photo of a face, clear on the face and blurring GRADUALLY toward the edges
 * (2026-12-01) — the same look as the live camera's glass (liveness.css,
 * `--live-glass-mask`), for a still: the face-comparison result.
 *
 * A blurred copy of the photo over the sharp one, masked by an ellipse round the
 * face: transparent on the face, rising smoothly to full at the edges. The face's
 * place comes from the face model's reading of this photo (`useStillMesh`); with
 * none, it is centred a little high, where a face in this frame sits.
 *
 * Fades in when it mounts.
 */
export function FaceFocusBlur({
    src,
    mesh,
    box,
    className = '',
}: {
    src: string;
    mesh: StillMesh;
    /** The frame's size in XD px — the photo fills it like `object-cover`. */
    box: { w: number; h: number };
    /** e.g. the mirror class, so the copy lines up with the photo under it. */
    className?: string;
}) {
    // The face's centre and half-size in the frame, 0..1 — in the UNMIRRORED
    // picture: the mask mirrors with the copy it is on.
    let cx = 0.5;
    let cy = 0.44;
    let rx = 0.26;
    let ry = 0.3;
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
            cx = (x0 + x1) / 2;
            cy = (y0 + y1) / 2;
            rx = (x1 - x0) / 2;
            ry = (y1 - y0) / 2;
        }
    }
    const mask = `radial-gradient(ellipse ${(rx * 260).toFixed(1)}% ${(ry * 260).toFixed(1)}% at ${(cx * 100).toFixed(1)}% ${(cy * 100).toFixed(1)}%, transparent 0%, transparent 34%, rgb(0 0 0 / 0.08) 42%, rgb(0 0 0 / 0.22) 52%, rgb(0 0 0 / 0.42) 63%, rgb(0 0 0 / 0.65) 75%, rgb(0 0 0 / 0.86) 88%, #000 100%)`;

    return (
        <motion.img
            src={src}
            alt=""
            aria-hidden
            className={`pointer-events-none absolute inset-0 h-full w-full object-cover ${className}`}
            style={{ filter: `blur(${BLUR_PX}px) saturate(1.1)`, maskImage: mask, WebkitMaskImage: mask }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
        />
    );
}
