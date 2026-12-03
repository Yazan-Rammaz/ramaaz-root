'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Icon } from '@/components/ui/Icon';
import type { HandoffMessage, IdMirror, PhoneStage } from './useCameraHandoff';
import { CornerBrackets } from '@/features/kyc/components/CornerBrackets';
import { warmUpLandmarker } from '@/features/kyc/hooks/useFaceLandmarker';
import { FaceMesh } from '@/features/kyc/components/FaceMesh';
import { AiMatchMeter } from '@/features/kyc/components/AiMatchMeter';
import { DocFocus } from '@/features/kyc/components/DocFocus';
import { ScanOverlay } from '@/features/kyc/handoff/HandoffQr';
import { byQuadrant, useSteadyQuad } from '@/features/kyc/hooks/useDocumentConfidence';
import { glideZoom, zoomCaps, type ZoomGlider } from '@/features/kyc/handoff/zoomGlide';
import { LivenessVerdict } from '@/features/kyc/components/LivenessVerdict';
import { CAPTURE_LIVE_GLASS, GLASS_VARS } from '@/features/kyc/config/capture';
import '@/features/kyc/components/liveness.css';
import { MIRROR_CLASS } from '@/features/kyc/config/capture';
import {
    fetchIceServers,
    iceGatheringComplete,
    putSdp,
    waitForSdp,
} from './signaling';

/**
 * The phone half. Opens the camera, answers the desktop's offer, streams.
 *
 * ── What this page deliberately is not ──────────────────────────────────────
 * It has no session, sets no cookie, reads no challenge and posts no image. It
 * cannot advance a sign-in, and nothing it does is trusted: it is a camera on
 * the end of a wire. Everything that judges a face or a document still happens
 * on the desktop, against the same backend, through the same checks.
 *
 * That is what lets the room carry no auth. Whoever holds the QR can offer a
 * camera to this step — and that camera's output then has to pass liveness and
 * match the enrolled face, exactly as the desktop's would.
 *
 * ── Camera only. No file picker. ────────────────────────────────────────────
 * `getUserMedia` and nothing else. An `<input type="file" capture>` looks like
 * the same thing and is not: on both iOS and Android it offers the photo
 * library beside the camera, which would let somebody submit a photograph of a
 * photograph. The whole point of capturing live is that they cannot.
 */
/*
 * The phone's video sender (2026-11-24). The link to the computer dropped 10–18 s
 * into a face check — the moment AWS starts uploading the recording from the
 * computer over the same Wi-Fi. The phone's video had no cap and normal priority,
 * which is the setup where it is the one squeezed out. Capped at a rate a face
 * check reads well at, marked high priority (and its packets too, where the
 * browser supports it), and still 'maintain-resolution': under pressure it drops
 * frames, never sharpness.
 */
const SEND_MAX_BITRATE = 1_500_000;
function tuneSender(sender: RTCRtpSender) {
    const params = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
    params.degradationPreference = 'maintain-resolution';
    params.encodings = (params.encodings?.length ? params.encodings : [{}]).map((e) => ({
        ...e,
        maxBitrate: SEND_MAX_BITRATE,
        maxFramerate: 30,
        priority: 'high',
        networkPriority: 'high',
    })) as RTCRtpEncodingParameters[];
    void sender.setParameters(params).catch(() => {});
}

/** How quickly the camera's zoom glides to the computer's target (time constant, ms). */
const ZOOM_GLIDE_MS = 160;

/** The camera preview's blur until the computer is connected (px). */
const CONNECT_BLUR = 12;

export function PhoneCamera({ room, facing }: { room: string; facing: 'user' | 'environment' }) {
    const t = useTranslations('auth');
    const [phase, setPhase] = useState<
        'starting' | 'waiting' | 'live' | 'ended' | 'failed' | 'unreachable'
    >('starting');
    const [error, setError] = useState<string | null>(null);
    /**
     * The check's current instruction, relayed from the computer.
     *
     * The user is looking at THIS screen — it is where the camera is — while
     * every "move closer" and "hold still" is rendered on the computer behind
     * them. Shown large and over the picture, because it is the only thing on
     * this screen they need to read.
     */
    const [hint, setHint] = useState<string | null>(null);
    /**
     * Whether the computer still wants live video.
     *
     * Goes false once the check has what it will judge. The viewfinder then
     * freezes on the captured frame and the camera stops transmitting — showing
     * a live picture of somebody waiting for a verdict is both pointless and,
     * with the phone held at their face, faintly unpleasant.
     */
    const [cameraLive, setCameraLive] = useState(true);
    /*
     * The face check, mirrored (2026-11-24). During a hand-off the person looks at
     * THIS screen, so it draws what the computer draws: the frame's corners, the
     * mesh, the hint, AWS's match bar — then checking, then green or red. The
     * computer still runs and judges the check; this only shows it.
     */
    const mirror = facing === 'user';
    /** The ID scanner's screen, relayed (ID hand-off only). */
    const [idState, setIdState] = useState<IdMirror | null>(null);
    const [idPreview, setIdPreview] = useState<string | null>(null);
    /** The picture's own size, to put the card's corners where they are on THIS frame. */
    const [videoSize, setVideoSize] = useState<{ w: number; h: number } | null>(null);
    /** A face on the camera now — the glass fades in around it (FaceMesh `onFace`). */
    const [faceOn, setFaceOn] = useState(false);
    const [stage, setStage] = useState<PhoneStage>('live');
    const [progress, setProgress] = useState<number | null>(null);
    const [snapshot, setSnapshot] = useState<string | null>(null);
    const snapshotRef = useRef<string | null>(null);
    useEffect(() => {
        snapshotRef.current = snapshot;
    }, [snapshot]);
    /** Passed: the camera is off for good and the verdict stays; a closing link is not "ended". */
    const doneRef = useRef(false);
    const [done, setDone] = useState(false);
    const matchRef = useRef(0);
    const meshCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const channelRef = useRef<RTCDataChannel | null>(null);
    /** The glass: a softened second copy of the picture, masked to the face where the mesh finds it. */
    const glassRef = useRef<HTMLVideoElement | null>(null);
    const placeGlass = useCallback((b: { cx: number; cy: number; rx: number; ry: number }) => {
        const el = glassRef.current;
        if (!el) return;
        const pad = CAPTURE_LIVE_GLASS.ovalPad;
        // The copy carries the mirror itself, so it takes the raw (unmirrored) centre — as on the computer.
        el.style.setProperty('--live-glass-cx', b.cx.toFixed(4));
        el.style.setProperty('--live-glass-cy', b.cy.toFixed(4));
        el.style.setProperty('--live-glass-rx', (b.rx * pad).toFixed(4));
        el.style.setProperty('--live-glass-ry', (b.ry * pad).toFixed(4));
    }, []);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const videoRef = useRef<HTMLVideoElement>(null);
    const pcRef = useRef<RTCPeerConnection | null>(null);
    const streamRef = useRef<MediaStream | null>(null);

    /** The video sender, made before the camera exists; the camera is put into it later. */
    const senderRef = useRef<RTCRtpSender | null>(null);
    /** The answer is written: the room is spent, and a retry may only ask for the camera again. */
    const answeredRef = useRef(false);
    /** The link to the computer is connected. */
    const linkUpRef = useRef(false);

    const fail = useCallback(
        (err: unknown) => {
            const name = (err as Error)?.name;
            console.error('[handoff/phone] failed:', err);
            setError(
                name === 'NotAllowedError'
                    ? t('phoneAllowCamera')
                    : name === 'NotFoundError'
                      ? t('phoneNoCamera')
                      : t('phoneCameraFailed'),
            );
            setPhase('failed');
        },
        [t],
    );

    const getCamera = useCallback(
        () =>
            navigator.mediaDevices.getUserMedia({
                // `ideal`, not `exact`: a tablet or a phone with an unusual
                // camera set should still work rather than throwing
                // OverconstrainedError and stranding the user here.
                video: {
                    facingMode: { ideal: facing },
                    width: { ideal: 1280 },
                    /**
                     * Shaped like the frame it will be shown in (350x400).
                     *
                     * ⚠️ This is what stops the desktop letterboxing or
                     * distorting the picture, and it has to be solved HERE. The
                     * frame keeps the video and the liveness oval in one box —
                     * the oval is drawn from the geometry the face-fit test uses
                     * — so the desktop cannot crop or scale one without breaking
                     * the other. Asking the phone for the right shape leaves it
                     * nothing to correct.
                     *
                     * Held portrait a phone delivers 9:16, far narrower than the
                     * frame, which is where the black bars came from.
                     *
                     * `ideal`: a camera that cannot produce this ratio still
                     * works, it just gives the nearest it has.
                     */
                    aspectRatio: { ideal: 350 / 400 },
                    frameRate: { ideal: 30, min: 15 },
                },
                audio: false,
            }),
        [facing],
    );

    /*
     * ── The camera's zoom, driven by the computer (2026-12-01) ───────────────
     * The computer decides the zoom — in toward the face while AWS asks for
     * "closer", back to where it started just before the capture — from AWS's
     * match bar, which only it can see. This phone owns the camera, so it reports
     * the zoom range and APPLIES the computer's targets (remoteZoom).
     *
     * It GLIDES to each target rather than jumping: every frame it moves part of
     * the way there (ZOOM_GLIDE_MS is the time constant), sending the camera a
     * new value whenever the glide crosses one of its steps — so the zoom in and
     * the return both read as one continuous camera move.
     */
    const zoomCapsRef = useRef<{ min: number; max: number; step: number; value: number } | null>(null);
    const zoomGliderRef = useRef<ZoomGlider | null>(null);

    /** Tell the computer what this camera can zoom, once both ends are ready. */
    const reportZoom = useCallback(() => {
        const caps = zoomCapsRef.current;
        const ch = channelRef.current;
        if (caps && ch?.readyState === 'open') {
            ch.send(JSON.stringify({ type: 'zoomCaps', ...caps } satisfies HandoffMessage));
        }
    }, []);

    const startZoom = useCallback(
        (track: MediaStreamTrack) => {
            const caps = zoomCaps(track);
            if (!caps) return;
            zoomCapsRef.current = caps;
            reportZoom();
            zoomGliderRef.current?.stop();
            // Glides to each target the computer sends (zoomGlide, shared with a
            // phone using its own camera directly).
            zoomGliderRef.current = glideZoom(track, caps, ZOOM_GLIDE_MS);
        },
        [reportZoom],
    );

    /** Put the camera into the link that is already answered. */
    const attachCamera = useCallback(async (camera: Promise<MediaStream>) => {
        const stream = await camera;
        streamRef.current = stream;
        if (videoRef.current) videoRef.current.srcObject = stream;
        const track = stream.getVideoTracks()[0];
        // A face check needs every frame the same size: under a weak link, drop
        // frames rather than resolution. The computer redraws at a constant size
        // anyway; this keeps that picture sharp.
        track.contentHint = 'detail';
        const sender = senderRef.current;
        if (sender) {
            // No renegotiation: the sender was in the answer from the start.
            await sender.replaceTrack(track);
            tuneSender(sender);
        }
        startZoom(track);
        setPhase(linkUpRef.current ? 'live' : 'waiting');
    }, [startZoom]);

    /*
     * The computer is answered FIRST, the camera put in after (2026-12-01).
     *
     * It was camera, then answer: the computer learnt the code had been scanned
     * only once the person had allowed the camera, so its "scanned" state began
     * late. Now the answer carries an empty video sender, goes as soon as this
     * page opens, and the camera is put into that sender when it is allowed —
     * `replaceTrack`, no second exchange. The computer waits for the first video
     * before it goes live (useCameraHandoff).
     *
     * The camera is still ASKED at once, alongside the signaling, so the
     * permission prompt is not held back by the network.
     */
    const connect = useCallback(async () => {
        setPhase('starting');
        setError(null);

        // A retry after a refused camera. The answer is write-once, so the link
        // already made is kept and only the camera is asked for again.
        if (answeredRef.current && pcRef.current) {
            try {
                await attachCamera(getCamera());
            } catch (err) {
                fail(err);
            }
            return;
        }

        const abort = new AbortController();
        const camera = getCamera();
        // Handled where it is awaited; this only keeps an early refusal from
        // being reported as unhandled while the signaling is still running.
        camera.catch(() => {});

        try {
            const pc = new RTCPeerConnection({ iceServers: await fetchIceServers() });
            pcRef.current = pc;

            // The computer creates the channel, so this side receives it.
            pc.addEventListener('datachannel', (e) => {
                if (e.channel.label !== 'hints') return;
                channelRef.current = e.channel;
                // The zoom range goes to the computer as soon as it can be sent.
                if (e.channel.readyState === 'open') reportZoom();
                else e.channel.addEventListener('open', reportZoom);
                // The computer is finished with this camera — an "end" message, or its
                // channel closing (2026-11-25): the camera stops NOW, not when the link
                // times out. After a pass the page finishes on "Done"; otherwise it
                // says the session ended.
                const endedByComputer = () => {
                    streamRef.current?.getTracks().forEach((t) => t.stop());
                    pcRef.current?.close();
                    if (doneRef.current) {
                        setFinished(true);
                        window.close();
                    } else {
                        setPhase(linkUpRef.current ? 'ended' : 'unreachable');
                    }
                };
                e.channel.onclose = endedByComputer;
                e.channel.onmessage = (m) => {
                    if (typeof m.data !== 'string') return;
                    let msg: HandoffMessage;
                    try {
                        msg = JSON.parse(m.data) as HandoffMessage;
                    } catch {
                        return;
                    }
                    if (msg.type === 'end') return endedByComputer();
                    if (msg.type === 'hint') setHint(msg.text);
                    if (msg.type === 'camera') setCameraLive(msg.live);
                    if (msg.type === 'stage') setStage(msg.stage);
                    if (msg.type === 'id') setIdState(msg.id);
                    if (msg.type === 'idPreview') setIdPreview(msg.src);
                    if (msg.type === 'zoom') zoomGliderRef.current?.setTarget(msg.value);
                    if (msg.type === 'progress') {
                        setProgress(msg.value);
                        matchRef.current = msg.value ?? 0;
                    }
                };
            });

            setPhase('waiting');
            const offer = await waitForSdp(room, 'offer', abort.signal);

            await pc.setRemoteDescription({ type: 'offer', sdp: offer });
            // The offer's video slot made a transceiver here; it SENDS, with no
            // camera yet. (One from `addTransceiver` beforehand would not be matched
            // to that slot — only `addTrack` senders are reused, and there is no
            // track to add yet.)
            const transceiver = pc.getTransceivers().find((tr) => tr.receiver.track.kind === 'video');
            if (!transceiver) throw new Error('The offer carries no video.');
            transceiver.direction = 'sendonly';
            // A stream id for the computer's `ontrack` (it also copes without one).
            transceiver.sender.setStreams?.(new MediaStream());
            senderRef.current = transceiver.sender;
            const videoSender = transceiver.sender;
            /*
             * The answer waits for the camera to be allowed (or refused) — 2026-12-02.
             * Until a page has camera access, the browser hides this phone's address
             * behind a private ".local" name, and the computer (no camera) does the
             * same; on Wi-Fi that does not pass those names between devices neither
             * could find the other, and the link failed on the same network. Allowed,
             * the real address goes in the answer. Whether it worked depended on how
             * fast the prompt was answered — so it failed one day and not the next.
             *
             * The computer still shows "scanned" at once: the relay tells it this page
             * has fetched the code (202 on its answer poll).
             */
            await camera.catch(() => null);
            await pc.setLocalDescription(await pc.createAnswer());
            await iceGatheringComplete(pc);
            await putSdp(room, 'answer', pc.localDescription?.sdp ?? '');
            answeredRef.current = true;

            let dropTimer: ReturnType<typeof setTimeout> | null = null;
            pc.addEventListener('connectionstatechange', () => {
                if (dropTimer) {
                    clearTimeout(dropTimer);
                    dropTimer = null;
                }
                if (pc.connectionState === 'connected') {
                    linkUpRef.current = true;
                    // Live once there is a camera too; until then the camera step
                    // (prompt, or its error) keeps the screen.
                    if (streamRef.current) setPhase('live');
                    // Encodings exist for certain only once negotiated (Safari): set again.
                    tuneSender(videoSender);
                }

                // ⚠️ `closed` and `disconnected` matter as much as `failed`.
                //
                // The computer closes this peer connection whenever it gives up
                // on the check or starts a fresh hand-off — and a spent room
                // cannot be rescanned, so a NEW code is already on its screen.
                // Watching only `failed` left this phone saying "Connected"
                // beside a dead connection, which is the one thing it must
                // never do: the user stands there following instructions that
                // stopped arriving.
                // A passing `disconnected` gets DROP_GRACE_MS to recover (see useCameraHandoff).
                // Never connected at all: the two could not reach each other — say
                // so, not "ended" (2026-12-02).
                const end = () => {
                    if (!doneRef.current) setPhase(linkUpRef.current ? 'ended' : 'unreachable');
                };
                if (pc.connectionState === 'failed' || pc.connectionState === 'closed') end();
                else if (pc.connectionState === 'disconnected') dropTimer = setTimeout(end, 8000);
            });

            await attachCamera(camera);
        } catch (err) {
            // The link never got made: a camera that opens anyway must not stay on.
            if (!answeredRef.current) void camera.then((s) => s.getTracks().forEach((tr) => tr.stop()), () => {});
            fail(err);
        }
    }, [room, getCamera, attachCamera, fail, reportZoom]);

    /**
     * Freeze on the last frame, or go live again.
     *
     * `enabled = false`, NOT `stop()`. Stopping a track is irreversible and
     * removing it from the sender would need a renegotiation — and the whole
     * signaling design here is a single exchange with no channel to renegotiate
     * over. A retry would then find a dead stream and no way to revive it.
     * Disabling transmits black and can be undone the instant the check re-arms.
     *
     * ⚠️ The hardware indicator light stays ON while disabled, because the
     * device is still open. That is worth knowing rather than claiming
     * otherwise: nothing is being sent, but the camera has not been released.
     */
    /*
     * The latest live frame, kept twice a second while filming (2026-11-24).
     *
     * The freeze below used to draw the frame at the moment the computer said
     * "stop filming" — but by then this render had already hidden the video, and
     * iOS Safari hands back BLACK for a hidden video: the checking state and the
     * verdict showed a black frame, and the verdict mesh found no face in it.
     * A copy taken while the picture is still on screen is always a real face.
     */
    const lastFrameRef = useRef<HTMLCanvasElement | null>(null);
    useEffect(() => {
        if (!cameraLive || phase !== 'live') return;
        const keep = () => {
            const video = videoRef.current;
            if (!video?.videoWidth || video.readyState < 2) return;
            const c = lastFrameRef.current ?? document.createElement('canvas');
            lastFrameRef.current = c;
            if (c.width !== video.videoWidth) c.width = video.videoWidth;
            if (c.height !== video.videoHeight) c.height = video.videoHeight;
            c.getContext('2d')?.drawImage(video, 0, 0);
        };
        keep();
        const id = window.setInterval(keep, 500);
        return () => window.clearInterval(id);
    }, [cameraLive, phase]);

    useEffect(() => {
        const stream = streamRef.current;
        const canvas = canvasRef.current;
        const last = lastFrameRef.current;
        if (!stream) return;

        if (!cameraLive) {
            // The last frame kept while the picture was still showing (see above).
            if (canvas && last?.width) {
                canvas.width = last.width;
                canvas.height = last.height;
                canvas.getContext('2d')?.drawImage(last, 0, 0);
                // The same frame is the face the checking state and the verdict show.
                try {
                    setSnapshot(last.toDataURL('image/jpeg', 0.85));
                } catch {
                    /* the verdict shows its dark frame */
                }
            }
            stream.getVideoTracks().forEach((t) => (t.enabled = false));
        } else {
            stream.getVideoTracks().forEach((t) => (t.enabled = true));
        }
    }, [cameraLive]);

    // Leaving this page says so: the connection closes (and with it the channel the
    // computer watches) instead of the computer waiting out a silent link.
    useEffect(() => {
        const leave = () => {
            pcRef.current?.close();
            streamRef.current?.getTracks().forEach((t) => t.stop());
        };
        window.addEventListener('pagehide', leave);
        return () => window.removeEventListener('pagehide', leave);
    }, []);

    // The face the check judged, for the checking and verdict states.
    useEffect(() => {
        // Usually already taken when the camera froze (above); only if not.
        if (stage !== 'checking' || snapshotRef.current) return;
        const c = lastFrameRef.current;
        if (!c?.width) return;
        try {
            setSnapshot(c.toDataURL('image/jpeg', 0.85));
        } catch {
            /* no still: the verdict shows its dark frame */
        }
    }, [stage]);

    // Passed: the camera closes and the verdict stays — no frozen photo, no
    // "session ended" (the computer moves on and closes the link next).
    const [finished, setFinished] = useState(false);
    useEffect(() => {
        if (stage !== 'passed') return;
        doneRef.current = true;
        setDone(true);
        streamRef.current?.getTracks().forEach((t) => t.stop());
        // The green verdict plays out, then this page is finished (2026-11-24): it
        // tries to close itself, and where the browser refuses (a tab opened from a
        // QR usually cannot be closed by its page) it leaves nothing but "Done" —
        // never the verdict's last frame standing on screen.
        const id = window.setTimeout(() => {
            setFinished(true);
            pcRef.current?.close();
            window.close();
        }, 2500);
        return () => window.clearTimeout(id);
    }, [stage]);
    // A new attempt: back to live.
    useEffect(() => {
        if (stage === 'live') setSnapshot(null);
    }, [stage]);

    // The mesh waited for its model, which only started loading once the picture
    // showed. Started at once on a face hand-off: it loads while this connects.
    useEffect(() => {
        if (mirror) void warmUpLandmarker();
    }, [mirror]);

    useEffect(() => {
        if (idState?.finished) setStage('passed');
    }, [idState?.finished]);

    const retryOnComputer = () => {
        const ch = channelRef.current;
        if (ch?.readyState === 'open') ch.send(JSON.stringify({ type: 'retry' } satisfies HandoffMessage));
    };

    useEffect(() => {
        void connect();
        return () => {
            zoomGliderRef.current?.stop();
            pcRef.current?.close();
            streamRef.current?.getTracks().forEach((t) => t.stop());
        };
    }, [connect]);

    // Once live, the CHECK'S OWN guidance is the message — "move closer",
    // "hold still" — relayed from the computer over the data channel.
    //
    // It used to say "follow your computer", which was advice the user cannot
    // take: they are holding the phone up at their face, and the computer is
    // behind them. The instructions have to be here, because this is the screen
    // they are looking at. The fallback only shows in the gap before the first
    // hint arrives.
    const message =
        phase === 'starting'
            ? t('phoneStarting')
            : phase === 'waiting'
              ? t('phoneConnecting')
              : phase === 'live'
                ? (hint ?? t('phoneConnected'))
                : phase === 'ended'
                  ? t('phoneEnded')
                  : phase === 'unreachable'
                    ? t('phoneUnreachable')
                  : (error ?? t('phoneError'));

    if (finished) {
        return (
            <main className="flex h-full flex-col items-center justify-center gap-12 bg-white px-20 text-center">
                <p className="fz-16 font-medium text-[#1D1D1D]">{t('phoneDone')}</p>
                <p className="fz-12 text-[#707070]">{mirror ? t('phoneFaceDone') : t('phoneIdDone')}</p>
            </main>
        );
    }

    return (
        // `pb-90` lifts the whole column above the middle of the screen: the
        // frame sits a little high rather than dead centre (2026-12-01).
        <main className="flex h-full flex-col items-center justify-center bg-white px-20 pb-90">
            {/*
              The same header the computer shows above its frame (FaceLivenessScreen /
              IDCaptureScreen), so the phone reads as the same step and not a bare
              camera: the title, then the step's icon and name.
            */}
            <h1 className="h-38 fz-24 leading-none font-bold text-[#1D1D1D]">{t('identityTitle')}</h1>
            <div className="flex items-center gap-6" style={{ marginTop: '0.75rem', marginBottom: '0.75rem' }}>
                <Icon name={mirror ? 'kyc/face_detect' : 'kyc/id_detect'} width={20} height={20} alt="" />
                <span className="fz-14 leading-none font-medium text-[#1D1D1D]">
                    {mirror ? t('liveFaceDetection') : t('liveIdDetection')}
                </span>
            </div>
            {/*
              The phone is a viewfinder, not a control surface. There is no
              capture button: the desktop decides when a frame is taken, because
              the desktop is what runs the check. A shutter here would imply the
              phone was deciding, and invite tapping it at the wrong moment.

              Never mirrored, for either camera. The front view used to flip to
              match every other selfie preview in this app; none of them flip any
              more, so this follows. A back camera never could — text on a
              document would read backwards.
            */}
            {/*
              The same frame as the computer's (FaceLivenessScreen / IDCaptureScreen):
              350 × 400, radius 30, black behind the picture, and clipping what is
              inside it — so the blur below stays within the frame's edges.
            */}
            <div className="relative isolate h-400 w-350 shrink-0 overflow-hidden rad-30 bg-black">
                {/*
                  Blurred until the computer is connected (2026-12-01): the camera
                  is already open, but nothing is being checked yet, so the picture
                  shows as a soft preview that comes into focus the moment the link
                  is up. It replaced the "Connecting to your computer…" line.
                */}
                <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    onLoadedMetadata={(e) => setVideoSize({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight })}
                    onResize={(e) => setVideoSize({ w: e.currentTarget.videoWidth, h: e.currentTarget.videoHeight })}
                    className={`h-full w-full object-cover ${facing === 'user' ? MIRROR_CLASS : ''} ${cameraLive ? '' : 'invisible'}`}
                    style={{ filter: `blur(${phase === 'live' ? 0 : CONNECT_BLUR}px)`, transition: 'filter 0.6s ease-out' }}
                />

                {/*
                  The frozen frame, drawn the instant the computer said it had
                  what it needed. Mirrored exactly as the live view is, so the
                  picture does not flip at the moment it stops moving.
                */}
                <canvas
                    ref={canvasRef}
                    className={`absolute inset-0 h-400 w-350 rad-30 object-cover ${facing === 'user' ? MIRROR_CLASS : ''} ${cameraLive ? 'hidden' : ''}`}
                />

                {/* The ID scanner as the computer draws it (2026-11-24): the mask around the
                    card, the corners on it, the status, the hold bar, the laser while it is read. */}
                {!mirror && phase === 'live' && idState && <IdOverlay id={idState} video={videoSize} preview={idPreview} source={() => videoRef.current} />}
                {!mirror && phase === 'live' && idState?.canRetry && (
                    <div className="absolute inset-0 z-20 flex items-center justify-center">
                        <button
                            type="button"
                            onClick={retryOnComputer}
                            title="Try again"
                            aria-label={t('phoneTryAgain')}
                            className="flex h-56 w-56 items-center justify-center rad-16 border border-white/50 bg-black/40 text-white"
                        >
                            <Icon name="kyc/retry" size={26} mask />
                        </button>
                    </div>
                )}

                {/* The face check as the computer draws it — only for a face, and only once connected. */}
                {mirror && phase === 'live' && stage === 'live' && CAPTURE_LIVE_GLASS.enabled && (
                    // The glass, as on the computer (its "copy" pane): liveness.css shows
                    // it under `.rz-liveness[data-glass='copy']`.
                    <div
                        className="rz-liveness pointer-events-none absolute inset-0 overflow-hidden rad-30"
                        data-glass="copy"
                        data-face={faceOn ? 'on' : undefined}
                    >
                        <video
                            ref={(el) => {
                                glassRef.current = el;
                                if (el && streamRef.current && el.srcObject !== streamRef.current) {
                                    el.srcObject = streamRef.current;
                                    void el.play().catch(() => {});
                                }
                            }}
                            aria-hidden
                            playsInline
                            muted
                            className={`rz-live-glass rz-live-glass--copy ${MIRROR_CLASS}`}
                            style={GLASS_VARS}
                        />
                    </div>
                )}
                {mirror && phase === 'live' && stage === 'live' && (
                    // NOT mirrored here: the mesh canvas flips itself to match the picture
                    // (FaceMesh, CAPTURE_MIRROR). A second flip made it move against the face.
                    <div className="pointer-events-none absolute inset-0 overflow-hidden rad-30">
                        <FaceMesh
                            videoRef={videoRef}
                            canvasRef={meshCanvasRef}
                            matchRef={matchRef}
                            onBounds={placeGlass}
                            onFace={setFaceOn}
                        />
                    </div>
                )}
                {mirror && phase === 'live' && stage === 'live' && (
                    <CornerBrackets color="#FFEB00" inset={22} className="z-2" />
                )}
                {mirror && phase === 'live' && stage === 'live' && (
                    // The match, as the same AI meter the computer shows.
                    // Only while a face is in the frame (`faceOn`, from the mesh).
                    <AiMatchMeter read={() => (faceOn ? progress : null)} />
                )}
                {mirror && (stage === 'checking' || stage === 'passed' || stage === 'failed') && (
                    <div className="absolute inset-0 z-10 overflow-hidden rad-30">
                        <LivenessVerdict phase={stage} snapshot={snapshot} onRetry={retryOnComputer} />
                    </div>
                )}
                {mirror && stage === 'unavailable' && (
                    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-16 rad-30 bg-black/85 px-24">
                        <button
                            type="button"
                            onClick={retryOnComputer}
                            title="Try again"
                            aria-label={t('phoneTryAgain')}
                            className="flex h-40 w-40 items-center justify-center rad-12 border border-white/40 text-white"
                        >
                            <Icon name="kyc/retry" size={20} mask />
                        </button>
                    </div>
                )}

                {/*
                  ONE line of guidance, over the picture.

                  There were two — this and a paragraph under the frame — both
                  showing the same relayed hint, which read as the screen saying
                  everything twice. The overlay is the one that stays: it sits
                  where the user is already looking.

                  Statuses that are NOT guidance (connecting, ended, failed)
                  still print here, because there is nothing else on this screen
                  to carry them.
                */}
                {/* Not while the camera starts or the computer connects: the blurred
                    picture says that on its own (2026-12-01). */}
                {!done &&
                    phase !== 'starting' &&
                    phase !== 'waiting' &&
                    (!mirror || stage === 'live') &&
                    (hint || phase !== 'live') &&
                    !(!mirror && idState) &&
                    (mirror && phase === 'live' ? (
                        // The computer's hint, exactly: a dark pill on ONE line, centred across
                        // the whole frame at its foot (it was positioned from the middle, so it
                        // had half the width and wrapped).
                        <div role="status" className="absolute inset-x-0 z-3 flex justify-center px-12" style={{ bottom: '0.5rem' }}>
                            <span
                                className="rz-frost rz-pill rad-12 text-center fz-12 leading-snug font-medium text-white"
                                style={{ padding: '0.3125rem 0.625rem' }}
                            >
                                {message}
                            </span>
                        </div>
                    ) : (
                        <p
                            role="status"
                            className="rz-frost fz-16 absolute inset-x-16 bottom-20 rad-12 px-16 py-12 text-center leading-normal font-semibold text-white"
                        >
                            {message}
                        </p>
                    ))}
            </div>

            {/*
              Only for a failure BEFORE the connection existed — a blocked
              camera, a room that never answered. Once a session has ended the
              room is spent and retrying it can only fail; the way forward is
              the new code the computer is already showing.
            */}
            {phase === 'failed' && (
                <button
                    type="button"
                    onClick={() => void connect()}
                    title="Try again"
                    aria-label={t('phoneTryAgain')}
                    className="mt-16 flex h-44 w-44 items-center justify-center rad-12 border border-[#5D5C5D]/40 text-[#1D1D1D] transition-colors hover:border-[#1D1D1D]"
                >
                    <Icon name="kyc/retry" size={20} mask />
                </button>
            )}
        </main>
    );
}

/*
 * The ID scanner's screen on the phone — the same pieces the computer draws
 * (IDCaptureScreen): the dark mask with the card cut out, the four corners that
 * move onto the card, their colour, the status line, the hold-steady bar, and the
 * captured card with the blue laser while it is read.
 */
const FRAME_W = 350;
const FRAME_H = 400;

function IdOverlay({
    id,
    video,
    preview,
    source,
}: {
    id: IdMirror;
    video: { w: number; h: number } | null;
    preview: string | null;
    /** This phone's own picture, copied blurred round the card (DocFocus). */
    source: () => HTMLVideoElement | null;
}) {
    // The card's corners on THIS frame: the picture fills it like object-cover.
    const pts =
        id.corners && video?.w
            ? (() => {
                  const scale = Math.max(FRAME_W / video.w, FRAME_H / video.h);
                  const ox = (FRAME_W - video.w * scale) / 2;
                  const oy = (FRAME_H - video.h * scale) / 2;
                  const m = id.corners.map(([x, y]) => ({ x: x * video.w * scale + ox, y: y * video.h * scale + oy }));
                  // By position round the card, so each bracket points inward (byQuadrant).
                  const q = byQuadrant({ topLeft: m[0], topRight: m[1], bottomRight: m[2], bottomLeft: m[3] });
                  return [q.topLeft, q.topRight, q.bottomRight, q.bottomLeft].map((p) => [p.x, p.y] as const);
              })()
            : null;
    const pct = (v: number, of: number) => `${((v / of) * 100).toFixed(2)}%`;
    /*
     * The brackets, exactly as IDCaptureScreen places them: 18 × 18, 3 px, radius 10.
     * Not locked: 20 in from each edge of the frame. Locked: each one's outer corner
     * ON the card's corner (top-left at it; top-right ending at it; and so on).
     */
    const inset = 20;
    const size = 18;
    // Held steady, and framed symmetrically on its upright outline — as on the
    // computer (IDCaptureScreen, useSteadyQuad, 2026-12-02): no shaking, even gaps.
    const quadNow = pts
        ? {
              topLeft: { x: pts[0][0], y: pts[0][1] },
              topRight: { x: pts[1][0], y: pts[1][1] },
              bottomRight: { x: pts[2][0], y: pts[2][1] },
              bottomLeft: { x: pts[3][0], y: pts[3][1] },
          }
        : null;
    const steady = useSteadyQuad(quadNow, Math.min(FRAME_W, FRAME_H) * 0.025);
    const at = (i: number): [number, number] => {
        const q = id.locked ? steady : null;
        if (!q) {
            return [
                [inset, inset],
                [FRAME_W - inset - size, inset],
                [FRAME_W - inset - size, FRAME_H - inset - size],
                [inset, FRAME_H - inset - size],
            ][i] as [number, number];
        }
        // Just OUTSIDE the card's outline, the same gap on every side, so the arms
        // frame the ID rather than cover it — as on the computer (cornerGap).
        const gap = 8;
        const l = Math.min(q.topLeft.x, q.bottomLeft.x);
        const r = Math.max(q.topRight.x, q.bottomRight.x);
        const t = Math.min(q.topLeft.y, q.topRight.y);
        const b = Math.max(q.bottomLeft.y, q.bottomRight.y);
        const x = i === 1 || i === 2 ? r + gap - size : l - gap;
        const y = i >= 2 ? b + gap - size : t - gap;
        return [Math.min(FRAME_W - size, Math.max(0, x)), Math.min(FRAME_H - size, Math.max(0, y))];
    };
    const corner = (i: number) => {
        const [x, y] = at(i);
        return (
            <div
                key={i}
                className="absolute h-18 w-18"
                style={{
                    left: pct(x, FRAME_W),
                    top: pct(y, FRAME_H),
                    borderColor: id.color,
                    borderStyle: 'solid',
                    borderWidth: 0,
                    ...(i === 0 ? { borderTopWidth: 3, borderLeftWidth: 3, borderTopLeftRadius: 10 } : {}),
                    ...(i === 1 ? { borderTopWidth: 3, borderRightWidth: 3, borderTopRightRadius: 10 } : {}),
                    ...(i === 2 ? { borderBottomWidth: 3, borderRightWidth: 3, borderBottomRightRadius: 10 } : {}),
                    ...(i === 3 ? { borderBottomWidth: 3, borderLeftWidth: 3, borderBottomLeftRadius: 10 } : {}),
                    // The computer's timing and curve (IDCaptureScreen BRACKET_TRANSITION), with the soft focus.
                    transition: 'top 1s cubic-bezier(0.22, 1, 0.36, 1), left 1s cubic-bezier(0.22, 1, 0.36, 1), border-color 0.6s ease',
                }}
            />
        );
    };
    return (
        <div className="pointer-events-none absolute inset-0 z-5 overflow-hidden rad-30" dir="ltr">
            {/* Soft focus round the card, only once the computer is sure it is the
                document (`locked`) — as on the computer (DocFocus, 2026-12-01). */}
            <DocFocus
                corners={steady}
                width={FRAME_W}
                height={FRAME_H}
                mirror={false}
                on={!!pts && id.locked}
                source={source}
            />
            <div className="absolute inset-0">
                {[0, 1, 2, 3].map(corner)}
            </div>
            {id.hold !== null && (
                <div className="absolute inset-x-0 bottom-0 h-0.75 overflow-hidden bg-black/20">
                    <div
                        className="h-full transition-all duration-150"
                        style={{ width: `${Math.round(id.hold * 100)}%`, backgroundColor: id.holdReady ? '#22C55E' : '#F59E0B' }}
                    />
                </div>
            )}
            {(id.state === 'processing' || preview) && preview && (
                // The live camera behind, softly blurred — as on the computer (2026-12-01).
                <div
                    className="absolute inset-0 z-10 flex items-center justify-center overflow-hidden"
                    style={{ backdropFilter: 'blur(14px) saturate(1.15)', WebkitBackdropFilter: 'blur(14px) saturate(1.15)' }}
                >
                    <div className="relative w-11/12 overflow-hidden rounded-xl">
                        {/* eslint-disable-next-line @next/next/no-img-element -- a data URL from the computer */}
                        <img src={preview} alt="" className="h-auto w-full object-contain" />
                        {/* The new scan over the card, as on the computer (ScanOverlay). */}
                        <ScanOverlay image={preview} thin />
                    </div>
                </div>
            )}
            {id.state !== 'idle' && id.state !== 'done' && id.status && (
                <div className="absolute inset-x-0 bottom-8 z-20 flex justify-center px-12 text-center">
                    {/* The same small frosted badge as the face check (2026-12-01). */}
                    <p
                        className="rz-frost rz-pill rad-12 text-center fz-12 leading-snug font-medium text-white"
                        style={{ padding: '0.3125rem 0.625rem' }}
                    >
                        {id.status}
                    </p>
                </div>
            )}
        </div>
    );
}
