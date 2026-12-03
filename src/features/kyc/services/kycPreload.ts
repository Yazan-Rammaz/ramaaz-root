import { CAPTURE_PORTRAIT } from '@/features/kyc/config/capture';

/**
 * The KYC runtimes' files, fetched into the browser's cache in the background
 * (2026-12-03) — so the face screen's mesh model and the ID scanner's OpenCV
 * load from cache instead of downloading while the person waits. Started by
 * `KycPreload` once any page has loaded and the browser is idle.
 *
 * ── Download only, never run ────────────────────────────────────────────────
 * Only the BYTES. Nothing is created or run here: the face model's first run
 * compiles GPU programs and blocks the page for 3–5 s, which belongs behind the
 * face screen's splash (`warmUpLandmarker`), not on whatever page is open.
 *
 * One file at a time at low priority, so it never competes with the page.
 * `public/_headers` keeps /vendor/* cached for 30 days.
 */
const FILES = [
    '/vendor/mediapipe/vision_wasm_internal.js',
    '/vendor/mediapipe/vision_wasm_internal.wasm',
    '/vendor/mediapipe/face_landmarker.task',
    ...(CAPTURE_PORTRAIT.enabled ? ['/vendor/mediapipe/selfie_segmenter.tflite'] : []),
    // The ID scanner's OpenCV (~11MB) — see scannerPool.
    '/vendor/opencv.js',
    // The liveness check's face detector.
    '/vendor/tfjs-wasm/tfjs-backend-wasm-simd.wasm',
    '/vendor/blazeface/model.json',
    '/vendor/blazeface/group1-shard1of1.bin',
];

let started = false;

export async function preloadKycAssets(): Promise<void> {
    if (started) return;
    started = true;
    // The library's own code (a separate chunk), parsed but not started.
    await import('@mediapipe/tasks-vision').catch(() => null);
    for (const url of FILES) {
        try {
            const res = await fetch(url, { priority: 'low' } as RequestInit);
            // Read to the end — an unread body is not a finished download.
            if (res.ok) await res.arrayBuffer();
        } catch {
            /* offline or blocked: the KYC screens load it as before */
        }
    }
}
