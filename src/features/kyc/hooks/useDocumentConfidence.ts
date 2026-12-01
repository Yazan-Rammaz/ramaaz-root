'use client';

import { useEffect, useRef, useState } from 'react';
import type { ScannerCorners } from '@/features/kyc/hooks/useDocumentScanner';

/** How long a quad must look like the document, unbroken, before we trust it (ms). */
const CONFIRM_MS = 450;
/** How long a trusted document may go unseen before we let go of it (ms). */
const RELEASE_MS = 350;

/**
 * Proportions a held document can show: an ID card is 1.586 (85.6 × 54 mm), a
 * passport's data page about 1.42 — with room for tilt and perspective.
 */
const RATIO_MIN = 1.25;
const RATIO_MAX = 1.9;
/** Opposite sides may differ this much (perspective), not more (a trapezoid of furniture). */
const SKEW_MAX = 1.45;
/** The least share of the frame a document held up to the camera covers. */
const AREA_MIN = 0.06;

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
            if (!sinceRef.current) sinceRef.current = now;
            lastGoodRef.current = now;
        } else {
            sinceRef.current = 0;
        }
    }, [corners, width, height]);

    useEffect(() => {
        const id = window.setInterval(() => {
            const now = performance.now();
            setConfident((was) => {
                if (was) return now - lastGoodRef.current <= RELEASE_MS;
                return sinceRef.current > 0 && now - sinceRef.current >= CONFIRM_MS;
            });
        }, 60);
        return () => window.clearInterval(id);
    }, []);

    return confident;
}
