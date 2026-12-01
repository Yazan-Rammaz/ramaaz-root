/**
 * The phone camera's zoom, reachable from the computer (2026-12-01).
 *
 * During a hand-off the computer only holds a RELAYED copy of the phone's video,
 * and a relayed track has no zoom — so `LivenessCamera`'s automatic zoom, which
 * is driven by AWS's match bar on the computer, had nothing to turn. The phone
 * owns the camera, so the phone does the zooming: it reports its camera's zoom
 * range, the computer's controller decides the target exactly as it does for a
 * local camera, and the target travels back over the data channel. The phone
 * glides to it smoothly (PhoneCamera), rather than stepping.
 *
 * Module state, like the camera shim beside it: there is one hand-off at a time,
 * and the two ends of it (the hand-off hook and the capture screen) are
 * different components that never meet.
 */

export interface ZoomRange {
    min: number;
    max: number;
    step: number;
}

let range: ZoomRange | null = null;
let initial = 1;
let send: ((value: number) => void) | null = null;

/** The phone reported its camera's zoom (useCameraHandoff). */
export function connectRemoteZoom(caps: ZoomRange & { value: number }, post: (value: number) => void): void {
    range = { min: caps.min, max: caps.max, step: caps.step };
    initial = caps.value;
    send = post;
}

/** The hand-off ended: there is no phone camera to zoom any more. */
export function disconnectRemoteZoom(): void {
    range = null;
    send = null;
}

/** The phone camera's zoom range and starting value, or null when there is none. */
export function remoteZoom(): { range: ZoomRange; value: number; set: (value: number) => void } | null {
    if (!range || !send) return null;
    const post = send;
    return { range, value: initial, set: (value) => post(value) };
}
