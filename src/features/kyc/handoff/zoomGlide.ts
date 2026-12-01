/**
 * A camera's zoom that GLIDES to its target (2026-12-01).
 *
 * Zoom controllers decide in steps — `LivenessCamera`'s moves a few percent at a
 * time, and a step applied straight to the camera is a visible jump. This takes
 * the target and moves the camera there smoothly: every frame it goes part of the
 * way (time constant `glideMs`), sending the camera a new value whenever the
 * glide crosses one of the camera's own steps. So zooming in, backing out and
 * returning to the start all read as one continuous camera move.
 *
 * One implementation for both places a camera is zoomed: the phone during a
 * hand-off (PhoneCamera, targets from the computer) and a phone using its own
 * camera directly (LivenessCamera).
 */

export interface ZoomCaps {
    min: number;
    max: number;
    step: number;
}

/** The track's zoom range and current value, or null when it has no zoom. */
export function zoomCaps(track: MediaStreamTrack): (ZoomCaps & { value: number }) | null {
    const caps = (track.getCapabilities?.() as { zoom?: ZoomCaps } | undefined)?.zoom;
    if (!caps || !(caps.max > caps.min)) return null;
    const value = (track.getSettings() as { zoom?: number }).zoom ?? caps.min;
    return { min: caps.min, max: caps.max, step: caps.step || 0.01, value };
}

export interface ZoomGlider {
    /** Where the camera should end up; it glides there. */
    setTarget: (value: number) => void;
    /** Stop gliding (the camera stays where it is). */
    stop: () => void;
}

export function glideZoom(
    track: MediaStreamTrack,
    caps: ZoomCaps & { value: number },
    glideMs = 160,
    /** The camera refused a value: it will not zoom, so stop asking. */
    onRefused?: () => void,
): ZoomGlider {
    let target: number | null = null;
    let current = caps.value;
    let applied = caps.value;
    let pending = false;
    let last = performance.now();
    let frame = 0;
    let stopped = false;

    const tick = (now: number) => {
        if (stopped || track.readyState === 'ended') return;
        frame = requestAnimationFrame(tick);
        const dt = Math.min(100, now - last);
        last = now;
        if (target === null) return;
        current += (target - current) * (1 - Math.exp(-dt / glideMs));
        const grid = caps.step || 0.01;
        const next = Math.min(caps.max, Math.max(caps.min, caps.min + Math.round((current - caps.min) / grid) * grid));
        if (pending || Math.abs(next - applied) < grid * 0.5) return;
        pending = true;
        track
            .applyConstraints({ advanced: [{ zoom: next } as MediaTrackConstraintSet] })
            .then(() => {
                applied = next;
            })
            .catch(() => {
                target = null;
                onRefused?.();
            })
            .finally(() => {
                pending = false;
            });
    };
    frame = requestAnimationFrame(tick);

    return {
        setTarget: (value) => {
            target = Math.min(caps.max, Math.max(caps.min, value));
        },
        stop: () => {
            stopped = true;
            cancelAnimationFrame(frame);
        },
    };
}
