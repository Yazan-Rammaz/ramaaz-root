'use client';

import {
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
    type CSSProperties,
    type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@/components/ui/Icon';
import { HandoffQr } from './HandoffQr';
import { useTranslations } from 'next-intl';
import { FormError } from '@/components/ui/FormError';
import {
    LINK_FAILED,
    type IdMirror,
    type PhoneStage,
    useCameraHandoff,
    type HandoffFacing,
    type HandoffPhase,
} from './useCameraHandoff';
import { detectCameraTrouble, isHandheldDevice, requirePhoneCamera, type CameraTrouble } from './cameraShim';

// XD px -> scaling rem.
const rem = (px: number) => `${px * 0.0625}rem`;

/** A device does not stop being a phone, so there is nothing to subscribe to. */
const NEVER_CHANGES = () => () => {};

/** How often the ID scanner's screen reaches the phone: ~15 times a second. */
const ID_SEND_MS = 66;

/**
 * "Checking…Checking…" → "Checking…".
 *
 * A guard, not the fix — the selector above is. Amplify renders its hints twice
 * for assistive tech, and reading the wrong node concatenates both copies; if
 * their markup shifts again this keeps the phone readable rather than silently
 * echoing.
 *
 * Only collapses an EXACT doubling, so a hint that genuinely repeats a word
 * survives untouched.
 */
function collapseRepeat(text: string): string {
    const t = text.replace(/\s+/g, ' ').trim();
    const half = Math.floor(t.length / 2);
    if (half < 2) return t;
    const a = t.slice(0, half).trim();
    const b = t.slice(half).trim();
    return a && a === b ? a : t;
}

/**
 * The desktop's offer of a phone camera, and the only new thing on screen.
 *
 * ── Additive by design ──────────────────────────────────────────────────────
 * Mount this next to a capture step and nothing else changes. It does not wrap,
 * replace or configure the capture screens — when the phone connects it
 * installs the `getUserMedia` shim and those screens pick up the stream on
 * their own, still believing they opened a local camera.
 *
 * ── Offered early, not after a fight ────────────────────────────────────────
 * `detectCameraTrouble()` runs on mount rather than after N failed attempts.
 * The commonest reason to need this is a DENIED permission, and a denial is
 * remembered per origin: the browser will not prompt again, so retrying is
 * something the user can do forever without it ever working. Waiting for
 * repeated failures would just be watching somebody fail.
 */
export function CameraHandoffPanel({
    facing,
    onLive,
    onPhaseChange,
    frameRef,
    style,
    cameraLive = true,
    armed = true,
    stage,
    onPhoneRetry,
    idMirror,
    idPreview,
}: {
    /**
     * The hand-off's own phase, reported upward.
     *
     * The frame behind this panel draws its standby mark, and that mark must
     * not sit on top of a QR code somebody is trying to point a camera at. The
     * caller cannot know when that is without being told.
     */
    onPhaseChange?: (phase: HandoffPhase) => void;
    /** 'user' for the face step, 'environment' for a document. */
    facing: HandoffFacing;
    /**
     * Fired once, when the phone's video starts flowing.
     *
     * ⚠️ Load-bearing. Installing the shim does NOT redirect a camera that has
     * already been opened — or already failed to open, which is the whole
     * reason somebody is here. The capture screen has to ASK for a camera again
     * to receive the phone's, so the host re-arms itself here: a new AWS
     * liveness attempt, or another `startCamera()`. Without it the QR connects,
     * the panel goes green, and the frame stays exactly as dead as it was.
     */
    onLive?: () => void;
    /**
     * Whether the host still wants live video.
     *
     * Goes false the moment the check stops filming — it has what it will
     * judge. The phone is told, so it freezes on the captured frame and stops
     * transmitting instead of showing a live picture of somebody waiting for a
     * verdict. Back to true if the check re-arms for another attempt.
     *
     * Defaults to true so a host that does not care never freezes the phone.
     */
    cameraLive?: boolean;
    /**
     * Whether the computer may open the QR yet. A screen with its own start
     * button (the ID step's "Start Live Detection Your ID") passes false until
     * it is pressed, so the QR appears only then. Defaults to true: the face
     * step has no start button and opens it on arrival.
     */
    armed?: boolean;
    /** Where the check is, drawn on the phone (face step only). */
    stage?: PhoneStage;
    /** The person pressed retry on the phone. */
    onPhoneRetry?: () => void;
    /** The ID scanner's screen, drawn on the phone (ID step only). */
    idMirror?: IdMirror;
    /** The captured card while it is checked (data URL). */
    idPreview?: string | null;
    /**
     * The camera frame this hand-off belongs to.
     *
     * ⚠️ This component mounts OUTSIDE that frame and portals its overlay back
     * in, which looks roundabout until you try the obvious thing.
     *
     * The frame is `overflow-hidden` (it has a 30px radius to clip the video
     * to). Mount the whole panel inside it and the trigger link — which belongs
     * BELOW the frame, not over the picture — is positioned outside the frame's
     * box and clipped away. It rendered, it just could not be seen, which is
     * exactly the "Camera blocked — use your phone doesn't appear" report.
     *
     * So: the text sits in normal flow under the frame where nothing clips it,
     * and the QR overlay is portalled into the frame where it needs to cover
     * the camera. One component, one piece of state, two places on screen.
     */
    frameRef: RefObject<HTMLElement | null>;
    /**
     * Optional override for the control's position.
     *
     * It pins itself to the top-end corner of the nearest positioned ancestor,
     * which in the sign-in flow is the auth shell — so the default is the
     * corner of the PAGE, opposite the brand mark. A host with a different
     * frame of reference can move it; most should not need to.
     */
    style?: CSSProperties;
}) {
    const t = useTranslations('auth');
    const { phase, url, error, start, stop, sendHint, sendCameraLive, sendStage, sendProgress, sendId, sendIdPreview } =
        useCameraHandoff({ onPhoneRetry });

    /**
     * The frame element, resolved AFTER mount.
     *
     * A portal needs a real DOM node, and `frameRef.current` is null on the
     * first render — so reading it during render would decide "no frame" once
     * and never revisit it, which is exactly what `react-hooks/refs` is warning
     * about. Copying it into state on mount gives the re-render that makes the
     * portal appear.
     */
    const [frameEl, setFrameEl] = useState<HTMLElement | null>(null);
    // Re-read after EVERY render, not once: the face screen replaces its frame
    // element (after the splash), and a frame resolved only on mount kept the
    // detached one — the QR was portalled into a node nobody could see, and
    // the laptop showed a black frame with nothing to scan.
    // A layout effect, so the overlay is in the frame before the first paint.
    useLayoutEffect(() => {
        if (frameRef.current !== frameEl) setFrameEl(frameRef.current);
    });
    const [trouble, setTrouble] = useState<CameraTrouble | null>(null);
    /**
     * Whether this is a phone or tablet, and so should not be offered a
     * hand-off at all.
     *
     * `useSyncExternalStore` rather than state-in-an-effect: the value reads
     * `navigator`, which does not exist on the server, and this is the API
     * built for exactly that — a client-only value read without a hydration
     * mismatch and without writing state on mount.
     *
     * The server snapshot is `true` (assume handheld, render nothing), so the
     * offer APPEARS on desktop a moment after hydration rather than flashing on
     * every phone and vanishing. Late is better than wrong.
     *
     * Never subscribes: a device does not stop being a phone.
     */
    const handheld = useSyncExternalStore(NEVER_CHANGES, isHandheldDevice, () => true);

    useEffect(() => {
        void detectCameraTrouble().then(setTrouble);
    }, []);

    /*
      On a computer the phone IS the camera (decided 2026-11-22): the laptop's
      camera is never opened, and the QR is offered at once instead of after a
      failure. A layout effect, and the device read directly rather than through
      `handheld` (whose first client render still carries the server's "true"):
      it must be in place before any capture screen's own effect asks for a
      camera in the same commit. On a phone this does nothing.
    */
    useLayoutEffect(() => {
        if (isHandheldDevice()) return;
        requirePhoneCamera(true);
        return () => requirePhoneCamera(false);
    }, []);
    // Whenever the hand-off is idle on a computer — on arrival, and again when
    // the phone drops (its teardown lands back here) — a fresh QR opens. A
    // start that fails stays on 'failed', with its own button, so this cannot
    // loop.
    useEffect(() => {
        if (handheld || !armed || phase !== 'idle') return;
        void start(facing);
    }, [handheld, armed, phase, start, facing]);

    /**
     * Mirror the check's guidance to the phone while the hand-off is live.
     *
     * ⚠️ Without this the hand-off is close to unusable for the face step. AWS
     * renders "move closer", "hold still", "centre your face" on the COMPUTER —
     * and during the check the user is looking at their phone, because that is
     * where the camera is. They get corrected by a screen behind them.
     *
     * ⚠️ It watches the FRAME, not the hint node, and that is the fix rather
     * than a detail. Looking the hint up once — `querySelector` then bail if
     * null — could never work here: going live REMOUNTS the AWS widget (that is
     * what `onLive` is for), so at the instant this effect runs the hint node
     * does not exist yet. It bailed every time and no hint was ever sent.
     *
     * The frame outlives the widget inside it, so observing that catches the
     * node appearing and every later change to it.
     *
     * Amplify exposes no hook for the current hint, so this reads the DOM —
     * making it the most brittle thing in the hand-off. It fails SILENTLY: no
     * node, no hints, and the video still works.
     */
    /*
     * The last match value sent to the phone. Cleared whenever the check restarts,
     * so a FULL meter from the last attempt cannot carry into the next one before
     * AWS's bar is back.
     */
    const progressRef = useRef<number | null | undefined>(undefined);
    useEffect(() => {
        if (stage === 'live') progressRef.current = undefined;
    }, [stage]);

    useEffect(() => {
        if (phase !== 'live' || !frameEl) return;

        let last = '';
        const push = () => {
            // `__text` is the TEXT; `.amplify-liveness-hint` is the container
            // around it. Reading the container concatenated the visible label
            // with the aria-live copy beside it, so every hint arrived on the
            // phone doubled — "Checking…Checking…". Fall back to the container
            // only if Amplify ever drops the inner class.
            const node =
                frameEl.querySelector('.amplify-liveness-hint__text') ??
                frameEl.querySelector('.amplify-liveness-hint');

            const text = collapseRepeat((node?.textContent ?? '').trim());
            if (text && text !== last) {
                last = text;
                sendHint(text);
            }
            // AWS's oval-match bar, so the phone fills the same one.
            const bar = frameEl.querySelector('.amplify-liveness-match-indicator__bar');
            const now = bar ? Number(bar.getAttribute('aria-valuenow')) : NaN;
            // The bar disappears the moment AWS locks the match, possibly short of
            // 100: once it has been showing, its going means MATCHED, so the phone's
            // meter fills all the way rather than fading out part-filled.
            const value = Number.isFinite(now)
                ? Math.min(1, Math.max(0, now / 100))
                : !bar && typeof progressRef.current === 'number' && progressRef.current > 0
                  ? 1
                  : null;
            if (value !== progressRef.current) {
                progressRef.current = value;
                sendProgress(value);
            }
        };

        push();
        const observer = new MutationObserver(push);
        observer.observe(frameEl, {
            childList: true,
            subtree: true,
            characterData: true,
        });
        return () => observer.disconnect();
    }, [phase, sendHint, sendProgress, frameEl]);

    // Pass the host's camera state along whenever it changes — and once when
    // the connection opens, so a phone that joins mid-check is not left filming.
    useEffect(() => {
        if (phase !== 'live') return;
        sendCameraLive(cameraLive);
    }, [phase, cameraLive, sendCameraLive]);

    // The ID scanner's screen, at most ten times a second and only when it changed.
    const idJson = idMirror ? JSON.stringify(idMirror) : null;
    /*
     * At most every ID_SEND_MS, and NEVER held back by further changes. It was a
     * debounce: the corners change on every frame, so each change restarted the
     * wait and the phone heard nothing until the card stopped moving — the computer
     * had captured before the phone showed it (2026-11-24). Now the latest state
     * goes out on a steady beat.
     */
    const lastIdRef = useRef<string | null>(null);
    const latestIdRef = useRef<string | null>(null);
    const idSentAtRef = useRef(0);
    const idTimerRef = useRef<number | null>(null);
    useEffect(() => {
        latestIdRef.current = idJson;
        if (phase !== 'live' || !idJson || idJson === lastIdRef.current) return;
        const flush = () => {
            idTimerRef.current = null;
            const json = latestIdRef.current;
            if (!json || json === lastIdRef.current) return;
            idSentAtRef.current = performance.now();
            const msg = JSON.parse(json) as IdMirror;
            // Corners arrive in the video's pixels: as fractions of it, the phone can
            // place them on its own frame (the same stream, a different screen).
            const v = frameEl?.querySelector('video');
            msg.corners = msg.corners && v?.videoWidth ? msg.corners.map(([x, y]) => [x / v.videoWidth, y / v.videoHeight]) : null;
            // Not sent (the channel backed up)? Tried again on the next beat.
            if (sendId(msg)) lastIdRef.current = json;
            else idTimerRef.current = window.setTimeout(flush, ID_SEND_MS);
        };
        const wait = ID_SEND_MS - (performance.now() - idSentAtRef.current);
        if (wait <= 0) flush();
        else if (idTimerRef.current === null) idTimerRef.current = window.setTimeout(flush, wait);
    }, [phase, idJson, sendId, frameEl]);
    useEffect(
        () => () => {
            if (idTimerRef.current !== null) window.clearTimeout(idTimerRef.current);
        },
        [],
    );
    // The captured card, shrunk so it travels in one message.
    useEffect(() => {
        if (phase !== 'live') return;
        if (!idPreview) {
            sendIdPreview(null);
            return;
        }
        const img = new Image();
        img.onload = () => {
            // 360px, quality 0.6: one small message (~15KB), not a long one that
            // the unreliable channel drops whole if any piece of it is lost.
            const scale = Math.min(1, 360 / img.width);
            const c = document.createElement('canvas');
            c.width = Math.round(img.width * scale);
            c.height = Math.round(img.height * scale);
            c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
            try {
                sendIdPreview(c.toDataURL('image/jpeg', 0.6));
            } catch {
                /* the phone keeps its live picture */
            }
        };
        img.src = idPreview;
    }, [phase, idPreview, sendIdPreview]);

    // And where the check is, so the phone can show checking, then green or red.
    useEffect(() => {
        if (phase !== 'live' || !stage) return;
        sendStage(stage);
    }, [phase, stage, sendStage]);

    // Once per transition into `live`, never on a re-render. Re-arming twice
    // would open a second AWS liveness session — billed, and single-use.
    const announced = useRef(false);
    useEffect(() => {
        if (phase === 'live' && !announced.current) {
            announced.current = true;
            onLive?.();
        }
        if (phase === 'idle') announced.current = false;
    }, [phase, onLive]);

    /*
     * Making a code, as the screen sees it (2026-12-01). On a computer the idle
     * moment before `start()` runs is part of the same wait, so it shows the same
     * thing — the blurred QR — rather than a black frame for a beat.
     */
    const generating = phase === 'preparing' || (!handheld && armed && phase === 'idle');

    // Report upward. Its own effect, so a caller re-rendering cannot resend a
    // phase that did not change. A layout effect, so the frame's standby cover
    // (black, with rings) is gone before the first paint, not one frame after.
    const reported: HandoffPhase = generating ? 'preparing' : phase;
    useLayoutEffect(() => {
        onPhaseChange?.(reported);
    }, [reported, onPhaseChange]);

    // ── Not offered on a phone or tablet ────────────────────────────────────
    //
    // The whole feature is "borrow a camera from a device that has one". On a
    // handheld the camera is already here, so the offer is at best noise and at
    // worst a QR code asking to be scanned by the device displaying it.
    //
    // ⚠️ Once a hand-off is RUNNING this must not tear it down. `eligible` is
    // fixed for the life of the page, so it cannot flip mid-session, but the
    // phase check keeps the guard honest if that ever stops being true.
    if (handheld && phase === 'idle') return null;

    // ── The control, pinned top-right of the page ───────────────────────────
    //
    // An icon with a `title`, not an underlined sentence competing with the
    // capture UI for attention. It shows the camera you would move TO — a phone
    // while you are on this computer's camera, a monitor while you are on the
    // phone's — so the glyph states the outcome rather than the current state.
    //
    // ⚠️ ONE EXCEPTION, and it is the important one. When the camera is
    // genuinely unusable — no device, or a permission this origin can no longer
    // prompt for — the label comes back alongside the icon.
    //
    // An icon with a hover tooltip is a fine affordance for an optional extra.
    // It is a poor one for the only way forward, and that is exactly what this
    // becomes for somebody whose camera is blocked: they are stuck, and the
    // single thing that can unstick them would be an unlabelled glyph in a
    // corner they have no reason to look at. So in that case it says what it is.
    const stuck = trouble === 'no-camera' || trouble === 'denied';

    // On a computer there is no other camera to switch to, and the QR opens by
    // itself: no control. (A phone never reaches here while idle.)
    const control = !handheld
        ? null
        : phase === 'live'
            ? {
                  icon: 'kyc/camera_desktop',
                  title: "Switch back to this computer's camera",
                  onClick: stop,
                  label: null as string | null,
              }
            : phase === 'idle'
              ? {
                    icon: 'kyc/camera_phone',
                    title: "Use your phone's camera",
                    onClick: () => void start(facing),
                    label:
                        trouble === 'no-camera'
                            ? 'No camera here — use your phone'
                            : trouble === 'denied'
                              ? 'Camera blocked — use your phone'
                              : null,
                }
              : null;

    // ── The overlay, portalled INTO the frame ───────────────────────────────
    //
    // Only while there is something to show. Once the phone is connected this
    // is null and the frame shows the phone's camera, drawn by the capture
    // screen exactly as it draws a local one.
    const overlayNeeded =
        generating ||
        phase === 'waiting' ||
        phase === 'connecting' ||
        phase === 'failed';

    // z-50: above the frame's own standby cover (`.verdict-layer`, z-40), so
    // nothing of the black-and-rings start can show through while a code is made.
    const overlay =
        overlayNeeded && frameEl
            ? createPortal(
                  <div
                      className="absolute inset-0 z-50 flex flex-col items-center justify-center rad-30 border border-[#5D5C5D]/40 bg-white p-24"
                  >
                      {/* One element from first frame to scan, so the blur lifts off
                          the same square and the scan line runs over that same code. */}
                      {(generating || phase === 'waiting' || phase === 'connecting') && (
                          <HandoffQr
                              url={url}
                              generating={generating}
                              scanned={phase === 'connecting'}
                              onNewCode={() => void start(facing)}
                          />
                      )}

                      {phase === 'failed' && (
                          <>
                              {/* Stays until a new code is started — no hideAfterMs. The
                                  cause is in the console ([handoff] failed). */}
                              <FormError
                                  message={error ? t(error === LINK_FAILED ? 'handoffLinkFailed' : 'handoffFailed') : null}
                                  className="max-w-300 font-medium"
                              />
                              <button
                                  type="button"
                                  onClick={() => void start(facing)}
                                  aria-label={t('idTryAgain')}
                                  title={t('idTryAgain')}
                                  className="text-primary"
                                  style={{ marginTop: rem(12) }}
                              >
                                  <Icon name="kyc/retry" size={22} mask />
                              </button>
                          </>
                      )}
                  </div>,
                  frameEl,
              )
            : null;

    return (
        <>
            {overlay}

            {control && (
                <div className="absolute top-20 end-20 z-40 flex items-center gap-8" style={style}>
                    {/* Visible ONLY when the icon is the only way forward. */}
                    {/* {control.label && (
                        <span className="fz-12 leading-none font-medium text-[#707070]">
                            {control.label}
                        </span>
                    )} */}
                    {/*
                      A real button, with a size and an edge.

                      It was a bare <Icon> with no padding and no bounds: the
                      target was a 22px glyph with transparent gaps, so where it
                      began and ended was a matter of opinion, and the <p> it sat
                      in stretched the row far wider than anything clickable.
                      A bordered 40px box states its own hit area — and at that
                      size it is a deliberate press rather than something you
                      find by accident.
                    */}
                    <button
                        type="button"
                        onClick={control.onClick}
                        title={control.title}
                        aria-label={control.title}
                        className={`flex h-40 w-40 shrink-0 items-center justify-center rad-12 border bg-white/90 transition-colors ${
                            stuck
                                ? 'text-primary border-primary'
                                : 'text-[#5D5C5D] border-[#5D5C5D]/40 hover:text-primary hover:border-primary'
                        }`}
                    >
                        <Icon name={control.icon} size={22} mask />
                    </button>
                </div>
            )}
        </>
    );
}
