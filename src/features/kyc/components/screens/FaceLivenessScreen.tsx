'use client';

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';

import { Icon } from '@/components/ui/Icon';
import { CornerBrackets } from '@/features/kyc/components/CornerBrackets';
import { LivenessCamera } from '@/features/kyc/components/LivenessCamera';
import { LivenessVerdict } from '@/features/kyc/components/LivenessVerdict';
import { CameraHandoffPanel } from '@/features/kyc/handoff/CameraHandoffPanel';
import { handedOverPreview, relayPreview } from '@/features/kyc/handoff/cameraShim';
import type { HandoffPhase } from '@/features/kyc/handoff/useCameraHandoff';
import { handOverCamera, isHandheldDevice, isShimInstalled } from '@/features/kyc/handoff/cameraShim';
import type { FaceCapture } from '@/features/kyc/services/faceCapture';
import { api } from '@/features/kyc/services/kycApi';
import { createKycService } from '@/features/kyc/services';
import { isChallengeExpired, KycHttpError } from '@/features/kyc/services/httpKycService';
import { restartSignInAction } from '@/features/auth/actions';
import { waitForSplash } from '@/features/splash/timing';
import { ensureLandmarker, warmUpLandmarker } from '@/features/kyc/hooks/useFaceLandmarker';
import { warmUpSegmenter } from '@/features/kyc/services/portrait';
import { useCamera } from '@/features/kyc/hooks/useCamera';
import { useLightCheck } from '@/features/kyc/hooks/useLightCheck';
import type { FaceFrameVerdict } from '@/features/kyc/services/imageQuality';
import { CAPTURE_LIVE_MESH, CAPTURE_PORTRAIT } from '@/features/kyc/config/capture';

// XD px -> scaling rem.
const rem = (px: number) => `${px * 0.0625}rem`;

/**
 * How long the green verdict holds before the flow moves on.
 *
 * Its counterpart is `FAIL_HOLD_MS` in LivenessVerdict, and the two are
 * deliberately different: a refusal is held longer (2s) because the person
 * still has work to do and has to understand why, while a pass only has to be
 * seen.
 *
 * ⚠️ ONE SECOND, AND THE VERDICT ANIMATION IS BUILT TO FIT IT EXACTLY:
 *
 *     SWEEP_MS + MESH_HOLD_MS + MESH_FADE_MS  =  PASS_HOLD_MS
 *     420      + 180          + 400           =  1000     (VerdictMesh)
 *
 * The commit now runs ALONGSIDE this rather than after it, so the second that
 * used to be spent waiting for the upload is spent on the green instead. Cut
 * this further without cutting those and the dissolve is left half-faded when
 * the screen navigates; the same warning sits beside them.
 */
const PASS_HOLD_MS = 1000;

/**
 * The floor on how long the checking state is shown.
 *
 * ⚠️ A FLOOR, not a delay. The analysis usually takes five to ten seconds and
 * this costs nothing; it exists for the run that comes back fast, where the
 * glass and the mark would otherwise flash past and the screen would appear to
 * jump from the camera straight to a verdict.
 *
 * That flash is worse than a wait. The mark is the only thing on screen saying
 * the photograph is being worked on, and a result that arrives before anybody
 * saw the work reads as a result that was not computed.
 *
 * ⚠️ 1200, DOWN FROM 5000, and the number is DERIVED rather than chosen:
 * `REVEAL_MS` in `VerdictMesh` (520ms, the web spinning out from the middle of
 * the face) plus about as long again of it alive and sparkling, so the state
 * reads as a wait rather than a flicker. Change that one and this follows.
 *
 * Five seconds was set against a mark that pulsed indefinitely and had no
 * moment of completion to wait for. Against one that finishes, everything past
 * the finish is dead time added to every run the servers answer quickly — and
 * it is added in the one place nobody is willing to wait, between "hold still"
 * and being let in.
 */
const MIN_CHECKING_MS = 1200;

/**
 * The face check, done by Amazon Rekognition Face Liveness.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────
 * `FaceScanScreen` captures a single frame and the Worker runs CompareFaces on
 * it. CompareFaces answers "are these the same face" and nothing else, so a
 * photograph of the enrolled admin — held up on a second phone — passes. That
 * was demonstrated, not theorised.
 *
 * Face Liveness is a different service: it streams a short selfie video and
 * decides whether a live person was in front of the lens. It is certified
 * against ISO/IEC 30107-3 (iBeta PAD levels 1 and 2) for exactly the attack
 * that got through — printed photos, screens, replays, masks, deepfakes.
 *
 * ── The part that matters more than liveness ────────────────────────────────
 * The browser no longer chooses the image that gets compared. It sends a
 * SESSION ID; the Worker fetches the reference image from AWS itself and
 * compares that. Even a tampered client cannot submit a picture of its
 * choosing, which the single-frame flow could never prevent.
 *
 * ── What is ours and what is theirs ─────────────────────────────────────────
 * The title block and spacing below are ours; inside the frame, everything
 * except the camera surface and the oval is restyled by `LivenessCamera`. The
 * oval stays AWS's on purpose — it is drawn from the stream geometry that the
 * face-fit test also uses, so a restyled one would stop describing the test.
 *
 * ── Credentials in the browser ──────────────────────────────────────────────
 * Unavoidable: the component signs its own WebSocket to AWS and no server can
 * stand in the middle. They are minted per attempt by the Worker via STS,
 * expire in fifteen minutes, and permit exactly one action
 * (`rekognition:StartFaceLivenessSession`). This is the one sanctioned
 * exception to the rule that the browser only ever talks to our own origin —
 * `connect-src` in middleware.ts names the streaming host for that reason.
 */

type Phase =
    | 'preparing'
    | 'ready'
    | 'checking'
    | 'passed'
    /**
     * The check RAN and the person was not accepted. This is the only state
     * that earns the red ring.
     */
    | 'failed'
    /**
     * The check could not run at all — no camera, blocked permission, a session
     * that would not open, a detector that errored, a request that never
     * arrived.
     *
     * ⚠️ Split from `failed` deliberately. Both used to paint the frame red,
     * which told somebody whose CAMERA was blocked that their face had been
     * rejected. Nothing was compared; there was no verdict to show. A red ring
     * is an accusation, and it belongs only where something was actually
     * judged.
     */
    | 'unavailable';

/**
 * Challenges whose liveness check has already passed, with the still that was
 * on screen when it did.
 *
 * ── Why this is module-level and not state ──────────────────────────────────
 * Because the component REMOUNTS after it succeeds, and component state cannot
 * survive that. The sequence, from a real run:
 *
 *   verify → 200 passed          the check is over, and the backend has now
 *                                CONSUMED the re-verification challenge
 *   onPassed() → applyStage()    the stage advances and redirects
 *   …to /login/identity          the SAME route ID_DOCUMENT_REQUIRED maps to
 *   IdentityGate re-renders      `heldOpen` starts false again, so `enrolling`
 *                                is false for SUCCESS_HOLD_MS
 *   initialStep='face-reverify'  → this screen mounts FRESH
 *   start effect runs            → POST /reverify/start
 *   → 401 "Invalid or expired re-verification challenge"
 *   → setPhase('failed')         → the frame turns RED on a check that passed
 *
 * The 2-second success hold exists so the green frame can be seen. What it was
 * actually doing was re-mounting the liveness screen for two seconds after the
 * check had already succeeded, and the second AWS session it opened could only
 * ever be refused — the challenge behind it was spent by the verify that just
 * succeeded. The Worker's 401 was right; the second call was ours.
 *
 * So a pass is remembered HERE, outside the React tree. A remount reads it,
 * opens on the green verdict instead of the camera, and never calls start.
 *
 * Keyed by challenge, so it says nothing about any other sign-in, and it holds
 * no credential — a still and a boolean. A full page load clears it, which is
 * correct: by then the server's stage has moved on and this screen is not what
 * renders.
 */
const PASSED = new Map<string, string | null>();

/**
 * What to put on screen when the check could not RUN.
 *
 * Prefers whatever the service actually said. The generic line is a fallback
 * for a failure with no message at all, not the default — "Could not start the
 * face check" for every cause is what made a retry that failed again look
 * inexplicable, both to the administrator and to whoever they reported it to.
 *
 * `KycHttpError` carries the status, so a transport failure and a refusal read
 * differently instead of collapsing into one sentence.
 */
function noticeFor(err: unknown, fallback: string): string {
    if (err instanceof KycHttpError) {
        // The label `unwrap` prepends is for logs, not for a person.
        const detail = err.message.replace(/^[^:]+:\s*/, '').trim();
        return detail || fallback;
    }
    if (err instanceof Error && err.message) return err.message;
    return fallback;
}

/**
 * Is this a device AWS will refuse to run a liveness check on right now?
 *
 * ⚠️ Face Liveness does not work in landscape on a mobile device. It is not a
 * degraded experience, it is a refusal: the detector raises
 * `MOBILE_LANDSCAPE_ERROR` and never opens the camera.
 *
 * This mirrors the SDK's own test exactly — `isMobileScreen()` and
 * `getLandscapeMediaQuery()` in its `utils/device.mjs`, including the iPadOS 13+
 * case where an iPad reports a Macintosh user agent and is identified by having
 * touch points instead. Mirrored rather than imported because neither helper is
 * exported from the package; if the SDK's test ever diverges from this one, the
 * symptom is the guard disagreeing with the detector, so it is worth rechecking
 * on an upgrade.
 *
 * Testing it OURSELVES, before mounting the detector, is the whole point: a
 * check started in landscape opens a billed AWS session and a backend
 * validation round-trip, and then throws all of it away. Asking someone to turn
 * their tablet upright first costs nothing.
 */
/**
 * Turn the screen to portrait on the user's behalf.
 *
 * Returns false when the browser will not do it, which is not an edge case —
 * it is every iPhone and iPad. `screen.orientation.lock` is unimplemented in
 * Safari, so on exactly the devices most likely to be held sideways this button
 * cannot work and the written instruction is the whole answer. Hence a boolean
 * rather than a throw: the caller keeps the manual wording on screen.
 *
 * ⚠️ Fullscreen first, and not optional. Chrome refuses an orientation lock
 * outside fullscreen ("screen.orientation.lock() requires that the document be
 * fullscreen"), so a lock attempted on its own silently rejects and the button
 * looks broken.
 */
async function lockPortrait(): Promise<boolean> {
    try {
        const orientation = window.screen?.orientation as
            | (ScreenOrientation & { lock?: (o: string) => Promise<void> })
            | undefined;
        if (typeof orientation?.lock !== 'function') return false;

        if (!document.fullscreenElement) {
            await document.documentElement.requestFullscreen?.();
        }
        await orientation.lock('portrait');
        return true;
    } catch {
        // Denied, unsupported, or the gesture was not trusted. The written
        // instruction above is still correct, so this stays quiet.
        return false;
    }
}

function isMobileDevice(): boolean {
    if (typeof navigator === 'undefined') return false;
    const newerIpad = /Macintosh/i.test(navigator.userAgent) && (navigator.maxTouchPoints ?? 0) > 1;
    return /Android|iPhone|iPad/i.test(navigator.userAgent) || newerIpad;
}

type StartResponse = { sessionId: string; region: string };
type Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    expiration?: string;
};

/**
 * How long the mesh's model may hold up the start of the check, in ms.
 *
 * Generous, because on a slow connection this is a real download and abandoning
 * it means it is never cached — which is the loop that made it fail every time.
 * Bounded, because a session that never begins is worse than a missing
 * decoration: past this the check starts without the mesh and the download
 * carries on in the background, so the NEXT attempt is likely to have it.
 */
const MESH_MODEL_TIMEOUT_MS = 120_000;

/**
 * How long the light-check camera waits for the face-mesh model before opening
 * anyway. See the probe effect: a black frame with the standby mark is the
 * right wait while the model compiles, not for two minutes on a slow line.
 */
const PROBE_MODEL_WAIT_MS = 20_000;

/**
 * A live picture under the cover while AWS's camera opens: the phone's over a
 * hand-off (relayPreview), or a phone's own camera handed from the light check
 * (handedOverPreview) — never a frozen still.
 */
function LiveCover({
    mirror,
    source,
    blur = 0,
}: {
    mirror: boolean;
    source: () => MediaStream | null;
    /** px — the phone's picture is shown blurred on the computer (2026-12-01). */
    blur?: number;
}) {
    return (
        <video
            ref={(el) => {
                if (!el || el.srcObject) return;
                const stream = source();
                if (!stream) return;
                el.srcObject = stream;
                void el.play().catch(() => {});
            }}
            autoPlay
            muted
            playsInline
            aria-hidden
            className="h-full w-full object-cover"
            style={{
                ...(mirror ? { transform: 'scaleX(-1)' } : {}),
                ...(blur ? { filter: `blur(${blur}px)` } : {}),
            }}
        />
    );
}

/** isHandheldDevice never changes within a page: nothing to subscribe to. */
const NO_SUBSCRIBE = () => () => {};

export function FaceLivenessScreen({
    challengeId,
    onSession,
    onPassed,
    onFaceCaptured,
}: {
    /** Identifies the sign-in this check belongs to. Not a credential. */
    challengeId: string;
    /**
     * Hands the finished session id up. Returning an error rejects it and
     * re-arms the screen.
     *
     * The same seam `FaceScanScreen` uses for a captured frame, and for the
     * same reason: the caller is the only side holding the challenge token, so
     * a component driving a camera never sees a credential. What changed is
     * what crosses it — an id rather than an image, which is the whole point.
     * The Worker fetches the picture from AWS itself, so nothing this component
     * could be made to send can decide who is compared.
     */
    onSession: (sessionId: string) => Promise<{ error?: string } | void>;
    /**
     * Commit the verified step and move on. Called once the success animation
     * has played, NOT the moment the verdict lands.
     *
     * Split from `onSession` for one reason: committing navigates away, and a
     * server action that redirects never returns — so anything the screen wanted
     * to show after a pass had nowhere to happen. Verify, show, then commit.
     *
     * Optional: the design gallery and the bench have nothing to commit to.
     */
    onPassed?: (faceCapturedPhoto: string | null) => Promise<{ error?: string } | void>;
    /**
     * The frame this check ended on, for the steps that follow.
     *
     * The enrolment screens compare the ID document against the face captured
     * HERE, so the admin never photographs themselves twice — the single-frame
     * capture has always fed that, and without this the liveness path left the
     * ID-match screen with no face to compare against at all.
     *
     * Presentational, like the still itself: this is not the image AWS judged.
     */
    onFaceCaptured?: (capture: FaceCapture | null) => void;
}) {
    const t = useTranslations('auth');

    // Seeded from PASSED so a remount AFTER a successful check opens on the
    // green verdict rather than flashing the camera and then failing. See the
    // note on PASSED — this is the whole reason it exists.
    const [phase, setPhase] = useState<Phase>(() =>
        PASSED.has(challengeId) ? 'passed' : 'preparing',
    );
    const [session, setSession] = useState<StartResponse | null>(null);
    /** Why the check could not run. Shown with `unavailable`, never with a ring. */
    const [notice, setNotice] = useState<string | null>(null);
    /** The last camera frame, shown while the servers decide. Never judged. */
    const [snapshot, setSnapshot] = useState<string | null>(() => PASSED.get(challengeId) ?? null);
    /**
     * The same frame without the portrait blur — what the checking glass is
     * laid over. See `plainSnapshot` on LivenessVerdict for why the display
     * frame is the wrong one there.
     *
     * Not restored from `PASSED`: that cache exists so a remount after a passed
     * check still has a face to show, and by then the state is `passed`, which
     * uses the display frame anyway.
     */
    const [plainSnapshot, setPlainSnapshot] = useState<string | null>(null);
    /**
     * Has the camera produced a picture yet?
     *
     * Drives nothing but the standby mark, and exists because AWS's own
     * "getting the camera ready" screen is hidden (liveness.css) — so the frame
     * would otherwise be blank from the moment the detector mounts until the
     * first video frame arrives, which on a cold permission prompt is several
     * seconds of nothing.
     *
     * ⚠️ IT ARRIVES ON `loadedmetadata`, NOT ON A POLL — see the observer in
     * `LivenessCamera`. The mark has to be gone the instant there is a picture,
     * because from that instant it is describing something that has already
     * happened, in the middle of the frame, over the oval AWS measures against
     * and does not draw. A fifth of a second of a white glyph on a live face is
     * both visible and wrong, and it was being reported as exactly that: the
     * Face ID icon appearing after the camera opened.
     *
     * Nothing about the ORDER changed, and nothing needed to: the camera is not
     * asked for until the splash, the landmark model and the AWS session are
     * all done (see the preparing effect). The mark covers that whole wait and
     * ends where the picture begins.
     *
     * Reset per attempt: a retry re-opens the camera, and a stale `true` would
     * skip the standby mark on every run after the first.
     */
    const [streamLive, setStreamLive] = useState(false);
    /**
     * Where the phone hand-off has got to.
     *
     * Tracked for one reason: while the QR is on screen and unscanned, the
     * standby mark must come off. It is drawn in the middle of the same frame,
     * and a glowing glyph sitting on top of a code somebody is trying to point a
     * camera at is the one place this animation actively gets in the way.
     *
     * It comes back for `connecting` and `live` — by then the code has been read
     * and the frame is waiting on something again, which is exactly what the mark
     * is for.
     */
    const [handoffPhase, setHandoffPhase] = useState<HandoffPhase>('idle');
    /** Shown for a moment after an attempt was restarted because the face left. */
    const [faceLostNotice, setFaceLostNotice] = useState(false);
    useEffect(() => {
        if (!faceLostNotice) return;
        const id = window.setTimeout(() => setFaceLostNotice(false), 2800);
        return () => window.clearTimeout(id);
    }, [faceLostNotice]);
    // The phone is the camera right now: the hand-over cover can show its live picture.
    const handoffLive = handoffPhase === 'live';
    /**
     * Bumped to run the whole check again on the SAME challenge.
     *
     * A failed face check does not burn the challenge — the backend allows
     * repeat attempts — so the retry re-arms the camera rather than sending the
     * user back for a fresh access link.
     *
     * ⚠️ Unlimited, deliberately and temporarily. The backend is to report how
     * many attempts remain; until it does there is nothing to count down from,
     * and inventing a client-side limit would lock people out of a check the
     * server was still willing to run. When that number arrives, this is where
     * it goes — and note that every attempt opens a NEW AWS Face Liveness
     * session, which is billed.
     */
    const [attempt, setAttempt] = useState(0);

    /**
     * The camera frame. Handed to the hand-off panel, which mounts BELOW the
     * frame (nothing clips its caption there) and portals its QR overlay back
     * in. The frame is `overflow-hidden`, so a caption positioned outside it
     * from within is simply never seen.
     */
    const frameRef = useRef<HTMLDivElement>(null);

    /**
     * Landscape on a phone or tablet — the one state where starting the check
     * is guaranteed to fail.
     *
     * Starts false and is set in an effect rather than read during render:
     * `matchMedia` does not exist on the server, and a first paint that
     * disagreed with the client would hydrate-mismatch.
     */
    const [mustRotate, setMustRotate] = useState(false);
    /** Set once the rotate button has been tried and the browser refused. */
    const [rotateManually, setRotateManually] = useState(false);

    useEffect(() => {
        if (!isMobileDevice()) return;
        const query = window.matchMedia('(orientation: landscape)');
        const apply = () => setMustRotate(query.matches);
        apply();
        // Turning the device is the fix, so the prompt has to clear itself the
        // moment they do — and then the start effect below runs on its own.
        query.addEventListener('change', apply);
        return () => query.removeEventListener('change', apply);
    }, []);

    /**
     * ── The light gate ──────────────────────────────────────────────────────
     *
     * The second obstacle the person can clear themselves, and the second one
     * worth catching BEFORE anything is opened.
     *
     * In a dark room AWS Face Liveness does not refuse to run. It opens, it
     * records, it takes the photograph, it bills the session and it spends the
     * backend's validate — and only then answers no. What that looks like from
     * the outside is a check that studied your face and rejected it, when the
     * actual problem was a lamp. Their own `hintIlluminationTooDarkText` does
     * appear mid-check, but by then the money and the attempt are gone, and it
     * is competing with the oval for the attention of somebody holding still.
     *
     * So the room is measured first, on our own short-lived stream, and the
     * session is not opened while it is too dark. Same shape as `mustRotate`
     * above: not an error, nothing spent, and it clears itself the moment the
     * light is fixed.
     *
     * `aspectRatio` matches the 350x400 frame the preview renders into, so the
     * centre box `useLightCheck` measures is the part of the room the person
     * can actually see themselves in.
     */
    const {
        videoRef: probeVideoRef,
        startCamera: startProbe,
        stopCamera: stopProbe,
        releaseCamera: releaseProbe,
        isActive: probeLive,
        error: probeError,
        shouldMirror: probeMirror,
    } = useCamera({ facingMode: 'user', aspectRatio: 350 / 400 });

    /**
     * The gate has been passed (or waived). Latches — see `useLightCheck`.
     *
     * Everything downstream keys on this rather than on the verdict, so there
     * is exactly one place that decides the check may start.
     */
    const [lightCleared, setLightCleared] = useState(false);
    /*
     * No light check on a COMPUTER (2026-11-24). There the camera is the phone's,
     * and the check's own camera open, then close, then AWS's open was what froze
     * the laptop's frame between them; the phone shows the check anyway. A phone on
     * its own camera keeps it. (Server snapshot: handheld — the gate as before.)
     */
    const handheld = useSyncExternalStore(NO_SUBSCRIBE, isHandheldDevice, () => true);
    const lightDone = lightCleared || !handheld;
    // The two models' costly first runs, now — not on the first live frame (the mesh)
    // or after the recording (the photo's blur). One after the other, so they do not
    // compile on the graphics card at the same moment.
    useEffect(() => {
        void warmUpLandmarker().then(() => (CAPTURE_PORTRAIT.enabled ? warmUpSegmenter() : undefined));
    }, []);

    /*
     * The session is asked for WHILE the light check runs (2026-11-24), not after.
     * On a phone the light check passing was followed by ~3 s of a frozen picture:
     * the backend's session (~1 s) only then started, then AWS reopened the camera.
     * Asked as soon as the check's camera is live, it is usually in hand by the time
     * the light is good. One request per attempt — the session effect below awaits
     * this same promise, and a retry (a new `attempt`) asks again.
     */
    const earlySession = useRef<{ key: string; promise: Promise<StartResponse | null> } | null>(null);
    const openSession = useCallback(() => {
        const key = `${challengeId}:${attempt}`;
        if (earlySession.current?.key !== key) {
            const promise = createKycService().startReverify(challengeId) as Promise<StartResponse | null>;
            promise.catch(() => {});
            earlySession.current = { key, promise };
        }
        return earlySession.current.promise;
    }, [challengeId, attempt]);
    useEffect(() => {
        if (probeLive && !lightDone && !PASSED.has(challengeId) && !mustRotate) void openSession();
    }, [probeLive, lightDone, challengeId, mustRotate, openSession]);

    const { verdict: lightVerdict, progress: lightProgress } = useLightCheck({
        videoRef: probeVideoRef,
        paused: !probeLive || lightDone,
    });

    /**
     * The gate is standing — the one condition the probe effect and the frame
     * both read, so the stream can never be running without somewhere to show
     * it, or vice versa.
     *
     * `PASSED` is consulted for the same reason the session effect consults it:
     * a challenge already cleared must not reopen a camera to measure a room
     * nobody is going to be photographed in.
     */
    const lightGateOpen = !PASSED.has(challengeId) && !mustRotate && !lightDone;

    /**
     * One verdict, one sentence — used by the pre-flight prompt and by the live
     * warning during the check.
     *
     * Shared so the two cannot word the same problem differently. Being told
     * "find brighter light" before the camera opens and something else five
     * seconds later, for a room that never changed, reads as two different
     * complaints and sends people looking for a second thing to fix.
     */
    const lightMessage = useCallback(
        (verdict: FaceFrameVerdict | null) => {
            switch (verdict) {
                case 'backlit':
                    return t('faceLightBacklit');
                case 'too_bright':
                    return t('faceLightBright');
                case 'too_blurry':
                    return t('faceLightBlurry');
                default:
                    return t('faceLightDark');
            }
        },
        [t],
    );

    /**
     * The live verdict, while AWS has the camera.
     *
     * Null until the first frame is judged. `lightGateOpen` covers the run-up;
     * this covers everything after, which is where the light actually changes —
     * somebody turns towards a window, or stands up into their own shadow.
     */
    const [liveQuality, setLiveQuality] = useState<FaceFrameVerdict | null>(null);

    /**
     * Our warning is up, so AWS's hint must come down — see `.rz-hide-hint`.
     *
     * Only while the camera is actually showing something (`ready` + live). In
     * `checking` the stream is already gone and our own verdict glass owns the
     * frame, so a lighting note there would be advice about a photograph that
     * has already been taken.
     */
    const showLiveWarning =
        phase === 'ready' &&
        streamLive &&
        liveQuality !== null &&
        liveQuality !== 'ok' &&
        // On a computer the picture is the phone's: no phone, nothing to judge — it was
        // measuring the black of a dropped hand-off and wrote "Too dark" over the new QR.
        (isHandheldDevice() || handoffLive);

    /** Open the probe stream — after the splash, and only while it is needed. */
    useEffect(() => {
        if (!lightGateOpen) return;

        let cancelled = false;
        void (async () => {
            // Same reason the session effect waits: a camera permission prompt
            // raised over a splash the person has not finished watching is one
            // they refuse, and a refusal sticks to the origin.
            await waitForSplash();
            if (cancelled) return;
            /*
             * The face-mesh model FIRST, the camera after it.
             *
             * ⚠️ This used to be the other way round — camera, then the model in
             * the background — and the camera froze. Loading the model is not
             * just a download: compiling ~12MB of WebAssembly and setting up
             * the GPU graph run on the main thread, and for a few seconds the
             * page cannot paint. With the camera already showing, that read as
             * a live picture locking up.
             *
             * Now the frame stays black with the Face ID standby mark (the
             * standby cover below, which holds until `probeLive`) while the
             * model loads, and the camera opens once the stall is over — so it
             * is live from its first frame. The session effect awaits the same
             * shared promise, so AWS's camera never waits for the model twice.
             *
             * A model that fails or times out is not a reason to stop: the mesh
             * is a drawing over the check, not part of it. `ensureLandmarker`
             * resolves false and the camera opens anyway.
             *
             * Capped well below the model's own timeout: only the COMPILE
             * stalls the page, not the download, so on a slow connection the
             * camera opens after PROBE_MODEL_WAIT_MS and the model finishes in
             * the background (the session effect still waits for it in full).
             */
            if (CAPTURE_LIVE_MESH.enabled) {
                await ensureLandmarker(PROBE_MODEL_WAIT_MS);
                if (cancelled) return;
            }
            // Never throws — a refusal arrives as `probeError` below.
            await startProbe();
        })();

        return () => {
            cancelled = true;
        };
    }, [lightGateOpen, startProbe]);

    /**
     * Good light held long enough — hand the camera over.
     *
     * ⚠️ The stream is STOPPED before the gate opens, not after. AWS's SDK
     * calls `getUserMedia` itself the moment it mounts, and on a phone a second
     * open against a camera this screen still holds is refused outright. The
     * order here is what keeps the probe from becoming a new way to fail.
     */
    const lightReady = lightProgress >= 1 && lightVerdict === 'ok';

    /**
     * The light check's last frame, held on screen until AWS's camera is
     * actually showing — so the two camera opens read as ONE.
     *
     * Two opens are unavoidable (AWS calls `getUserMedia` itself, and a phone
     * refuses a second open of a camera this screen still holds), but they
     * were VISIBLE: the picture went black with the standby rings while the
     * session opened, then came back as a second camera — reported as "it
     * opens the camera two times". Bridging the gap with the last frame keeps
     * the person looking at themselves throughout.
     */
    const [handoverStill, setHandoverStill] = useState<string | null>(null);
    /** The light check's camera was handed to AWS (still open): the cover shows it live. */
    const [handedLive, setHandedLive] = useState(false);

    useEffect(() => {
        if (!lightReady || lightCleared) return;
        const video = probeVideoRef.current;
        if (video?.videoWidth && video.videoHeight) {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = video.videoWidth;
                canvas.height = video.videoHeight;
                canvas.getContext('2d')?.drawImage(video, 0, 0);
                setHandoverStill(canvas.toDataURL('image/jpeg', 0.8));
            } catch {
                // No still — the standby mark covers the gap as before.
            }
        }
        // Handed to AWS, not closed (see handOverCamera) — a phone's own camera only;
        // over a hand-off the camera is the relay, which never closes anyway.
        const kept = isShimInstalled() ? null : releaseProbe();
        if (kept) handOverCamera(kept);
        else stopProbe();
        setHandedLive(kept !== null);
        setLightCleared(true);
    }, [lightReady, lightCleared, stopProbe, releaseProbe, probeVideoRef]);


    /**
     * The probe could not open the camera — waive the gate.
     *
     * ⚠️ DELIBERATELY NOT A FAILURE STATE. A blocked or busy camera is a real
     * problem, but it is one the detector already reports properly: it maps
     * permission, framerate and device errors to their own copy (see `onError`
     * below). Blocking here would replace that with a lighting message, which
     * is both wrong and a dead end — no amount of light fixes a denied
     * permission. A measurement that cannot be taken must not be able to stop a
     * sign-in; it stands aside and lets the real check report the real cause.
     */
    useEffect(() => {
        if (probeError && !lightCleared) setLightCleared(true);
    }, [probeError, lightCleared]);

    /**
     * Re-arm the gate for another attempt.
     *
     * The gate latches so a check already under way cannot be torn down by a
     * passing shadow, but a RETRY is a new check — and the most likely reason
     * the last one failed is the thing this gate measures. Without this,
     * somebody just refused for darkness goes straight back into another billed
     * session in the same dark room, which is the exact loop the gate exists to
     * break.
     *
     * Called from the two RETRY buttons only, not from the hand-off's `onLive`.
     * A phone taking over the frame already owns that space with its own panel,
     * and `probeError` re-waives the gate within a tick anyway if the shimmed
     * camera will not open for us.
     */
    const rearmLightGate = useCallback(() => {
        setLightCleared(false);
        setHandoverStill(null);
        setHandedLive(false);
        // Drop the last check's verdict with it, so the new one does not open
        // under a warning about a room that has since been fixed.
        setLiveQuality(null);
    }, []);

    /**
     * Open a session and fetch credentials before rendering the detector.
     *
     * Both have to be in hand first: the component takes `sessionId` as a prop
     * and asks for credentials synchronously the moment it mounts, so starting
     * it early only produces a flash of its own error screen.
     */
    useEffect(() => {
        // Already passed. Opening another AWS session would spend a billed
        // session to ask about a challenge the backend has already retired, and
        // the only possible answer is the 401 that used to paint this frame red.
        if (PASSED.has(challengeId)) return;

        // Landscape on mobile: do not open anything. The detector would refuse
        // with MOBILE_LANDSCAPE_ERROR after we had already paid for an AWS
        // session and a backend validate. `mustRotate` is a dependency, so
        // turning the device upright runs this effect for real.
        if (mustRotate) return;

        // Too dark to be worth starting. Identical reasoning to the line above:
        // the detector would run, bill a session, spend the backend's validate
        // and then refuse a face it could not see. `lightCleared` is a
        // dependency, so fixing the light runs this effect for real.
        //
        // ⚠️ This blocks the landmarker download too, which is the one cost of
        // putting the guard here rather than around the session call alone. It
        // is the same trade the landscape guard already makes, and the model is
        // cached after the first check, so it is paid at most once.
        if (!lightDone) return;

        let cancelled = false;

        void (async () => {
            /*
             * ── Nothing starts while the splash is up ───────────────────────
             *
             * The splash is a `fixed` overlay, so this screen mounts and runs
             * underneath it. Without this line, landing here on a full document
             * load put the browser's CAMERA PERMISSION PROMPT on screen over the
             * splash — asked by a page the person had not seen yet — and opened
             * a billed AWS Face Liveness session behind a cover they were still
             * watching.
             *
             * Both halves matter. A permission request with no visible context
             * is one people refuse, and a refusal here is not recoverable in
             * place: the browser remembers it for the origin. And an AWS session
             * has a fifteen-minute expiry that would start ticking during a
             * five-second animation nobody can skip.
             *
             * Placed before the `try` deliberately — a wait is not a failure
             * mode, and catching it would turn one into `faceSetupFailed`.
             *
             * Resolves immediately when no splash is playing, which is every
             * client-side navigation into this screen — i.e. the normal path
             * through the sign-in. This costs that path nothing.
             */
            await waitForSplash();
            // The screen can have been left during those seconds; `cancelled`
            // is checked here for the same reason it is checked after the
            // request below.
            if (cancelled) return;

            /*
             * ── The mesh's model FIRST, alone on the connection ─────────────
             *
             * ⚠️ SEQUENCED, NOT WARMED, and the order is the whole fix.
             *
             * The face landmarker is ~11.8MB of WebAssembly plus ~3.8MB of
             * weights. Downloaded ALONGSIDE AWS's own model it saturated the
             * link and starved it: the detector failed with `RUNTIME_ERROR:
             * Face detection model loading timed out` while its own model sat
             * in disk cache two milliseconds away. Deferring it until the check
             * was under way was worse still — the download then landed in the
             * middle of a liveness stream AWS fails below 15fps.
             *
             * It also never finished. Every failure tore this screen down
             * mid-download, so nothing was cached and the next attempt started
             * from zero. Letting it COMPLETE once is what breaks that loop: the
             * browser caches it and every later check finds it in milliseconds.
             *
             * This is the right place to spend the time. The standby mark is
             * already on screen, the camera has not been asked for, and no AWS
             * session is open — so nothing is expiring while it downloads.
             *
             * Never throws, and gives up rather than hanging: a missing model
             * is a mesh that does not draw, which is invisible. See
             * `ensureLandmarker`.
             */
            if (CAPTURE_LIVE_MESH.enabled) {
                await ensureLandmarker(MESH_MODEL_TIMEOUT_MS);
                if (cancelled) return;
            }

            try {
                const started = await openSession().catch((error: unknown) => {
                    // A failed request is not kept: the next try asks again.
                    earlySession.current = null;
                    throw error;
                });
                if (cancelled) return;
                if (!started?.sessionId) throw new Error('no session id');
                setSession(started);
                setPhase('ready');
            } catch (err) {
                if (cancelled) return;
                console.error('[liveness] could not open a session:', err);

                // ⚠️ 401 is the CHALLENGE, not the camera — expired, spent, or
                // burned through its attempts. Retrying the step cannot work:
                // the backend answers identically every time, which is exactly
                // why the retry button "always failed for no reason".
                //
                // A dead challenge is not a dead LINK, though. Re-opening the
                // link mints a fresh one and drops the administrator back at
                // whichever step the server now says is owed — so the recovery
                // is to open it again rather than to end the sign-in.
                // `restartSignInAction` is `/enter/<token>` in everything but
                // name: it spends the STORED link token server-side, so the
                // token never travels through a URL a second time. With no
                // stored link it falls through to /no-access on its own, which
                // is then the honest answer.
                if (isChallengeExpired(err)) {
                    void restartSignInAction();
                    return;
                }

                // ⚠️ Say WHAT went wrong.
                //
                // This showed one fixed sentence for every cause, so pressing
                // retry and failing again gave the user — and us — nothing to
                // act on. The Worker and the backend both answer with a real
                // message; it just was not being read.
                setNotice(noticeFor(err, t('faceSetupFailed')));
                setPhase('unavailable');
            }
        })();

        return () => {
            cancelled = true;
        };
        // `attempt` is the retry trigger: AWS liveness sessions are single-use,
        // so going again means opening a new one, not reusing the last id.
    }, [challengeId, attempt, t, mustRotate, lightDone, openSession]);

    /**
     * Handed to AWS's SDK, which calls it whenever it needs to sign. Fetching
     * per call rather than once keeps a long instruction pause from running
     * into the fifteen-minute expiry.
     */
    const credentialProvider = useCallback(async () => {
        const res = await api.kyc.reverifyCredentials<Credentials>(challengeId);
        if (!res.ok) throw new Error('Could not get liveness credentials');
        const { accessKeyId, secretAccessKey, sessionToken, expiration } = res.data;
        return {
            accessKeyId,
            secretAccessKey,
            sessionToken,
            expiration: expiration ? new Date(expiration) : undefined,
        };
    }, [challengeId]);

    /**
     * AWS is finished streaming. It does NOT tell us whether the person was
     * live — that verdict is fetched server-side from the session id, which is
     * the whole point. Ask the Worker.
     */
    // Hoisted out of the callback: an optional chain in a dependency array
    // defeats the React Compiler's memoisation ("Compilation Skipped"), and a
    // plain value does not.
    const sessionId = session?.sessionId ?? null;

    const handleComplete = useCallback(
        async (capture: FaceCapture | null) => {
            if (!sessionId) return;
            /*
             * Two images, and they are not interchangeable.
             *
             * `display` carries any edit that is worth showing but not worth
             * submitting — the portrait blur, which softens the hair and jaw
             * boundary along with the room. `stored` is the photograph of
             * record, and every path that hands the image to a server takes
             * that one. `config/capture.ts` (CAPTURE_OUTPUT) decides which
             * stages land in which, and argues each.
             *
             * They are the same string whenever nothing display-only ran,
             * which is the default.
             */
            const shot = capture?.stored ?? null;
            const shown = capture?.display ?? shot;

            // The still goes up first so the checking state has a face to show
            // rather than a black box for the seconds this takes.
            setSnapshot(shown);
            // And the unretouched one beside it, which is what the glass is
            // laid over — see `plainSnapshot` on LivenessVerdict. `stored`
            // carries no portrait blur (CAPTURE_OUTPUT.bakePortrait is false),
            // so the glass is the only softening in that state.
            setPlainSnapshot(shot);
            onFaceCaptured?.(capture);
            setPhase('checking');

            /*
             * When the mark went up. Read again at every exit below, so the
             * floor is measured from the moment the USER saw it rather than
             * from the start of the request — the two differ by however long
             * the capture took to process.
             */
            const checkingAt = Date.now();
            const holdChecking = async () => {
                const left = MIN_CHECKING_MS - (Date.now() - checkingAt);
                if (left > 0) await new Promise((r) => setTimeout(r, left));
            };

            try {
                const result = await onSession(sessionId);
                if (result?.error) {
                    console.error('[liveness] refused:', result.error);
                    await holdChecking();
                    setPhase('failed');
                    return;
                }
            } catch (err) {
                console.error('[liveness] verify threw:', err);
                // Same reasoning as the session-open path: re-open the link
                // rather than ending the sign-in.
                if (isChallengeExpired(err)) {
                    void restartSignInAction();
                    return;
                }
                /*
                 * NOT held. `unavailable` means the check could not RUN — a
                 * blocked camera, a session that would not open — and nothing
                 * was being worked on, so there is no work to finish showing.
                 * Holding here would make a broken camera look like a slow
                 * verdict.
                 */
                setNotice(noticeFor(err, t('faceSetupFailed')));
                setPhase('unavailable');
                return;
            }

            // Recorded BEFORE the commit below, because the commit redirects
            // and the redirect is what remounts this screen. Written any later
            // and the remount would race it and start a session anyway.
            // The DISPLAYED still, because this is only ever read back to
            // repaint this frame after a remount — see the note at PASSED.
            // Seeding it with `stored` would make the picture change the moment
            // the screen re-mounted, which reads as a second, different capture.
            await holdChecking();

            PASSED.set(challengeId, shown);
            setPhase('passed');

            /*
             * ── ⚠️ THE COMMIT STARTS NOW, NOT AFTER THE HOLD ────────────────
             *
             * This is the fix for "it waits about five seconds after the green
             * and then goes". Only the first two of those seconds were the
             * hold; the rest was `onPassed` running AFTERWARDS — a Server
             * Action carrying the still, which is a base64 JPEG of a 1280x960
             * frame, so it is a real upload and not a ping. Held and then
             * committed, the two costs stack, and the screen spends the second
             * half of the wait showing a finished verdict with nothing left to
             * animate. Nobody can tell that apart from the app being stuck.
             *
             * Started here and awaited after the hold, they overlap: the whole
             * wait becomes max(hold, commit) instead of hold + commit, and on
             * any normal connection the upload is finished before the eye is.
             *
             * ⚠️ THE REJECTION IS CAPTURED, NOT LEFT LOOSE. A promise that
             * rejects while nothing is awaiting it is an unhandled rejection —
             * and this one rejects on the SUCCESS path, because a Server Action
             * that redirects signals by throwing. Settling it into a value here
             * keeps that throw for the handler below, which knows the
             * difference between a redirect and a failure.
             *
             * ⚠️ It does mean the stage can advance while the green is still on
             * screen. That is the right way round: the check passed, the server
             * should know, and somebody who closes the tab during the hold has
             * their progress saved rather than lost.
             */
            const commit = Promise.resolve(onPassed?.(shot)).then(
                (value) => ({ value, thrown: undefined }),
                (thrown: unknown) => ({ value: undefined, thrown }),
            );

            /*
             * Hold the green verdict before committing.
             *
             * ⚠️ Committing NAVIGATES, and a redirect never comes back — so
             * anything the screen wants to show has to happen here, in front of
             * it. This is not padding: it was 1100ms, matched to a pulse that no
             * longer exists, and the result was a green flash most people never
             * resolved into "it worked".
             *
             * ⚠️ 1000, DOWN FROM 3000 IN TWO STEPS. Three seconds was measured
             * against the old Face ID glyph, which landed, caught its shine and
             * then simply sat there — the last second was stillness bought to
             * make the moment register. The web replaced it with something that
             * ENDS, and the whole of it now fits in a second; see the
             * arithmetic beside the constant.
             */
            await new Promise((resolve) => setTimeout(resolve, PASS_HOLD_MS));

            // The frame went WITH the commit. It is the same still the verdict
            // showed — a base64 data URL — and the backend stores it so a
            // refresh on the ID step has a face to display without asking
            // anyone to photograph themselves twice.
            //
            // Settled above, so this is already done on any normal connection
            // and the `await` returns immediately.
            const { value: committed, thrown } = await commit;

            try {
                if (thrown !== undefined) throw thrown;
                if (committed?.error) {
                    console.error('[liveness] commit refused:', committed.error);
                    setPhase('failed');
                }
            } catch (err) {
                // ⚠️ A Server Action that redirects signals by THROWING, and
                // that throw IS the success path. Catching it as a failure is
                // what turned every passed check green and then instantly red.
                //
                // Next tags its own control-flow errors with a `digest` — let
                // those through so the navigation happens. Anything else is a
                // real commit failure and belongs on screen.
                const digest = (err as { digest?: unknown } | null)?.digest;
                if (typeof digest === 'string' && digest.startsWith('NEXT_REDIRECT')) throw err;
                console.error('[liveness] commit threw:', err);
                // Through noticeFor, like the two paths above. This threw the
                // error away and showed the generic line, which put a check
                // that PASSED and then failed to commit behind the same words
                // as a camera that never opened — indistinguishable on screen,
                // and the two need completely different fixes.
                setNotice(noticeFor(err, t('faceSetupFailed')));
                setPhase('unavailable');
            }
        },
        // `t` is in here because the non-verdict paths above now render a
        // message through it. Omitted, a language switch mid-check would leave
        // this callback closed over the previous locale's strings.
        [onSession, onPassed, onFaceCaptured, sessionId, challengeId, t],
    );

    return (
        <main className="flex h-full flex-col items-center justify-center">
            {/* Ours, and identical to FaceScanScreen's. */}
            <div className="flex flex-col items-center">
                <h1 className="h-38 fz-24 leading-none font-bold text-[#1D1D1D]">
                    {t('identityTitle')}
                </h1>
                <div className="flex items-center gap-6" style={{ marginTop: rem(12) }}>
                    <Icon name="kyc/face_detect" width={20} height={20} alt="" />
                    <span className="fz-14 leading-none font-medium text-[#1D1D1D]">
                        {t('liveFaceDetection')}
                    </span>
                </div>
                {/* The check flashes coloured light at you. AWS puts this on the
                    start screen we skip, so it belongs here — before it starts,
                    and where it can still be read. */}
                {/* <p
          className="text-center fz-11 leading-none font-medium text-[#707070]"
          style={{ marginTop: rem(8) }}
        >
          {t("livenessPhotosensitivity")}
        </p> */}
            </div>

            {/* Same 350 x 400 footprint as the frame it replaces, so the page
                rhythm is unchanged even though its contents are AWS's.

                No border: the camera fills it edge to edge, so the picture is
                the edge. */}
            <div
                ref={frameRef}
                /*
                  LTR in every language — same exception as the other camera
                  frames (IDCaptureScreen, FaceScanScreen), and here it covers a
                  third party as well as us.

                  AWS's widget lays its own chrome out in flex and positions the
                  oval from the VIDEO STREAM's geometry — the same geometry the
                  face-fit test reads. It has no RTL mode and was never written
                  for one, so under `<html dir="rtl">` its hint, Rec badge and
                  match-indicator mirror while the oval underneath them does
                  not. `liveness.css` then styles a layout that is no longer the
                  one it was written against (see its `margin-top: auto` note).

                  Pinning the frame means Arabic gets byte-identical behaviour
                  to English inside the camera. The screen's own copy is outside
                  this box and still mirrors.
                */
                dir="ltr"
                className={`relative isolate h-400 w-350 shrink-0 overflow-hidden rad-30 bg-black${
                    showLiveWarning ? ' rz-hide-hint' : ''
                }`}
                style={{ marginTop: rem(12), marginBottom: rem(70 + 12) }}
            >
                {/*
                  Turn the device — shown INSTEAD of starting anything.

                  Not an error state: nothing has failed, and nothing has been
                  spent. Face Liveness simply does not run in landscape on a
                  phone or tablet, so this is the one obstacle the person can
                  clear themselves in a second. It clears itself when they do.
                */}
                {mustRotate && (
                    <div
                        role="status"
                        className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/85 px-24"
                    >
                        {/* Tapping it turns the screen where the browser allows
                            that; where it does not, the text below is the way. */}
                        <button
                            type="button"
                            onClick={() => {
                                void lockPortrait().then((locked) => {
                                    if (!locked) setRotateManually(true);
                                });
                            }}
                            title={t('faceRotateTitle')}
                            aria-label={t('faceRotateTitle')}
                            className="flex h-56 w-56 items-center justify-center rounded-full border border-white/40 text-white transition-colors hover:border-white"
                        >
                            <Icon name="kyc/retry" size={26} mask />
                        </button>
                        <p
                            className="text-center fz-16 leading-none font-semibold text-white"
                            style={{ marginTop: rem(16) }}
                        >
                            {t('faceRotateTitle')}
                        </p>
                        <p
                            className="max-w-300 text-center fz-13 leading-normal font-medium text-white/80"
                            style={{ marginTop: rem(8) }}
                        >
                            {rotateManually ? t('faceRotateManual') : t('faceRotateBody')}
                        </p>
                    </div>
                )}

                {/*
                  Find better light — shown INSTEAD of starting anything.

                  Like the rotate prompt above: not an error, nothing spent, and
                  it clears itself. Unlike it, the camera is LIVE underneath —
                  seeing your own face go from dark to lit is the whole feedback
                  loop, and it is what makes "move the lamp in front of you"
                  something a person can act on rather than guess at.
                */}
                {lightGateOpen && (
                    <>
                        {/*
                          ⚠️ MOUNTED FOR THE WHOLE GATE, not just once the stream
                          is live. `useCamera.startCamera` assigns `srcObject` to
                          `videoRef.current` and only then flips `isActive`, so an
                          element that waits for `isActive` to render does not
                          exist at the moment the stream is handed to it: the ref
                          is null, the assignment is skipped, and the preview
                          stays black forever while the probe reports a healthy
                          camera. Rendering it up front is what gives the hook
                          something to attach to.
                        */}
                        <video
                            ref={probeVideoRef}
                            playsInline
                            muted
                            autoPlay
                            className="absolute inset-0 z-10 h-full w-full object-cover"
                            style={probeMirror ? { transform: 'scaleX(-1)' } : undefined}
                        />
                        {/* The copy waits for a live stream — there is nothing to
                            say about light nobody is measuring yet, and the
                            standby mark owns the frame until then. */}
                        {probeLive && (
                            <div
                                role="status"
                                aria-live="polite"
                                // One small frosted pill at the foot of the frame, the same
                                // size as every other message (2026-12-01) — it was a card
                                // with a title, a line and a bar, much bigger than the rest.
                                className="absolute inset-x-0 bottom-8 z-20 flex justify-center px-12"
                            >
                                <div
                                    className="rz-frost rad-12 flex flex-col items-center"
                                    style={{ padding: `${rem(5)} ${rem(10)}`, maxWidth: "85%" }}
                                >
                                <p className="text-center fz-12 leading-snug font-medium text-white">
                                    {/* Nothing measured yet — say so, rather
                                        than letting the fallback accuse a room
                                        nobody has looked at of being dark. */}
                                    {lightVerdict === null
                                        ? t('faceLoading')
                                        : lightVerdict === 'ok'
                                          ? t('faceHold')
                                          : lightMessage(lightVerdict)}
                                </p>
                                {/*
                              The hold, drawn. Only while the light is actually
                              good — a bar sitting at zero under "find brighter
                              light" reads as a stalled loader, which is the one
                              thing this state is not.
                            */}
                                <div
                                    className="w-full overflow-hidden rounded-full bg-white/25"
                                    style={{ marginTop: rem(4), height: rem(2) }}
                                >
                                    <div
                                        className="h-full rounded-full bg-white transition-[width] duration-150 ease-linear"
                                        style={{
                                            width: `${(lightVerdict === 'ok' ? lightProgress : 0) * 100}%`,
                                        }}
                                    />
                                </div>
                                </div>
                            </div>
                        )}
                    </>
                )}

                {/* Standby — the same mark the verdicts use, in white.
                    It was three bouncing dots, which say "loading" and nothing
                    about what; the glyph says the camera is coming, which is
                    what somebody staring at a permission prompt wants to know.
                    See VerdictMark. */}
                {/* ⚠️ Stays up over the LIVE camera, not just before it.
            It was hidden the moment the stream arrived, which threw away the
            ⚠️ OFF the moment the camera is live, and that is a correctness rule
            rather than a preference.

            It was left up over the stream as a distance guide. AWS then timed
            out — "client timed out waiting for face to match oval" — because
            the oval it measures against is hidden in this design, so a bright
            glyph in the middle of the frame became the most prominent thing in
            the exact place the face has to go. Nothing accurate to aim at, and
            something misleading to aim at instead.

            It belongs to the WAIT for a camera, and ends when the camera
            arrives. */}
                {(phase === 'preparing' || (phase === 'ready' && !streamLive)) &&
                    !mustRotate &&
                    // Hidden once the light prompt has a live stream, for the
                    // same reason as the rotate one: the glyph belongs to the
                    // WAIT for a camera, and there is a camera. It deliberately
                    // stays up over the gate's BLACK frame, which is exactly
                    // that wait.
                    !(lightGateOpen && probeLive) &&
                    // ⚠️ Hidden for BOTH of the hand-off's own early phases, and they are
                    // not the same thing as this screen's `preparing`.
                    //
                    //   preparing  the panel is building the offer and gathering ICE,
                    //              and says so in the middle of the frame
                    //   waiting    the QR is up and nobody has scanned it yet
                    //
                    // In both, the frame belongs to the hand-off: something is being read
                    // or pointed at, and a glowing glyph over it is the one place this
                    // animation actively gets in the way.
                    //
                    // It comes back for `connecting` and `live` — by then the code has
                    // been read and the frame is waiting on a camera again, which is
                    // exactly what the mark is for.
                    handoffPhase !== 'waiting' &&
                    handoffPhase !== 'preparing' && (
                        /*
                         * ⚠️ `verdict-layer` — the standby mark has to OUTRANK the SDK's
                         * own chrome, which carries z-indexes inside the widget. Without it
                         * the mark renders correctly and invisibly underneath AWS's
                         * connecting screen, which looks exactly like the mark never
                         * mounting. The verdict learned this the hard way; this is the same
                         * lesson one state earlier.
                         */
                        /*
                         * ⚠️ OPAQUE. It used to be the glyph alone over whatever
                         * was beneath — and beneath, during `ready && !streamLive`,
                         * is AWS's camera before it has sized itself: a small,
                         * off-centre, wrongly-zoomed picture in the corner of
                         * the frame (reported 2026-10-05). Nothing under this
                         * cover is ever worth seeing, so it hides all of it.
                         *
                         * With a hand-over still from the light check, that
                         * still IS the cover — see `handoverStill`.
                         */
                        <span className="verdict-layer pointer-events-none absolute inset-0 bg-black">
                            {handoffLive ? (
                                // Over a hand-off the phone never stops filming: the cover is
                                // the LIVE picture, not a frozen one (2026-11-24).
                                <LiveCover mirror={probeMirror} source={relayPreview} blur={12} />
                            ) : handedLive ? (
                                // The light check's camera, handed to AWS and still open: shown LIVE
                                // while the session is fetched (2026-11-24) — the still froze ~1 s.
                                <LiveCover mirror={probeMirror} source={handedOverPreview} />
                            ) : handoverStill ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                    src={handoverStill}
                                    alt=""
                                    aria-hidden
                                    className="h-full w-full object-cover"
                                    style={probeMirror ? { transform: 'scaleX(-1)' } : undefined}
                                />
                            ) : // No standby glyph (2026-12-01): the Face ID mark with its rings
                            // is gone — the mesh is the only animation, once there is a face.
                            null}
                        </span>
                    )}

                {/* Once the stream ends the camera is gone and the verdict owns
                    the frame — the still, the scan over it, then red or green.
                    Rendered ABOVE the camera in the tree so the swap is one
                    element appearing rather than two states racing. */}
                {(phase === 'checking' || phase === 'passed' || phase === 'failed') && (
                    <LivenessVerdict
                        phase={phase}
                        snapshot={snapshot}
                        plainSnapshot={plainSnapshot}
                        onRetry={() => {
                            // Back to the camera on the same challenge. The
                            // still and the reason go first: leaving either up
                            // would show the last failure over the new attempt.
                            setSnapshot(null);
                            setStreamLive(false);
                            setPhase('preparing');
                            rearmLightGate();
                            setAttempt((n) => n + 1);
                        }}
                    />
                )}

                {/*
                  Could not RUN — no ring, no verdict, no accusation.

                  Plain dark panel and a retry. This is where a blocked camera,
                  a missing device, a sub-15fps camera and a refused session all
                  land, and none of them looked at anybody's face. The red ring
                  above stays for the one case that did.
                */}
                {phase === 'unavailable' && (
                    <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/85 px-24">
                        <p className="max-w-300 text-center fz-14 leading-normal font-medium text-white">
                            {notice ?? t('faceSetupFailed')}
                        </p>
                        <button
                            type="button"
                            onClick={() => {
                                setNotice(null);
                                setSnapshot(null);
                                setStreamLive(false);
                                setPhase('preparing');
                                rearmLightGate();
                                setAttempt((n) => n + 1);
                            }}
                            title={t('deviceRetry')}
                            aria-label={t('deviceRetry')}
                            className="flex h-40 w-40 items-center justify-center rad-12 border border-white/40 text-white transition-colors hover:border-white"
                            style={{ marginTop: rem(16) }}
                        >
                            <Icon name="kyc/retry" size={20} mask />
                        </button>
                    </div>
                )}

                {/* The same brackets the single-frame capture uses, so the two
                    face frames read as one screen rather than two.

                    Only while the camera is live: once the verdict takes the
                    frame it carries its own ring, and two coloured outlines at
                    once would be saying the same thing twice.

                    `z-2` because the mesh canvas inside the widget sits at z-1
                    and would otherwise paint over them. */}
                {(phase === 'preparing' || phase === 'ready') && (
                    <CornerBrackets color="#FFEB00" inset={22} className="z-2" />
                )}

                {/* ⚠️ STAYS MOUNTED THROUGH `checking`, and that is not tidiness.
                    `checking` now begins when the CAMERA stops, which is five
                    to ten seconds before AWS finishes uploading and analysing.
                    Unmounting the detector at that moment tears down the
                    upload: `onAnalysisComplete` never fires, and the sign-in
                    waits on a result that is never coming.

                    The verdict is rendered after this in the tree and covers it
                    completely, so nothing of the SDK's own verifying screen
                    shows through. It unmounts at `passed`/`failed`, by which
                    point the analysis has returned. */}
                {(phase === 'ready' || phase === 'checking') && session && (
                    <LivenessCamera
                        sessionId={session.sessionId}
                        region={session.region}
                        credentialProvider={credentialProvider}
                        onAnalysisComplete={handleComplete}
                        onCameraLive={() => setStreamLive(true)}
                        onFrameQuality={setLiveQuality}
                        /*
                         * Take the frame the moment the camera goes, not when
                         * the analysis returns.
                         *
                         * Those are five to ten seconds apart — AWS uploads the
                         * recording and processes it — and the SDK fills that
                         * gap with its own dark verifying screen. The checking
                         * state was therefore invisible in practice: black for
                         * ten seconds, then half a second of glass as the
                         * result landed.
                         *
                         * `handleComplete` still does the real work; this only
                         * moves the SCREEN forward. `snapshot` may still be
                         * null for a moment — LivenessVerdict renders the glass
                         * over black in that case, which is the point.
                         */
                        onFaceLost={() => {
                            // The face left after it had matched: a fresh attempt —
                            // nothing was captured or sent — and a word on why.
                            setSnapshot(null);
                            setStreamLive(false);
                            setPhase('preparing');
                            setAttempt((n) => n + 1);
                            setFaceLostNotice(true);
                        }}
                        onStreamStopped={(raw) => {
                            /*
                             * The camera is dead as of this instant. Move to
                             * `checking` NOW, with the raw frame behind it.
                             *
                             * ⚠️ This is the fix for a black frame with a
                             * wireframe hanging in it. `onStreamEnded` below
                             * cannot do this job: it waits for `processFrame`,
                             * and for that beat the preview is black while the
                             * overlays drawn over it are still drawn.
                             *
                             * The processed still replaces this one a moment
                             * later and the swap is invisible — same
                             * photograph, better exposed.
                             */
                            if (raw) {
                                setSnapshot(raw);
                                setPlainSnapshot(raw);
                            }
                            setPhase('checking');
                        }}
                        onStreamEnded={(capture) => {
                            /*
                             * The still FIRST, then the phase.
                             *
                             * Both in one React batch, so there is no frame in
                             * which `checking` is true and the snapshot is
                             * null — that gap is precisely how the glass ended
                             * up rendering over black for the whole five to
                             * ten seconds of the analysis.
                             *
                             * `capture` may still be null if no usable frame
                             * was ever kept; the verdict handles that, and it
                             * is the honest picture of a failed grab.
                             */
                            if (capture) {
                                setSnapshot(capture.display ?? capture.stored);
                                setPlainSnapshot(capture.stored);
                            }
                            setPhase('checking');
                        }}
                        onError={(err) => {
                            // `state` is only a category — RUNTIME_ERROR covers
                            // everything unclassified — so log the whole object
                            // for the cause. The screen now names the state too,
                            // but the object is what says why.
                            console.error('[liveness] detector error', err);

                            // ⚠️ NEVER `failed`. Everything that reaches here is
                            // the camera, not the face: a blocked permission, no
                            // device, a device that cannot sustain 15fps
                            // (CAMERA_FRAMERATE_ERROR), a detector that threw.
                            // Not one of them compared anybody to anything, and
                            // painting the frame red for them tells the user
                            // their face was rejected when their camera never
                            // opened.
                            const state = (err as { state?: string } | null)?.state ?? '';

                            // ⚠️ CAMERA_FRAMERATE_ERROR has two very different
                            // causes and the message cannot tell them apart:
                            //
                            //   - the camera in use genuinely reports under
                            //     15fps in `getSettings()`, which AWS refuses
                            //     (machine.mjs), or
                            //   - a relayed hand-off track is being used and the
                            //     shim that teaches it to describe itself was
                            //     not applied.
                            //
                            // One is a device limit the user must route around;
                            // the other is our bug. Guessing between them has
                            // already cost two rounds, so the next occurrence
                            // says which. No image, no identifiers — the shim
                            // flag and what the devices claim.
                            if (/FRAMERATE/i.test(state)) {
                                void (async () => {
                                    const devices = await navigator.mediaDevices
                                        .enumerateDevices()
                                        .catch(() => []);
                                    console.warn('[liveness] framerate refusal', {
                                        handoffShimInstalled: isShimInstalled(),
                                        videoInputs: devices
                                            .filter((d) => d.kind === 'videoinput')
                                            .map((d) => d.label || '(unlabelled)'),
                                    });
                                })();
                            }
                            // ⚠️ Say WHICH failure, the same way the session and
                            // verify paths above already do.
                            //
                            // Only ACCESS was ever named here; every other state
                            // — framerate, timeout, server, a detector that
                            // threw — showed the same "Could not start the face
                            // check", and the one string that identified it went
                            // to the console and nowhere else. On a tablet with
                            // no console attached that is unreportable: the
                            // administrator sees a black panel and a retry that
                            // fails identically, and so does whoever they tell.
                            //
                            // Framerate gets its own line because it is the one
                            // the user can route around unaided — the hand-off
                            // borrows a phone camera that can hold 15fps. Any
                            // state we have no wording for still carries its
                            // code, so the next screenshot names itself.
                            setNotice(
                                /ACCESS|PERMISSION|DENIED/i.test(state)
                                    ? t('faceCameraBlocked')
                                    : /FRAMERATE/i.test(state)
                                      ? // A computer uses only the phone: never "try another device".
                                        isHandheldDevice()
                                          ? t('faceCameraFramerate')
                                          : t('faceCameraFramerateHandoff')
                                      : // Backstop only — the guard above should
                                        // mean we never mount the detector in
                                        // landscape. Kept because the SDK's own
                                        // test is the authority, and if the two
                                        // ever disagree this must still say
                                        // something a person can act on.
                                        /LANDSCAPE/i.test(state)
                                        ? t('faceRotateBody')
                                        : state
                                          ? t('faceSetupFailedCode', { code: state })
                                          : t('faceSetupFailed'),
                            );
                            setPhase('unavailable');
                        }}
                    />
                )}

                {/*
                  The light or the focus went WHILE the check was running.

                  ⚠️ A WARNING, NOT A GATE — and the distinction is the whole
                  design. AWS owns the stream once the detector is mounted:
                  there is no way to pause its oval countdown, and refusing the
                  result afterwards would throw away a liveness that may well
                  have passed and cost the person an attempt for a lamp. So this
                  does the one useful thing left — says what changed, while
                  there are still seconds in which to fix it.
                *
                  What enforces it is the frame RANKING in `LivenessCamera`:
                  a frame that fails this gate never displaces one that passed,
                  so the still that ends up on the identity record is the lit,
                  focused one if any such frame went past at all.

                  Deliberately a strip rather than the full-cover panel the
                  pre-flight gate uses. Covering the camera here would hide the
                  oval the person is being asked to fill, which is the one thing
                  they must be able to see, and AWS's own hints live in the
                  middle of the frame.
                */}
                {/* After a lost face: why the check started again (2026-12-01). */}
                {/* Not on the computer over a hand-off: the phone is where they look. */}
                {faceLostNotice && !handoffLive && (
                    <div
                        role="status"
                        aria-live="polite"
                        className="absolute inset-x-0 z-30 flex justify-center px-12"
                        style={{ bottom: rem(8) }}
                    >
                        <span
                            className="rz-frost rz-pill rad-12 text-center fz-12 leading-snug font-medium text-white"
                            style={{ padding: `${rem(5)} ${rem(10)}` }}
                        >
                            {t('faceKeepInFrame')}
                        </span>
                    </div>
                )}

                {showLiveWarning && !handoffLive && (
                    <div
                        role="status"
                        aria-live="polite"
                        className="absolute inset-x-0 z-30 flex justify-center px-12"
                        style={{ bottom: rem(8) }}
                    >
                        {/* Shaped like AWS's own hint — same dark pill, same
                            14/medium, same foot of the frame — because it
                            replaces it rather than joining it. A second style
                            here would read as a second kind of message. */}
                        <span
                            className="rz-frost rz-pill rad-12 text-center fz-12 leading-snug font-medium text-white"
                            style={{ padding: `${rem(5)} ${rem(10)}` }}
                        >
                            {lightMessage(liveQuality)}
                        </span>
                    </div>
                )}
            </div>

            {/*
              The phone-camera hand-off. Mounted OUTSIDE the frame so its
              caption is not clipped by the frame's `overflow-hidden`; the QR
              overlay is portalled back in via `frameRef`.

              `onLive` bumps `attempt`, which is the retry trigger — a new AWS
              session and a fresh <LivenessCamera>. That remount is what calls
              getUserMedia again and so picks up the shimmed stream. The widget
              acquires its camera internally and cannot be handed one, so a
              remount is the only way in; without this the QR would connect and
              the frame would stay dead.
            */}
            <CameraHandoffPanel
                frameRef={frameRef}
                facing="user"
                // Passed: the step is over. When the phone then closes its page the
                // hand-off ends, and a new QR must NOT open in the frame while the
                // screen moves on — it flashed up before the next step (2026-12-01).
                armed={phase !== 'passed'}
                // Live video is wanted only while the camera is actually
                // running. From `checking` onward AWS already has what it will
                // judge, so the phone freezes on the captured frame rather than
                // filming somebody waiting for a verdict — and goes live again
                // if the check re-arms for another attempt.
                cameraLive={phase === 'preparing' || phase === 'ready'}
                // The phone draws the check as it goes (2026-11-24): checking, then green or red.
                stage={
                    phase === 'checking' || phase === 'passed' || phase === 'failed' || phase === 'unavailable'
                        ? phase
                        : 'live'
                }
                onPhoneRetry={() => {
                    // Retry pressed on the phone: the same as the button here.
                    if (phase !== 'failed' && phase !== 'unavailable') return;
                    setNotice(null);
                    setSnapshot(null);
                    setStreamLive(false);
                    setPhase('preparing');
                    rearmLightGate();
                    setAttempt((n) => n + 1);
                }}
                onPhaseChange={setHandoffPhase}
                onLive={() => {
                    // A phone took over the frame: the light check's last frame
                    // is not this camera's, and must not bridge to it.
                    setHandoverStill(null);
                    setSnapshot(null);
                    setStreamLive(false);
                    setPhase('preparing');
                    setAttempt((n) => n + 1);
                }}
            />

            {/* Nothing is written under the frame.

                A reason used to print here when the backend named one. It is
                gone by request: the ring and the retry carry the outcome, and a
                line of red text appearing under a screen that has just gone
                green reads as a failure even when it is not.

                The reason is NOT discarded — `error` still holds it and it is
                logged at the point of failure, so a support call can still be
                answered. It is simply not on the screen. */}
        </main>
    );
}
