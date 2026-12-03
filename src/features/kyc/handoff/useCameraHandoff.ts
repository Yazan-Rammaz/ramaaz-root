'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchIceServers, iceGatheringComplete, newRoomId, putSdp, waitForSdp } from './signaling';
import { installCameraShim, uninstallCameraShim, endRelayedTrack } from './cameraShim';
import { connectRemoteZoom, disconnectRemoteZoom } from './remoteZoom';

/**
 * The desktop half of the camera hand-off.
 *
 * Builds one WebRTC offer, publishes the URL a phone should open, waits for the
 * answer, and — once video arrives — installs the shim so every existing camera
 * screen picks it up untouched.
 *
 * ── One room per step, and why ──────────────────────────────────────────────
 * Each call to `start()` mints a fresh room id and a fresh RTCPeerConnection,
 * so face verification, ID front and ID back each get their own QR. That is not
 * bookkeeping: the room is write-once per role and self-destructs when the
 * answer is read, so a room CANNOT be reused for a second step even if we
 * wanted it to. It also means a QR photographed off the screen is spent the
 * moment its step completes.
 *
 * The camera the phone should open differs per step too, which is the other
 * reason the URL is rebuilt each time — a selfie wants the front camera and a
 * document wants the back one.
 */

export type HandoffFacing = 'user' | 'environment';

/**
 * What travels over the data channel, in both directions of understanding.
 *
 * Shared with the phone page so the two ends cannot drift — this is the whole
 * protocol between them, and it is small on purpose.
 */
export type HandoffMessage =
    /** A line of the check's guidance, to show over the viewfinder. */
    | { type: 'hint'; text: string }
    /** Whether live video is still wanted. False = freeze and stop filming. */
    | { type: 'camera'; live: boolean }
    /**
     * Where the check is (2026-11-24): the phone is the screen the person looks at
     * during a hand-off, so it draws the same frame — mesh, checking, the verdict.
     */
    | { type: 'stage'; stage: PhoneStage }
    /** How full AWS's oval-match bar is, 0..1 (null: no bar on screen). */
    | { type: 'progress'; value: number | null }
    /** PHONE → computer: the person pressed retry on the phone. */
    | { type: 'retry' }
    /** The computer is finished with this camera: the phone closes it now (see stop). */
    | { type: 'end' }
    /** The ID scanner's screen, drawn on the phone (2026-11-24). */
    | { type: 'id'; id: IdMirror }
    /** The captured card while it is checked (sent once per capture, small). */
    | { type: 'idPreview'; src: string | null }
    /** PHONE → computer: its camera's zoom range and current value (remoteZoom). */
    | { type: 'zoomCaps'; min: number; max: number; step: number; value: number }
    /** The zoom the computer wants the phone's camera at; the phone glides there. */
    | { type: 'zoom'; value: number };

/**
 * What the ID scanner shows, for the phone to draw over its own picture.
 * `corners` are the card's, as fractions of the VIDEO (the same stream on both
 * ends), so each screen maps them onto its own frame.
 */
export type IdMirror = {
    state: 'idle' | 'aligning' | 'capturing' | 'processing' | 'success' | 'done';
    status: string;
    color: string;
    corners: [number, number][] | null;
    locked: boolean;
    /** The hold-steady bar, 0..1 (null: not shown). */
    hold: number | null;
    holdReady: boolean;
    side: 'front' | 'back';
    passport: boolean;
    /** Every side is captured: the phone may finish. */
    finished: boolean;
    /** Waiting to start, or the camera failed: the phone offers Retry. */
    canRetry: boolean;
};

/** The check's state, as the phone draws it. */
export type PhoneStage = 'live' | 'checking' | 'passed' | 'failed' | 'unavailable';

export type HandoffPhase =
    | 'idle'
    /** Building the offer and gathering ICE. Brief, but not instant. */
    | 'preparing'
    /** QR is on screen; nobody has scanned it yet. */
    | 'waiting'
    /** Answer received, media negotiating. */
    | 'connecting'
    /** Video is flowing and the shim is installed. */
    | 'live'
    | 'failed';

/*
 * `disconnected` is often a passing state, not an end: ICE's consent checks
 * arrive late while the computer is busy (AWS's detector, measured 2026-11-24)
 * and the link reports `disconnected` for a second before it recovers. Ending
 * the hand-off right then killed a working phone camera — the phone said
 * "session ended" and the computer's next attempt waited for ever on a camera
 * that was gone. So a drop is given this long to come back; `failed` and
 * `closed` still end it at once.
 */
const DROP_GRACE_MS = 8000;

/** The error when a phone scanned but no connection could be made (see start). */
export const LINK_FAILED = 'link-failed';

/** Above this much unsent on the data channel, state updates wait for the next beat. */
const CHANNEL_BACKLOG_BYTES = 16_000;

/** The shortest `connecting`: one full sweep of the frame's scan line (HandoffQr). */
const SCAN_MIN_MS = 1600;

/**
 * How long a code waits to be scanned before it is replaced, silently (ms). The
 * signaling room behind it lives two minutes (`waitForSdp`'s 410); replaced well
 * inside that, so no code on screen is ever one that has expired.
 */
const CODE_REFRESH_MS = 100_000;

/** Resolves when the peer link is connected; rejects if it fails, closes or is aborted. */
function linkConnected(pc: RTCPeerConnection, signal: AbortSignal): Promise<void> {
    if (pc.connectionState === 'connected') return Promise.resolve();
    return new Promise((resolve, reject) => {
        const done = () => {
            pc.removeEventListener('connectionstatechange', check);
            signal.removeEventListener('abort', aborted);
        };
        const check = () => {
            if (pc.connectionState === 'connected') {
                done();
                resolve();
            } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
                done();
                // Named, so the screen can say what happened (LINK_FAILED).
                reject(Object.assign(new Error('The phone could not connect.'), { name: 'LinkFailed' }));
            }
        };
        const aborted = () => {
            done();
            reject(new DOMException('aborted', 'AbortError'));
        };
        pc.addEventListener('connectionstatechange', check);
        signal.addEventListener('abort', aborted);
    });
}

/**
 * Resolves when the phone's video is flowing. A remote track is `muted` until
 * media arrives on it, and unmutes with the first packets.
 */
function firstVideo(stream: MediaStream, signal: AbortSignal): Promise<void> {
    const track = stream.getVideoTracks()[0];
    if (!track || !track.muted) return Promise.resolve();
    return new Promise((resolve, reject) => {
        const done = () => {
            track.removeEventListener('unmute', unmuted);
            signal.removeEventListener('abort', aborted);
        };
        const unmuted = () => {
            done();
            resolve();
        };
        const aborted = () => {
            done();
            reject(new DOMException('aborted', 'AbortError'));
        };
        track.addEventListener('unmute', unmuted);
        signal.addEventListener('abort', aborted);
    });
}

export function useCameraHandoff({ onPhoneRetry }: { onPhoneRetry?: () => void } = {}) {
    // Read through a ref: the channel handler is set once, the callback changes.
    const retryRef = useRef(onPhoneRetry);
    useEffect(() => {
        retryRef.current = onPhoneRetry;
    }, [onPhoneRetry]);
    const [phase, setPhase] = useState<HandoffPhase>('idle');
    const [url, setUrl] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    const pcRef = useRef<RTCPeerConnection | null>(null);
    /**
     * Carries AWS's guidance to the phone — "move closer", "hold still".
     *
     * ⚠️ Not a nicety. During the check the user is looking at their PHONE,
     * because that is where the camera is. Every instruction the check gives is
     * rendered on the computer, behind them. Without this they are told to move
     * closer by a screen they cannot see, and the check fails for reasons they
     * were never shown.
     *
     * Created on the OFFERER before `createOffer()`, which is what puts the
     * data channel's m-line in the SDP. Added afterwards it would need a second
     * negotiation, and the whole point of this signaling design is that there
     * is exactly one exchange.
     */
    const hintsRef = useRef<RTCDataChannel | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const streamRef = useRef<MediaStream | null>(null);

    /** Tear down everything, and always put the camera stack back. */
    const stop = useCallback(() => {
        abortRef.current?.abort();
        abortRef.current = null;

        // Say so before closing (2026-11-25). Closing alone, the phone only learnt it
        // when the link timed out — up to ~30 s of its camera still filming after face
        // reverify ended on a failure or a cancel. Best effort; the channel's close,
        // just below, tells the phone too.
        if (hintsRef.current?.readyState === 'open') {
            try {
                hintsRef.current.send(JSON.stringify({ type: 'end' } satisfies HandoffMessage));
            } catch {
                /* closing anyway */
            }
        }
        hintsRef.current?.close();
        hintsRef.current = null;

        pcRef.current?.close();
        pcRef.current = null;

        streamRef.current?.getTracks().forEach(endRelayedTrack);
        streamRef.current = null;

        // Unconditional: leaving the shim installed after a hand-off ends would
        // point every later camera request at a dead stream, and the screens
        // would show a frozen frame rather than an error anybody could act on.
        uninstallCameraShim();
        disconnectRemoteZoom();

        setPhase('idle');
        setUrl(null);
        setError(null);
    }, []);

    // Covers the case no explicit teardown can: the component unmounting mid
    // hand-off, which is what a navigation between steps does.
    useEffect(() => stop, [stop]);

    const start = useCallback(
        async (facing: HandoffFacing) => {
            /*
             * `silent`: a code REFRESHED in place (2026-12-01). A code's room on the
             * signaling relay lives two minutes; a QR left on screen longer was
             * scanned into a room that was gone, and the phone sat on a black
             * camera until somebody pressed "New code". Now, while a code waits,
             * it is replaced before it expires (CODE_REFRESH_MS) — and if one does
             * expire anyway (a laptop asleep), it is replaced then. Either way
             * SILENTLY: the phase stays `waiting`, the old code stays up until the
             * new one is ready, and the frame just swaps it — no generating
             * animation, no blur.
             */
            const run = async (silent: boolean): Promise<void> => {
                if (silent) {
                    // Only this code's resources: nothing on screen changes. The
                    // channel is let go of BEFORE it closes, so its close handler
                    // does not read the refresh as the hand-off ending.
                    abortRef.current?.abort();
                    abortRef.current = null;
                    const oldChannel = hintsRef.current;
                    hintsRef.current = null;
                    oldChannel?.close();
                    pcRef.current?.close();
                    pcRef.current = null;
                } else {
                    stop();
                    setPhase('preparing');
                    setError(null);
                }

                const room = newRoomId();
                const roomUrl = `${window.location.origin}/handoff/${room}?c=${facing}`;
                // Known now, so the frame can draw THIS code blurred while it is made, and
                // the blur lifts off the same dots (2026-12-01). It cannot be scanned through
                // the blur; `phase` still says when it is ready. (A silent refresh keeps
                // the old code up until the new one is ready — below.)
                if (!silent) setUrl(roomUrl);
                const abort = new AbortController();
                abortRef.current = abort;

                try {
                    const iceServers = await fetchIceServers();
                    if (abort.signal.aborted) return;
                    const pc = new RTCPeerConnection({ iceServers });
                    pcRef.current = pc;

                    // recvonly: this side never sends. The desktop has no camera —
                    // that is the entire reason we are here — and asking for a
                    // sendrecv transceiver would make the browser try to open one.
                    pc.addTransceiver('video', { direction: 'recvonly' });

                    // Before createOffer — see hintsRef.
                    hintsRef.current = pc.createDataChannel('hints', {
                        /*
                         * Ordered and reliable (2026-12-02). It was unordered with no
                         * retransmits, for freshness — but then the ID's "finished"
                         * could arrive after the "end" that follows it, or not at all,
                         * and the phone said "session ended" over a passed check.
                         * Freshness now comes from not sending into a backlog (post).
                         */
                        ordered: true,
                    });
                    // The phone closed its page (or its browser): the channel closes within
                    // a moment, long before the connection admits it is gone — and in the
                    // meantime every camera screen was fed black ("Too dark — find more
                    // light"). The hand-off ends now, which opens a new QR (2026-11-24).
                    // This hand-off's own channel: a LATER one replaces it in hintsRef.
                    const channel = hintsRef.current;
                    channel.addEventListener('message', (m) => {
                        try {
                            const msg = JSON.parse(String(m.data)) as HandoffMessage;
                            if (msg.type === 'retry') retryRef.current?.();
                            // The phone's camera can zoom: the capture screen's auto-zoom
                            // drives it from here (remoteZoom).
                            if (msg.type === 'zoomCaps') {
                                connectRemoteZoom(msg, (value) => {
                                    if (channel.readyState === 'open') {
                                        channel.send(
                                            JSON.stringify({
                                                type: 'zoom',
                                                value,
                                            } satisfies HandoffMessage),
                                        );
                                    }
                                });
                            }
                        } catch {
                            /* not ours */
                        }
                    });
                    channel.addEventListener('close', () => {
                        // Only while it is still THE hand-off. Starting a new code closes the
                        // old channel, and its close arrives after the new one has begun: ending
                        // "the hand-off" then killed the NEW one, and the frame went black
                        // (the retry under the QR, 2026-11-24).
                        if (hintsRef.current !== channel) return;
                        stop();
                    });

                    const streamReady = new Promise<MediaStream>((resolve) => {
                        pc.ontrack = (e) => {
                            /*
                             * No jitter buffer to speak of (2026-12-02): the browser's
                             * default holds frames back for smoothness, and every frame
                             * it holds is a frame the scanner sees late — the computer
                             * captured while the phone still showed scanning. Live
                             * detection wants the newest frame, not the smoothest.
                             */
                            try {
                                (e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number }).jitterBufferTarget = 0;
                                (e.receiver as RTCRtpReceiver & { playoutDelayHint?: number }).playoutDelayHint = 0;
                            } catch {
                                /* not supported here: the default delay */
                            }
                            resolve(e.streams[0] ?? new MediaStream([e.track]));
                        };
                    });

                    await pc.setLocalDescription(await pc.createOffer());
                    await iceGatheringComplete(pc);
                    await putSdp(room, 'offer', pc.localDescription?.sdp ?? '');

                    // Only now is there something to scan.
                    if (silent) setUrl(roomUrl);
                    setPhase('waiting');

                    // Waited for until the code is due for a refresh, not longer.
                    const answerWait = new AbortController();
                    abort.signal.addEventListener('abort', () => answerWait.abort());
                    let due = false;
                    const refreshTimer = setTimeout(() => {
                        due = true;
                        answerWait.abort();
                    }, CODE_REFRESH_MS);
                    let answer: string;
                    // The phone opened the code (the relay's 202): "scanned" from now,
                    // and the code is no longer replaced while its camera is allowed.
                    let scannedAt = 0;
                    const onSeen = () => {
                        clearTimeout(refreshTimer);
                        scannedAt = performance.now();
                        setPhase('connecting');
                    };
                    try {
                        answer = await waitForSdp(room, 'answer', answerWait.signal, undefined, onSeen);
                    } catch (err) {
                        clearTimeout(refreshTimer);
                        if (abort.signal.aborted) return;
                        // Due, or expired anyway: a fresh code, silently.
                        if (due || (err as Error)?.name === 'RoomExpired') return run(true);
                        throw err;
                    }
                    clearTimeout(refreshTimer);
                    if (abort.signal.aborted) return;

                    if (!scannedAt) {
                        scannedAt = performance.now();
                        setPhase('connecting');
                    }
                    await pc.setRemoteDescription({ type: 'answer', sdp: answer });

                    const stream = await streamReady;
                    if (abort.signal.aborted) return;

                    /*
                     * `connecting` holds until the phone's video is actually arriving,
                     * and for at least one sweep of the frame's scan line (2026-12-01).
                     *
                     * The phone now answers the moment its page opens and puts its camera
                     * in only once the person allows it (PhoneCamera), so this phase is
                     * "scanned, waiting for the phone's camera" — prompt included. Going
                     * live on the link alone would hand the camera screens a track with
                     * nothing in it yet.
                     */
                    await linkConnected(pc, abort.signal);
                    await firstVideo(stream, abort.signal);
                    const wait = SCAN_MIN_MS - (performance.now() - scannedAt);
                    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
                    if (abort.signal.aborted) return;

                    streamRef.current = stream;
                    installCameraShim(stream);
                    setPhase('live');
                    setUrl(null);

                    // If the phone walks away, the shim is feeding a dead stream —
                    // so the hand-off ends rather than leaving every camera screen
                    // frozen on the last frame it received.
                    // The same when the phone's video track itself ends (its camera
                    // closed) while the connection lingers.
                    stream.getVideoTracks().forEach((t) => t.addEventListener('ended', stop));
                    let dropTimer: ReturnType<typeof setTimeout> | null = null;
                    pc.addEventListener('connectionstatechange', () => {
                        if (dropTimer) {
                            clearTimeout(dropTimer);
                            dropTimer = null;
                        }
                        if (pc.connectionState === 'failed' || pc.connectionState === 'closed') stop();
                        else if (pc.connectionState === 'disconnected') dropTimer = setTimeout(stop, DROP_GRACE_MS);
                    });
                } catch (err) {
                    if ((err as Error)?.name === 'AbortError') return;
                    console.error('[handoff] failed:', err);
                    /*
                     * Scanned, but the two could not reach each other (2026-12-02): no
                     * route between the networks — mobile data, Wi-Fi that keeps
                     * devices apart, a VPN. Not "couldn't create the code"; and the
                     * link is closed so the phone says the same at once.
                     */
                    if ((err as Error)?.name === 'LinkFailed') {
                        const ch = hintsRef.current;
                        hintsRef.current = null;
                        ch?.close();
                        pcRef.current?.close();
                        pcRef.current = null;
                        setError(LINK_FAILED);
                    } else {
                        setError((err as Error)?.message ?? 'The hand-off could not be started.');
                    }
                    setPhase('failed');
                }
            };
            return run(false);
        },
        [stop],
    );

    /**
     * Send one message to the phone. Silently does nothing before the channel
     * opens, which is most of the hand-off's life.
     *
     * JSON rather than bare text: the channel carries two kinds of message now
     * — the check's guidance, and whether live video is still wanted — and a
     * plain string cannot say which it is.
     */
    /*
     * The ID mirror is sent only when the channel is not backed up (2026-12-02). It is
     * "the latest state", resent on the next beat; queued behind a backlog it
     * reached the phone late and in a burst — the phone still scanning after the
     * computer had captured. Returns whether it went.
     */
    const post = useCallback((msg: HandoffMessage): boolean => {
        const ch = hintsRef.current;
        if (ch?.readyState !== 'open') return false;
        // One-off messages (stage, camera, the card preview) always go.
        if (msg.type === 'id' && ch.bufferedAmount > CHANNEL_BACKLOG_BYTES) return false;
        ch.send(JSON.stringify(msg));
        return true;
    }, []);

    const sendHint = useCallback((text: string) => post({ type: 'hint', text }), [post]);

    /**
     * Tell the phone whether its camera is still wanted.
     *
     * Sent when the check stops needing live video — it has what it is going to
     * judge, and the phone should stop filming and show what was captured
     * rather than a live picture of somebody waiting.
     */
    const sendCameraLive = useCallback((live: boolean) => post({ type: 'camera', live }), [post]);

    const sendStage = useCallback((stage: PhoneStage) => post({ type: 'stage', stage }), [post]);
    const sendProgress = useCallback((value: number | null) => post({ type: 'progress', value }), [post]);
    const sendId = useCallback((id: IdMirror) => post({ type: 'id', id }), [post]);
    const sendIdPreview = useCallback((src: string | null) => post({ type: 'idPreview', src }), [post]);

    return {
        phase,
        url,
        error,
        start,
        stop,
        sendHint,
        sendCameraLive,
        sendStage,
        sendProgress,
        sendId,
        sendIdPreview,
    };
}
