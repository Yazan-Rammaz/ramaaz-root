'use client';

/**
 * A document-scanner worker started AHEAD of the ID screen (2026-12-03).
 *
 * Every ID screen used to create its own worker on mount, and a new worker has
 * to load and start OpenCV (~11MB) before it can find a single corner — seconds
 * of a live camera with nothing detected, paid again for the back side.
 *
 * Now one worker is warmed when the KYC flow opens (`prewarmScanner`), off the
 * main thread so the page never stalls, and the ID screen TAKES it
 * (`takeScanner`) — already loaded, detecting at once. Taking one starts the
 * next in the background, so the back side finds one waiting too.
 */

const DEFAULT_OPENCV_URL = '/vendor/opencv.js';
/** After a worker is taken, how long before the next one starts warming (ms) —
 *  so it does not compete with the screen that just took one. */
const NEXT_AFTER_MS = 3000;

export interface WarmScanner {
    worker: Worker;
    /** True once OpenCV is ready in it; false if it failed to start. */
    ready: Promise<boolean>;
    url: string;
}

let spare: WarmScanner | null = null;
let nextTimer: ReturnType<typeof setTimeout> | null = null;

function spawn(url: string): WarmScanner {
    const worker = new Worker(new URL('../workers/documentScanner.worker.ts', import.meta.url));
    const ready = new Promise<boolean>((resolve) => {
        const onMessage = (event: MessageEvent<{ type?: string }>) => {
            const type = event.data?.type;
            if (type !== 'ready' && type !== 'error') return;
            worker.removeEventListener('message', onMessage);
            resolve(type === 'ready');
        };
        worker.addEventListener('message', onMessage);
    });
    worker.postMessage({ type: 'init', opencvUrl: url });
    return { worker, ready, url };
}

/** Start a scanner worker loading OpenCV now, if none is waiting. */
export function prewarmScanner(url: string = DEFAULT_OPENCV_URL): void {
    if (spare || typeof window === 'undefined' || typeof Worker === 'undefined') return;
    spare = spawn(url);
}

/** A scanner worker for a screen — the warm one if there is one — and the next starts warming. */
export function takeScanner(url: string = DEFAULT_OPENCV_URL): WarmScanner {
    let taken: WarmScanner;
    if (spare && spare.url === url) {
        taken = spare;
        spare = null;
    } else {
        taken = spawn(url);
    }
    if (nextTimer) clearTimeout(nextTimer);
    nextTimer = setTimeout(() => {
        nextTimer = null;
        prewarmScanner(url);
    }, NEXT_AFTER_MS);
    return taken;
}
