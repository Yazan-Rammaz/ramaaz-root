'use client';

import { useEffect, useRef, useState } from 'react';
import type { ScannerCorners } from '@/features/kyc/hooks/useDocumentScanner';

/**
 * How long a quad must keep looking like the document before we trust it (ms).
 * Not unbroken: gaps shorter than GAP_MS do not restart it (2026-12-02). On a
 * background close to the card's colour, or with the card in a hand, the
 * detector drops a frame here and there — an unbroken run was never reached and
 * the ID was never picked up, where it used to be.
 */
const CONFIRM_MS = 300;
const GAP_MS = 400;
/** How long a trusted document may go unseen before we let go of it (ms). */
const RELEASE_MS = 500;

/**
 * Proportions a held document can show: an ID card is 1.586 (85.6 × 54 mm), a
 * passport's data page about 1.42 — with generous room for tilt, perspective, and an outline a thumb or a
 * same-coloured background pulls out of true (2026-12-02: widened from
 * 1.25–1.9, skew 1.45, area 6% — those refused cards held in a hand).
 */
const RATIO_MIN = 1.12;
const RATIO_MAX = 2.2;
/** Opposite sides may differ this much (perspective), not more (a trapezoid of furniture). */
const SKEW_MAX = 1.8;
/** The least share of the frame a document held up to the camera covers. */
const AREA_MIN = 0.04;

const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);

/** Whether a quad has the shape of the document, rather than any rectangle in shot. */
export function looksLikeDocument(c: ScannerCorners, width: number, height: number): boolean {
    const top = dist(c.topLeft, c.topRight);
    const bottom = dist(c.bottomLeft, c.bottomRight);
    const left = dist(c.topLeft, c.bottomLeft);
    const right = dist(c.topRight, c.bottomRight);
    if (!top || !bottom || !left || !right) return false;
    const skew = Math.max(top / bottom, bottom / top, left / right, right / left);
    if (skew > SKEW_MAX) return false;
    const w = (top + bottom) / 2;
    const h = (left + right) / 2;
    const ratio = Math.max(w, h) / Math.min(w, h);
    if (ratio < RATIO_MIN || ratio > RATIO_MAX) return false;
    return (w * h) / (width * height) >= AREA_MIN;
}

/**
 * The four corners named by WHERE THEY ARE around the card's centre, not by the
 * order the detector returned them (2026-12-01). With a tilted card or a
 * detector that starts its walk on a different corner, "topLeft" could be any of
 * the four — and a bracket shaped for the top-left, drawn there, pointed the
 * wrong way. Named by quadrant, every bracket points inward, toward the others.
 */
export function byQuadrant(c: ScannerCorners): ScannerCorners {
    const pts = [c.topLeft, c.topRight, c.bottomRight, c.bottomLeft];
    const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
    const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
    // Each corner's angle round the centre, clockwise from the middle of the LEFT
    // side — between the two left corners, so a wide card and a tall one both
    // come out top-left, top-right, bottom-right, bottom-left.
    const angle = (p: { x: number; y: number }) => {
        const a = Math.atan2(p.y - cy, p.x - cx); // -π..π, 0 = right
        return a + Math.PI; // 0..2π, 0 = the middle of the left side
    };
    const sorted = [...pts].sort((a, b) => angle(a) - angle(b));
    return { topLeft: sorted[0], topRight: sorted[1], bottomRight: sorted[2], bottomLeft: sorted[3] };
}

/**
 * Are we reasonably sure the quad in frame is THE document (2026-12-01)?
 *
 * OpenCV returns a clean quad for anything with four corners, many times a
 * second, and the screen used to react to every one — brackets snapping, the
 * surround going dark — over books, screens and desk edges. This trusts a quad
 * only once it has had a document's shape for CONFIRM_MS without a break, and
 * keeps trusting it through a dropped frame or two (RELEASE_MS) so it does not
 * flicker. Everything that animates onto the card, and the capture, waits on it.
 *
 * The decisions are made on a timer, not in render: corners stop arriving when
 * nothing is detected, and "it has been gone long enough" has to be noticed then.
 */
export function useDocumentConfidence(
    corners: ScannerCorners | null,
    width: number | undefined,
    height: number | undefined,
): boolean {
    const [confident, setConfident] = useState(false);
    const sinceRef = useRef(0);
    const lastGoodRef = useRef(0);

    useEffect(() => {
        const now = performance.now();
        if (corners && width && height && looksLikeDocument(corners, width, height)) {
            // A run restarts only after a real gap, not one missed frame.
            if (!sinceRef.current || now - lastGoodRef.current > GAP_MS) sinceRef.current = now;
            lastGoodRef.current = now;
        }
    }, [corners, width, height]);

    useEffect(() => {
        const id = window.setInterval(() => {
            const now = performance.now();
            setConfident((was) => {
                if (was) return now - lastGoodRef.current <= RELEASE_MS;
                return (
                    sinceRef.current > 0 &&
                    now - lastGoodRef.current <= GAP_MS &&
                    now - sinceRef.current >= CONFIRM_MS
                );
            });
        }, 60);
        return () => window.clearInterval(id);
    }, []);

    return confident;
}

/**
 * The card's corners held STEADY (2026-12-02): they move only when the card has
 * really moved — some corner more than `threshold` (frame px) from where it was
 * held — and otherwise stay put.
 *
 * Detection lands a few px off on every frame. Fed straight to the brackets and
 * the soft focus, each new reading restarted their glide toward a slightly
 * different spot, so both wobbled — and the blur shook with them, on the way in
 * and on the way out. Below the threshold that noise is ignored.
 */
export function useSteadyQuad(quad: ScannerCorners | null, threshold: number): ScannerCorners | null {
    const [held, setHeld] = useState<ScannerCorners | null>(quad);
    useEffect(() => {
        if (!quad) return;
        const moved = (a: ScannerCorners, b: ScannerCorners) =>
            Math.max(
                dist(a.topLeft, b.topLeft),
                dist(a.topRight, b.topRight),
                dist(a.bottomRight, b.bottomRight),
                dist(a.bottomLeft, b.bottomLeft),
            );
        setHeld((was) => (!was || moved(was, quad) > threshold ? quad : was));
    }, [quad, threshold]);
    return held;
}
