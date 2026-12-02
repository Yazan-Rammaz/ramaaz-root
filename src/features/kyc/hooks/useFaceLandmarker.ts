'use client';

/**
 * useFaceLandmarker
 *
 * Loads the MediaPipe FaceLandmarker model once per page-load (singleton
 * pattern — the heavy WASM + model file is cached after the first call).
 *
 * Returns a `detect(video)` function that synchronously runs inference on
 * the current video frame and returns the raw `FaceLandmarkerResult` (which
 * includes the 478-landmark mesh we use for yaw estimation).
 *
 * The hook never throws — if the model fails to load `isReady` stays false
 * and `detect` returns null.
 */

import { useEffect, useRef, useState, useCallback } from 'react';
import type { FaceLandmarkerResult } from '@mediapipe/tasks-vision';

// ─── Singleton model cache ────────────────────────────────────────────────────
// Shared across all hook instances so we only pay the load cost once.
type FaceLandmarkerModule = typeof import('@mediapipe/tasks-vision');

let cachedLandmarker: import('@mediapipe/tasks-vision').FaceLandmarker | null = null;
let loadPromise: Promise<import('@mediapipe/tasks-vision').FaceLandmarker> | null = null;

/**
 * Self-hosted MediaPipe WASM, NOT cdn.jsdelivr.net.
 *
 * FilesetResolver loads vision_wasm_internal.js as a script, which CSP governs
 * under script-src — ours is `'self' 'unsafe-inline' 'unsafe-eval' blob:`, so a
 * jsdelivr fetch is blocked and the face landmarker never initialises.
 *
 * These files are copied from node_modules/@mediapipe/tasks-vision/wasm by the
 * `sync:vendor` script, so the served copy cannot drift from the installed
 * package version. Re-run it after bumping @mediapipe/tasks-vision.
 */
const MEDIAPIPE_BASE_URL = '/vendor/mediapipe';

const MODEL_ASSET_PATH =
    '/vendor/mediapipe/face_landmarker.task';

/** Whether the model is loaded and ready right now — never starts a download. */
export function landmarkerReady(): boolean {
    return !!cachedLandmarker;
}

/**
 * Fire-and-forget: starts the model download immediately.
 * Safe to call multiple times — the promise is cached after the first call.
 * Call this as early as possible (e.g. when the user enters the ID stage)
 * so the model is warm by the time FaceCaptureScreen mounts.
 */
export function kickstartLandmarker(): void {
    if (!loadPromise) loadPromise = loadLandmarker();
}

/**
 * Load the model and WAIT for it. Resolves true if it is ready to use.
 *
 * ── Why a screen would wait rather than warm ────────────────────────────────
 * The runtime is ~11.8MB of WebAssembly and the weights ~3.8MB, and on a real
 * administrator's connection that took over a minute. Started ALONGSIDE AWS's
 * own model it did not merely arrive late — it saturated the link and starved
 * the liveness detector, which failed with `RUNTIME_ERROR: Face detection model
 * loading timed out` while its own model sat in disk cache two milliseconds
 * away. A decoration took down the sign-in.
 *
 * Worse, it never finished: each failure tore the screen down mid-download, so
 * nothing was ever written to the cache and the next attempt began again from
 * zero. It could not converge.
 *
 * Awaiting it once, BEFORE anything else starts, fixes both. The download has
 * the connection to itself, it completes, and the browser caches it — every
 * later check finds it in milliseconds. The cost is paid once, in a place where
 * waiting is expected.
 *
 * ⚠️ NEVER REJECTS, and the timeout is the point. A missing model is a mesh
 * that does not draw; a promise that hangs is a sign-in that never starts. On
 * timeout the load carries on in the background — it may well finish and be
 * cached for next time — and the caller proceeds without it.
 */
export function ensureLandmarker(timeoutMs: number): Promise<boolean> {
    if (cachedLandmarker) return Promise.resolve(true);
    if (!loadPromise) loadPromise = loadLandmarker();
    return Promise.race([
        loadPromise.then((lm) => !!lm).catch(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
    ]);
}

async function loadLandmarker(): Promise<import('@mediapipe/tasks-vision').FaceLandmarker> {
    if (cachedLandmarker) return cachedLandmarker;

    const vision: FaceLandmarkerModule = await import('@mediapipe/tasks-vision');
    const { FaceLandmarker, FilesetResolver } = vision;

    const filesetResolver = await FilesetResolver.forVisionTasks(MEDIAPIPE_BASE_URL);

    const landmarker = await FaceLandmarker.createFromOptions(filesetResolver, {
        baseOptions: {
            modelAssetPath: MODEL_ASSET_PATH,
            delegate: 'GPU',
        },
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: true, // needed for yaw from rotation matrix
        runningMode: 'VIDEO',
        numFaces: 1,
    });

    cachedLandmarker = landmarker;
    return landmarker;
}

/**
 * The timestamp the shared model last saw.
 *
 * ⚠️ MODULE-LEVEL, because the LANDMARKER is module-level. `detectForVideo`
 * requires strictly increasing timestamps per model instance, and every caller
 * in the app — the live mesh's hook, the still below — is driving the SAME
 * cached instance. A per-caller counter satisfies nobody: two of them
 * interleaving would hand the model a timestamp it had already been given, and
 * it answers that with a throw rather than with landmarks.
 */
/*
 * The model's FIRST run is the expensive one (2026-11-24): the browser compiles
 * its GPU programs then, and the page is blocked for 3–5 s. It used to happen on
 * the first live frame — exactly when the camera had just appeared — so the
 * picture froze before the mesh showed. Run once on a blank image as soon as the
 * screen opens (while the QR is scanned, or the splash plays) and that cost is
 * paid where nobody is watching a moving picture. Once per page.
 */
let warmed: Promise<void> | null = null;
export function warmUpLandmarker(): Promise<void> {
    if (warmed) return warmed;
    warmed = (async () => {
        const ok = await ensureLandmarker(30_000);
        if (!ok || !cachedLandmarker || typeof document === 'undefined') return;
        const c = document.createElement('canvas');
        c.width = 256;
        c.height = 256;
        const ctx = c.getContext('2d');
        if (ctx) {
            ctx.fillStyle = '#808080';
            ctx.fillRect(0, 0, 256, 256);
        }
        try {
            cachedLandmarker.detectForVideo(c, nextStamp());
        } catch {
            /* a failed warm-up only means the first real frame pays instead */
        }
    })();
    return warmed;
}

let lastStamp = -1;

function nextStamp(): number {
    const now = performance.now();
    lastStamp = now > lastStamp ? now : lastStamp + 1;
    return lastStamp;
}

/**
 * Run the model ONCE over a still image — a photograph, not a stream.
 *
 * What it is for: the verdict screen has no camera. AWS tears its widget down
 * when the stream completes, so from then on the only thing on screen is the
 * frame that was kept — and the wireframe has to sit on THAT face. One
 * detection is all it needs, because a photograph does not move.
 *
 * ⚠️ The model is created in VIDEO running mode and stays that way. Switching
 * it to IMAGE would be the textbook answer and it is the wrong one here:
 * `setOptions` reloads the graph, the instance is shared with the live mesh,
 * and a mode flipped for one still would leave every later frame of the camera
 * being fed to a model expecting single images. `detectForVideo` takes any
 * `ImageSource`, an `HTMLImageElement` included — one call, one timestamp, and
 * nothing about the shared instance changes.
 *
 * ⚠️ NEVER THROWS AND NEVER HANGS. Everything it needs can be missing — the
 * model may not have downloaded, the image may hold no face, the GPU context
 * may be gone — and all of those answer `null`. The caller draws no wireframe
 * and shows what it showed before; a decoration must not be able to take out
 * the screen announcing somebody's verdict.
 */
export async function detectStill(
    image: HTMLImageElement,
    timeoutMs = 6000,
): Promise<FaceLandmarkerResult | null> {
    const ready = await ensureLandmarker(timeoutMs);
    if (!ready || !cachedLandmarker) return null;
    if (!image.naturalWidth || !image.naturalHeight) return null;
    try {
        return cachedLandmarker.detectForVideo(image, nextStamp());
    } catch {
        return null;
    }
}

// ─── Yaw estimation from nose–eye geometry ─────────────────────────────────
/**
 * Derives head yaw (degrees) from the Face Mesh landmark positions.
 *
 * Strategy: use the horizontal displacement of the nose tip (landmark 1)
 * relative to the midpoint of the two eye outer-corner landmarks (33, 263).
 * This is robust and works without needing the facial transformation matrix.
 *
 * Returns degrees:  +ve = turned LEFT (user's left), -ve = turned RIGHT.
 * Matches the Rekognition convention used in the existing liveness route.
 */
export function estimateYaw(result: FaceLandmarkerResult): number | null {
    const mesh = result.faceLandmarks?.[0];
    if (!mesh || mesh.length < 468) return null;

    // Left eye outer corner: 33, Right eye outer corner: 263
    // Nose tip: 1
    const leftEye = mesh[33];
    const rightEye = mesh[263];
    const noseTip = mesh[1];

    if (!leftEye || !rightEye || !noseTip) return null;

    const eyeMidX = (leftEye.x + rightEye.x) / 2;
    const eyeWidth = Math.abs(rightEye.x - leftEye.x);

    if (eyeWidth < 0.001) return null; // face too small / off-screen

    // Normalise nose offset to [-1, +1] over the eye span
    const normalised = (noseTip.x - eyeMidX) / (eyeWidth / 2);

    // Scale to degrees: ±1 normalised ≈ ±40°
    return normalised * 40;
}

// ─── Hook ────────────────────────────────────────────────────────────────────

export interface UseFaceLandmarkerReturn {
    /** True once the model is loaded and ready. */
    isReady: boolean;
    /** Error string if load failed, null otherwise. */
    loadError: string | null;
    /**
     * Run inference on the current video frame.
     * @param videoEl The live <video> element (must be playing).
     * @returns FaceLandmarkerResult or null when not ready / no frame.
     */
    detect: (videoEl: HTMLVideoElement) => FaceLandmarkerResult | null;
}

export function useFaceLandmarker(): UseFaceLandmarkerReturn {
    const [isReady, setIsReady] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);
    const landmarkerRef = useRef<import('@mediapipe/tasks-vision').FaceLandmarker | null>(null);

    useEffect(() => {
        let cancelled = false;

        const init = async () => {
            try {
                if (!loadPromise) loadPromise = loadLandmarker();
                const lm = await loadPromise;
                if (cancelled) return;
                landmarkerRef.current = lm;
                setIsReady(true);
            } catch (err) {
                if (cancelled) return;
                setLoadError(String(err));
            }
        };

        init();
        return () => {
            cancelled = true;
        };
    }, []);

    const detect = useCallback(
        (videoEl: HTMLVideoElement): FaceLandmarkerResult | null => {
            if (!landmarkerRef.current || !isReady) return null;
            if (videoEl.readyState < 2) return null;

            // MediaPipe VIDEO mode requires strictly increasing timestamps, and
            // the requirement is per MODEL — which is shared. See `nextStamp`.
            try {
                return landmarkerRef.current.detectForVideo(videoEl, nextStamp());
            } catch {
                return null;
            }
        },
        [isReady],
    );

    return { isReady, loadError, detect };
}
