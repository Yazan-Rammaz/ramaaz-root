'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import Image from 'next/image';
import { motion } from 'motion/react';
import { useVerification } from '@/features/kyc/context/VerificationContext';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { useCamera } from '@/features/kyc/hooks/useCamera';
import { createKycService } from '@/features/kyc/services';
import { verifyBackMatchesFront } from '@/features/kyc/services/backSideVerifier';
import { useFrameValidation } from '@/features/kyc/hooks/useFrameValidation';
import { useFaceLandmarker } from '@/features/kyc/hooks/useFaceLandmarker';
import { useDocumentScanner } from '@/features/kyc/hooks/useDocumentScanner';
import type { IDDocument } from '@/features/kyc/types/verification';
import type { MissingField } from '@/features/kyc/services/kycService.interface';
import liveDetectIdSvg from '@/features/kyc/assets/live-detect-id.svg';
import idFrontSvg from '@/features/kyc/assets/id-front.svg';
import idBackSvg from '@/features/kyc/assets/id-back.svg';
import shieldSvg from '@/features/kyc/assets/shield.svg';
import ExitConfirmDialog from '../ExitConfirmDialog';
import { FlexSpace } from '@/components/ui/FlexSpace';
import { Icon } from '@/components/ui/Icon';
import { CameraHandoffPanel } from '@/features/kyc/handoff/CameraHandoffPanel';
import { DocFocus } from '@/features/kyc/components/DocFocus';
import { uprightCard } from '@/features/kyc/services/uprightCard';
import { ScanOverlay } from '@/features/kyc/handoff/HandoffQr';
import { byQuadrant, useDocumentConfidence, useSteadyQuad } from '@/features/kyc/hooks/useDocumentConfidence';
import type { ScannerCorners } from '@/features/kyc/hooks/useDocumentScanner';
import { relayPreview } from '@/features/kyc/handoff/cameraShim';
import { idConfig, kycConfig } from '@/features/kyc/config/kycConfig';
import { FaceProgressBar } from '../FaceProgressBar';

/** Held this long, locked on and still, and it is taken (2026-12-02: two seconds). */
const HOLD_MS = 2000;
/** After HOLD_MS, how long the capture waits for a still frame before taking it anyway. */
const STILL_WAIT_MS = 1500;
/** After a capture: how long the brackets take back to the frame's corners before they may close in again. */
const RELEASE_BACK_MS = 1200;
/** A lapse shorter than this (tremor, one missed detection) does not restart the hold. */
const HOLD_GRACE_MS = 800;
/** How long "locked on" survives a missed or borderline frame before the brackets let go. */
const LOCK_RELEASE_MS = 1000;

/** `on`, but staying true until it has been false for `graceMs`. */
function useLatched(on: boolean, graceMs: number): boolean {
    const [latched, setLatched] = useState(on);
    useEffect(() => {
        if (on) {
            setLatched(true);
            return;
        }
        const timer = setTimeout(() => setLatched(false), graceMs);
        return () => clearTimeout(timer);
    }, [on, graceMs]);
    return latched;
}

type PollState = 'idle' | 'aligning' | 'capturing' | 'processing' | 'success' | 'done';

/** Shoelace formula — signed area of an arbitrary quad from ScannerCorners. */
function getQuadArea(c: {
    topLeft: { x: number; y: number };
    topRight: { x: number; y: number };
    bottomRight: { x: number; y: number };
    bottomLeft: { x: number; y: number };
}): number {
    const pts = [c.topLeft, c.topRight, c.bottomRight, c.bottomLeft];
    let area = 0;
    for (let i = 0; i < 4; i++) {
        const j = (i + 1) % 4;
        area += pts[i].x * pts[j].y;
        area -= pts[j].x * pts[i].y;
    }
    return Math.abs(area) / 2;
}

// Compares two base64 images by shrinking them to 32x32 and calculating Mean Absolute Pixel Difference.
const areImagesTooSimilar = async (base1: string, base2: string): Promise<boolean> => {
    return new Promise((resolve) => {
        if (typeof document === 'undefined' || typeof window === 'undefined') {
            resolve(false);
            return;
        }

        const i1 = new window.Image();
        const i2 = new window.Image();
        let loaded = 0;

        const finish = () => {
            loaded++;
            if (loaded !== 2) return;

            const c1 = document.createElement('canvas');
            const c2 = document.createElement('canvas');
            c1.width = 32;
            c1.height = 32;
            c2.width = 32;
            c2.height = 32;

            const ctx1 = c1.getContext('2d');
            const ctx2 = c2.getContext('2d');
            if (!ctx1 || !ctx2) {
                resolve(false);
                return;
            }

            ctx1.drawImage(i1, 0, 0, 32, 32);
            ctx2.drawImage(i2, 0, 0, 32, 32);

            const d1 = ctx1.getImageData(0, 0, 32, 32).data;
            const d2 = ctx2.getImageData(0, 0, 32, 32).data;

            let diff = 0;
            // Compare RGB channels
            for (let i = 0; i < d1.length; i += 4) {
                diff +=
                    Math.abs(d1[i] - d2[i]) +
                    Math.abs(d1[i + 1] - d2[i + 1]) +
                    Math.abs(d1[i + 2] - d2[i + 2]);
            }

            const avgDiff = diff / (32 * 32 * 3); // Range: 0 to 255
            // If average pixel difference is less than 20, they are practically the same image
            resolve(avgDiff < 20);
        };

        i1.onload = finish;
        i2.onload = finish;
        i1.onerror = () => resolve(false);
        i2.onerror = () => resolve(false);
        i1.src = base1;
        i2.src = base2;
    });
};

// On back side, a tiny printed portrait can exist on some IDs (e.g. Syrian ID).
// We only block capture when the detected face is large enough to indicate that
// the user is likely still showing the FRONT side.
const BACK_SIDE_FACE_BLOCK_MIN_AREA_RATIO = 0.08;

/**
 * The corners' move onto the card and back (2026-12-01) — the soft focus round the
 * card (DocFocus) moves and fades on the same curve, for the same time, so the
 * two read as one motion.
 */
/** How far inside the frame every corner of the ID must be before the capture (share of the frame). */
const CORNER_MARGIN = 0.015;

/** How far a corner must move (share of the frame) before the brackets and blur follow it. */
const STEADY_SHARE = 0.025;

const BRACKET_TRANSITION =
    'top 1s cubic-bezier(0.22, 1, 0.36, 1), left 1s cubic-bezier(0.22, 1, 0.36, 1), border-color 0.6s ease';

export default function IDCaptureScreen() {
    const t = useTranslations('auth');
    const { goTo, setIdDocument, markCompleted } = useVerification();
    const router = useRouter();
    const {
        videoRef,
        canvasRef,
        isActive,
        error: cameraError,
        errorKind: cameraErrorKind,
        startCamera,
        stopCamera,
        shouldMirror,
        captureFrame,
    } = useCamera({ facingMode: 'environment' });

    const [pollState, setPollState] = useState<PollState>('idle');
    const [activeSide, setActiveSide] = useState<'front' | 'back'>('front');
    // The phone's raw video during a hand-off (see the viewfinder).
    const [rawPreview, setRawPreview] = useState<MediaStream | null>(null);
    useEffect(() => {
        let current: string | null = null;
        const look = () => {
            const next = relayPreview();
            const id = next?.getVideoTracks()[0]?.id ?? null;
            if (id !== current) {
                current = id;
                setRawPreview(next);
            }
        };
        look();
        const t = window.setInterval(look, 500);
        return () => window.clearInterval(t);
    }, []);
    const [frontImageData, setFrontImageData] = useState<string | null>(null);
    const [backImageData, setBackImageData] = useState<string | null>(null);
    const [frontPartial, setFrontPartial] = useState<Partial<IDDocument> | null>(null);
    const [statusText, setStatusText] = useState('Press the button below to start camera');
    const [captureHint, setCaptureHint] = useState<string | null>(null);
    const [showExitDialog, setShowExitDialog] = useState(false);
    const [isPassport, setIsPassport] = useState(false);
    /** The phone's picture over a hand-off — what the soft focus copies (DocFocus). */
    const rawVideoRef = useRef<HTMLVideoElement | null>(null);
    const [isVerifying, setIsVerifying] = useState(false);
    const [debugPreview, setDebugPreview] = useState<string | null>(null);

    const {
        isReady,
        isDetecting,
        isStable,
        corners: docCorners,
        rawCorners,
        overlay: scannerOverlay,
        capture: captureDocument,
    } = useDocumentScanner(videoRef, {
        enabled: !isVerifying,
        processEveryNFrames: kycConfig.id.openCV.processEveryNFrames,
        maxProcessingWidth: kycConfig.id.openCV.maxProcessingWidth,
        minAreaRatio: kycConfig.id.openCV.minAreaRatio,
        maxOutputWidth: kycConfig.id.openCV.maxOutputWidth,
        smoothingAlpha: kycConfig.id.openCV.smoothingAlpha,
        // The back side can be sparse (a little text / a barcode), so it uses a
        // lower content bar than the photo-rich front to avoid false rejects.
        minInteriorDensity:
            activeSide === 'back'
                ? kycConfig.id.openCV.minInteriorDensityBack
                : kycConfig.id.openCV.minInteriorDensityFront,
    });

    /*
      ── Detection, derived ───────────────────────────────────────────────────
      Declared HIGH, immediately under the scanner they read from, because both
      the status-line effect below and the auto-capture effect further down
      depend on `isLockedOn`. A `const` referenced in an effect's dependency
      array is evaluated during RENDER, so if these sat lower in the component
      the array would touch them before their initialiser ran and throw on the
      temporal dead zone — a crash, not a warning.
    */
    const isCardDetected = !!docCorners;
    /*
     * Sure it is THE document, not just a rectangle (2026-12-01): its shape, held
     * for a moment. The brackets, the soft focus round the card and the capture
     * all wait on this — see useDocumentConfidence.
     */
    const docConfident = useDocumentConfidence(docCorners, scannerOverlay?.width, scannerOverlay?.height);
    const cardFillRatio =
        docCorners && scannerOverlay
            ? getQuadArea(docCorners) / (scannerOverlay.width * scannerOverlay.height)
            : 0;
    const isCardCloseEnough = cardFillRatio >= kycConfig.id.cardGeometry.minFillRatio;

    /*
      ── Is the thing in frame the ID, or just the nearest rectangle? ──────────
      OpenCV returns a clean quad for anything with four corners — a book, a
      laptop lid, a sheet of paper at the edge of the picture. Treating every
      one of those as "the card" is what made the brackets skitter around the
      frame chasing the furniture.

      The signal that separates the document the user is OFFERING from the ones
      merely lying in shot is where it is: they hold it up in the MIDDLE, over
      the guide. So the quad's centroid is measured against the frame's centre,
      normalised to the frame's half-size on each axis, and the WORSE axis is
      the one tested — a card centred top-to-bottom but shoved to one side is
      still not being presented.
    */
    const cardCenterOffset =
        docCorners && scannerOverlay
            ? (() => {
                  const cx =
                      (docCorners.topLeft.x +
                          docCorners.topRight.x +
                          docCorners.bottomLeft.x +
                          docCorners.bottomRight.x) /
                      4;
                  const cy =
                      (docCorners.topLeft.y +
                          docCorners.topRight.y +
                          docCorners.bottomLeft.y +
                          docCorners.bottomRight.y) /
                      4;
                  const halfW = scannerOverlay.width / 2;
                  const halfH = scannerOverlay.height / 2;
                  if (halfW <= 0 || halfH <= 0) return 1;
                  return Math.max(Math.abs(cx - halfW) / halfW, Math.abs(cy - halfH) / halfH);
              })()
            : 1;
    const isCardCentered = cardCenterOffset <= kycConfig.id.cardGeometry.maxCenterOffset;

    /*
      LOCK-ON — the single gate for "we believe this is the ID, and we are about
      to photograph it". The brackets, the auto-capture and the status line all
      read this and nothing else, so what the user SEES and what the screen DOES
      can never disagree: if the brackets have not snapped onto the card, no
      capture is being counted down, and nothing claims a card was found.

      Stability is deliberately NOT part of it. The brackets should land the
      moment the card is recognised — that is the feedback that tells the user
      to hold still — and the two-second hold is measured after they land.
    */
    /*
     * All four corners well inside the picture — not at, or past, its edge
     * (2026-12-01). A card with a corner cut off by the frame was still captured;
     * now the capture (and its hold-still count) waits until every corner has
     * CORNER_MARGIN of the frame between it and the edge.
     */
    const cornersWellInside =
        !!docCorners &&
        !!scannerOverlay &&
        [docCorners.topLeft, docCorners.topRight, docCorners.bottomRight, docCorners.bottomLeft].every(
            (p) =>
                p.x >= scannerOverlay.width * CORNER_MARGIN &&
                p.y >= scannerOverlay.height * CORNER_MARGIN &&
                p.x <= scannerOverlay.width * (1 - CORNER_MARGIN) &&
                p.y <= scannerOverlay.height * (1 - CORNER_MARGIN),
        );
    const isLockedOn = isCardDetected && docConfident && cornersWellInside && isCardCloseEnough && isCardCentered;
    // The countdown below reads these through a short grace: one frame of
    // tremor (or a missed detection) no longer starts the hold from zero.
    /*
     * ONE "locked on" for everything the person sees and for the capture
     * (2026-12-02). The brackets used to close on a looser test (a document, all
     * corners in) than the capture's (also centred, close, well inside) — so they
     * landed on the card and then nothing happened, for no reason anyone could
     * see. And with every test read fresh each frame, a card on the edge of a
     * threshold flipped in and out: the brackets jumped on and off the card.
     *
     * Now the brackets close when the CAPTURE is ready, and hold on through a
     * brief miss (LOCK_RELEASE_MS) instead of letting go — so closing in means
     * "this is it", and holding still for HOLD_MS takes it.
     */
    const locked = useLatched(isLockedOn, LOCK_RELEASE_MS);
    const holdingSteady = useLatched(locked && isStable, HOLD_GRACE_MS);
    const isLockedOnRef = useRef(locked);
    useEffect(() => {
        isLockedOnRef.current = locked;
    }, [locked]);
    /** Read by the capture timer — see the capture effect. */
    const isStableRef = useRef(isStable);
    useEffect(() => {
        isStableRef.current = isStable;
    }, [isStable]);

    /** Maps backend rejection codes/reasons to user-facing guidance. */
    function codeToHint(
        code: string | null | undefined,
        reason: string | null | undefined,
        message?: string | null,
        missingFields?: MissingField[],
    ): string | null {
        // A named gap beats any generic text: "we couldn't read your full name"
        // tells the user what to move. Translated, unlike the server `message`.
        if (code === 'MISSING_CRITICAL_DATA' && missingFields?.length) {
            if (missingFields.includes('firstName') || missingFields.includes('lastName'))
                return t('idMissingName');
            return t(missingFields.includes('birthday') ? 'idMissingBirthday' : 'idMissingDocumentNumber');
        }
        // By CODE, in the person's language (2026-11-25): the Worker's `message` is
        // English, and was shown as-is in Arabic and Turkish. It is the fallback only
        // for a code this screen does not know yet.
        switch (code ?? reason) {
            case 'INVALID_ID_TYPE':
            case 'invalid_id_type':
                return t('idHintUnsupported');
            case 'MISSING_CRITICAL_DATA':
            case 'insufficient_fields':
            case 'NO_TEXT_DETECTED':
            case 'no_text_detected':
                return t('idHintUnreadable');
            case 'WRONG_SIDE':
            case 'wrong_side':
                return activeSide === 'back' ? t('idHintFrontAgain') : t('idHintBackFirst');
            case 'SPOOFING_DETECTED':
            case 'spoofing_detected':
                return t('idHintSpoofing');
            case 'BACK_FACE_MISMATCH':
                return t('idHintBackDifferent');
            case 'BACK_PHOTO_UNCLEAR':
                return t('idHintBackPhotoUnclear');
            default:
                return message ?? null;
        }
    }

    const kycServiceRef = useRef(createKycService());
    const sessionHintRef = useRef(`session_${Date.now()}`);
    const viewfinderRef = React.useRef<HTMLDivElement>(null);
    /*
     * The ID's place on screen at the moment of capture (2026-12-02): the captured
     * card starts there — its size, its tilt — and scales up, levelling out, to sit
     * flat and centred in the frame. Read through a ref: the capture callback runs
     * once, the corners change every frame.
     */
    const quadRef = useRef<{ corners: ScannerCorners | null; width: number; height: number }>({
        corners: null,
        width: 1,
        height: 1,
    });
    const [cardFrom, setCardFrom] = useState({ x: 0, y: 0, scale: 0.94, rotate: 0 });
    const frontImageRef = useRef<string | null>(null);
    const frontPartialRef = useRef<Partial<IDDocument> | null>(null);
    const idFaceImageRef = useRef<string | undefined>(undefined);
    // 3.5 seconds lock when switching to back side
    const flipLockoutRef = useRef(false);
    /*
     * From the capture until the brackets are back at the frame's corners
     * (2026-12-02). Whatever the result — taken, refused, failed — they let go of
     * the card and the blur clears; only then may they close in again. Without it
     * a card still in front of the camera kept them, and the blur, where the
     * capture left them.
     */
    const [releasing, setReleasing] = useState(false);
    const [flipLockout, setFlipLockout] = useState(false);
    const isArmedRef = useRef(true);
    /*
     * Bumped when a lock lifts by itself (2026-11-24). The locks are refs, and the
     * auto-capture only re-checks when its dependencies change — so a lock that
     * lifted while the card sat still, green, waited for the card to move: the back
     * side lagged, or needed taking out of the frame and back. This re-runs it.
     */
    const [unlockTick, setUnlockTick] = useState(0);

    // ── Local frame validation ────────────────────────────────────────────────
    // Runs 5 Canvas-API checks on every frame (brightness, glare, sharpness,
    // stability, card detection) before we spend an AWS call.
    // Active only while the camera is on and we're in the 'aligning' state.
    const validationActive = isActive && pollState === 'aligning';
    const { checkResult, stableDuration, readyToCapture } = useFrameValidation(
        videoRef,
        validationActive,
        // The hold bar fills over the same time the capture waits (HOLD_MS).
        { stabilityMs: HOLD_MS },
    );

    // ── Face-on-front passive hint ────────────────────────────────────────────
    // Front of any ID has the user's photo. Use the existing MediaPipe
    // landmarker on the rear camera; if no face is seen for ≥3 s while the
    // user is on the FRONT side, suggest they flip the card.
    // This is a *hint only* — it does NOT gate the AWS call. Passports show
    // their photo on the front so this is safe.
    const { detect: detectFace, isReady: faceLandmarkerReady } = useFaceLandmarker();
    const noFaceSinceRef = useRef<number | null>(null);
    const [showFlipHint, setShowFlipHint] = useState(false);
    // Back-side face guard: when the user shows the front during back polling,
    // block AWS calls to prevent overwriting frontImageRef/frontPartialRef.
    const blockBackCaptureRef = useRef(false);

    useEffect(() => {
        if (pollState !== 'aligning' || !faceLandmarkerReady || !isActive) {
            noFaceSinceRef.current = null;
            setShowFlipHint(false);
            blockBackCaptureRef.current = false;
            return;
        }
        const interval = setInterval(() => {
            const video = videoRef.current;
            if (!video) return;
            const result = detectFace(video);
            const hasFace = (result?.faceLandmarks?.length ?? 0) > 0;
            const firstFaceMesh = result?.faceLandmarks?.[0] ?? null;

            let isLargeFaceOnFrame = false;
            if (firstFaceMesh && firstFaceMesh.length > 0) {
                let minX = 1;
                let maxX = 0;
                let minY = 1;
                let maxY = 0;

                for (const p of firstFaceMesh) {
                    if (p.x < minX) minX = p.x;
                    if (p.x > maxX) maxX = p.x;
                    if (p.y < minY) minY = p.y;
                    if (p.y > maxY) maxY = p.y;
                }

                const faceBoxAreaRatio = Math.max(0, maxX - minX) * Math.max(0, maxY - minY);
                isLargeFaceOnFrame = faceBoxAreaRatio >= BACK_SIDE_FACE_BLOCK_MIN_AREA_RATIO;
            }

            if (activeSide === 'front') {
                // On front side: hint the user to flip if no face seen for 3 s.
                if (hasFace) {
                    noFaceSinceRef.current = null;
                    setShowFlipHint(false);
                } else if (noFaceSinceRef.current === null) {
                    noFaceSinceRef.current = performance.now();
                } else if (performance.now() - noFaceSinceRef.current >= 3000) {
                    setShowFlipHint(true);
                }
                blockBackCaptureRef.current = false;
            } else {
                // On back side: only block when the detected face is large.
                // Small printed portraits on the back should not be rejected.
                noFaceSinceRef.current = null;
                setShowFlipHint(false);
                if (hasFace && isLargeFaceOnFrame) {
                    blockBackCaptureRef.current = true;
                    setCaptureHint(t('idHintFrontAgain'));
                } else {
                    blockBackCaptureRef.current = false;
                    setCaptureHint((prev) =>
                        prev === t('idHintFrontAgain')
                            ? null
                            : prev,
                    );
                }
            }
        }, 300);
        return () => clearInterval(interval);
    }, [activeSide, pollState, faceLandmarkerReady, isActive, detectFace, videoRef]);

    // Two debounce tiers:
    //   FAST  — failure reasons: show quickly so user knows what to fix
    //   SLOW  — pass/transition states: avoid flicker while stabilising
    const DEBOUNCE_FAIL_MS = idConfig.timing.statusDebounceFastMs;
    const DEBOUNCE_TRANSITION_MS = idConfig.timing.statusDebounceMs;
    const statusDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastStatusKeyRef = useRef<string>('');

    useEffect(() => {
        if (pollState !== 'aligning' || !checkResult) return;
        if (flipLockoutRef.current) return;

        let newText: string;
        let key: string;
        let debounceMs: number;

        if (!checkResult.pass) {
            // Each unique failure reason gets its own key so the message always
            // fires when the reason changes (even back to a previous one).
            key = `fail:${checkResult.reason ?? 'unknown'}`;
            debounceMs = DEBOUNCE_FAIL_MS;
            switch (checkResult.reason) {
                case 'too_dark':
                    newText = t('idCheckDark');
                    break;
                case 'too_bright':
                    newText = t('idCheckBright');
                    break;
                case 'glare':
                    newText = t('idCheckGlare');
                    break;
                case 'too_blurry':
                    newText = t('idCheckBlur');
                    break;
                case 'moving':
                    newText = t('idCheckMoving');
                    break;
                case 'card_not_detected':
                    newText = t('idCheckNoCard');
                    break;
                case 'wrong_shape':
                    newText = t('idCheckCloser');
                    break;
                case 'screen_detected':
                    newText = t('idCheckScreen');
                    break;
                default:
                    newText = t('idStatusAlign');
                    break;
            }
        } else {
            /*
              ⚠️ This branch used to say "Card detected — scanning…", and it was
              claiming something it cannot know.

              `checkResult.pass` is a statement about the PICTURE, not about the
              card: brightness, glare, sharpness, motion — and `detectCard`,
              which is a cheap edge / border-stripe heuristic in imageQuality.ts,
              not the OpenCV quad. That heuristic finds "a card" in an empty
              frame all the time (a desk edge, a doorframe, a shadow), so the
              screen cheerfully announced a detection with nothing in shot, then
              sat there scanning nothing.

              The authoritative "there is an ID being held in the middle of this
              frame" signal is `isLockedOn`, and when THAT is true the
              auto-capture effect owns this line and says "Hold steady…" while
              it counts down. So there is nothing for this branch to add once
              locked on — it bails and leaves the line alone.

              What is left is the honest reading of a passing quality check:
              the picture is good, we are simply waiting for the document.
            */
            if (isLockedOn) return;
            key = 'pass:waiting';
            debounceMs = DEBOUNCE_TRANSITION_MS;
            /*
              Two different situations, and telling them apart matters. If a
              quad was found but sits off to one side, "centre it" is actionable
              advice. If NOTHING was found, the card may already be dead centre
              and perfectly framed — the scanner simply cannot see it — and
              telling that user to centre something they have already centred
              reads as the app being broken, which is exactly how it looked on a
              dim desk before the contrast ladder in the worker.
            */
            newText = isCardDetected
                ? t('idStatusCenter')
                : t('idStatusLooking');
        }

        // Allow the same failure key to re-fire if the pass→fail→pass cycle
        // brings the user back to the same reason.
        const isFailure = !checkResult.pass;
        if (!isFailure && key === lastStatusKeyRef.current) return;

        if (statusDebounceRef.current) clearTimeout(statusDebounceRef.current);
        lastStatusKeyRef.current = key;
        statusDebounceRef.current = setTimeout(() => {
            setStatusText(newText);
            statusDebounceRef.current = null;
        }, debounceMs);
        // `readyToCapture` is gone from here on purpose: it timed the quality
        // checks' own stability window, which is not something to narrate
        // before there is a card to be steady ABOUT. The hold that matters is
        // counted by the auto-capture effect, after lock-on.
    }, [checkResult, isLockedOn, isCardDetected, pollState]);

    useEffect(() => {
        return () => {
            if (statusDebounceRef.current) clearTimeout(statusDebounceRef.current);
        };
    }, []);

    useEffect(() => {
        return () => {
            stopCamera();
        };
    }, [stopCamera]);

    useEffect(() => {
        if (activeSide === 'back') {
            flipLockoutRef.current = true;
            setFlipLockout(true);
            setStatusText(t('idStatusFlip'));
            // Only ungate auto-capture after minimum wait; UI lockout stays until card detected.
            // 3 s (was 5): long enough to turn the card over; the similarity check below
            // still refuses a front shown again.
            const timer = setTimeout(() => {
                flipLockoutRef.current = false;
                setUnlockTick((n) => n + 1);
            }, 3000);
            return () => clearTimeout(timer);
        }

        flipLockoutRef.current = false;
        setFlipLockout(false);
    }, [activeSide]);

    const getDetectedDocumentLabel = useCallback(
        (result: Awaited<ReturnType<typeof kycServiceRef.current.analyzeId>>) => {
            const srcDoc = result.extracted ?? result.extractedData ?? {};
            const t = (srcDoc.idType ?? '').toLowerCase();
            const c = srcDoc.country ?? '';
            if (t.includes('passport')) return `${c} Passport detected`;
            if (t.includes('driver')) return `${c} Driver's Licence detected`;
            if (t.includes('turkish') || (t.includes('national_id') && c === 'Turkey')) {
                return 'Turkish National ID detected';
            }
            if (t.includes('syrian') || (t.includes('national_id') && c === 'Syria')) {
                return 'Syrian National ID detected';
            }
            if (c) return `${c} ID detected`;
            return 'ID Detected!';
        },
        [],
    );

    const applyAnalyzeIdSuccess = useCallback(
        async (
            result: Awaited<ReturnType<typeof kycServiceRef.current.analyzeId>>,
            side: 'front' | 'back',
            submittedImage: string,
        ) => {
            setCaptureHint(null);
            setPollState('success');
            setStatusText(getDetectedDocumentLabel(result));

            if (result.nextStep === 'REQUIRE_BACK') {
                if (!result.idFaceImageData) {
                    setPollState('aligning');
                    setStatusText(t('idStatusAlign'));
                    setCaptureHint(
                        t('idHintNoFacePhoto'),
                    );
                    return;
                }

                const frontImg = result.croppedImageData || submittedImage;
                frontImageRef.current = frontImg;
                idFaceImageRef.current = result.idFaceImageData;
                const srcData = result.extracted ?? result.extractedData;
                const partial = srcData
                    ? {
                          ...srcData,
                          frontImageData: frontImg,
                          idFaceImageData: result.idFaceImageData,
                      }
                    : ({
                          frontImageData: frontImg,
                          idFaceImageData: result.idFaceImageData,
                      } as Partial<IDDocument>);
                frontPartialRef.current = partial;
                setFrontImageData(frontImg);
                setDebugPreview(null);
                setFrontPartial(partial);
                setActiveSide('back');
                setPollState('aligning');
                setStatusText(t('idStatusFlip'));
                sessionHintRef.current = `session_${Date.now()}`;
                return;
            }

            if (side === 'front') {
                if (!result.idFaceImageData) {
                    setPollState('aligning');
                    setStatusText(t('idStatusAlign'));
                    setCaptureHint(
                        t('idHintNoPassportPhoto'),
                    );
                    return;
                }

                const passportImg = result.croppedImageData || submittedImage;
                setFrontImageData(passportImg);
                setDebugPreview(null);
                setIsPassport(true);
                const srcData = result.extractedData ?? result.extracted ?? {};
                const fullDoc: IDDocument = {
                    frontImageData: passportImg,
                    backImageData: '',
                    idFaceImageData: result.idFaceImageData,
                    idType: srcData.idType ?? '',
                    idName: srcData.idName ?? '',
                    country: srcData.country ?? '',
                    name: srcData.name ?? '',
                    firstName: srcData.firstName,
                    lastName: srcData.lastName,
                    nationalNumber: srcData.nationalNumber ?? '',
                    documentNumber: srcData.documentNumber,
                    birthday: srcData.birthday ?? '',
                    expiryDate: srcData.expiryDate,
                    rawText: srcData.rawText,
                };
                setIdDocument(fullDoc);
                markCompleted('id-capture-back');
                setPollState('done');
                setStatusText(t('idStatusPassportDone'));
                stopCamera();
                setTimeout(() => goTo('id-summary', 1), 800);
                return;
            }

            const backExtracted = result.extracted ?? result.extractedData ?? {};
            const { verified } = verifyBackMatchesFront(
                frontPartialRef.current ?? {},
                backExtracted,
                backExtracted.rawText ?? '',
            );
            if (!verified) {
                setPollState('aligning');
                setStatusText(t('idStatusAlign'));
                // Translated, whichever check refused it; the verifier's own (English)
                // reason goes to the console only.
                setCaptureHint(t('idHintBackDifferent'));
                return;
            }

            const backImg = result.croppedImageData || submittedImage;
            setBackImageData(backImg);
            setDebugPreview(null);
            const front = frontPartialRef.current;
            const fullDoc: IDDocument = {
                frontImageData: frontImageRef.current ?? front?.frontImageData ?? '',
                backImageData: backImg,
                idFaceImageData: idFaceImageRef.current ?? front?.idFaceImageData,
                idType: front?.idType ?? '',
                idName: front?.idName ?? '',
                country: front?.country ?? '',
                name: front?.name ?? '',
                firstName: front?.firstName,
                lastName: front?.lastName,
                nationalNumber: front?.nationalNumber ?? '',
                documentNumber: front?.documentNumber,
                birthday: front?.birthday ?? '',
                expiryDate: front?.expiryDate,
                rawText: front?.rawText,
            };
            setIdDocument(fullDoc);
            markCompleted('id-capture-back');
            setPollState('done');
            setStatusText(t('idStatusDone'));
            stopCamera();
            setTimeout(() => goTo('id-summary', 1), 800);
        },
        [getDetectedDocumentLabel, goTo, markCompleted, setIdDocument, stopCamera],
    );

    // Pressed "Start Live Detection Your ID": the computer may open the phone's QR.
    const [handoffArmed, setHandoffArmed] = useState(false);
    const handleCaptureClick = useCallback(async () => {
        if (!isActive) {
            // On a computer the camera IS the phone: open its QR now, BEFORE asking
            // for a camera — startCamera() waits for the phone's stream, so arming
            // the QR after it would leave each waiting for the other (2026-11-23).
            setHandoffArmed(true);
            await startCamera();
            setPollState('aligning');
            setStatusText(t('idStatusAlign'));
            setCaptureHint(null);
            return;
        }

        if (!isReady || isVerifying) return;
        if (!videoRef.current) return;
        if (activeSide === 'back' && blockBackCaptureRef.current) return;

        setIsVerifying(true);
        setReleasing(true);
        setPollState('capturing');
        setStatusText(t('idStatusDetected'));

        try {
            // Primary path: OpenCV detected a clean 4-corner card → dewarp it.
            let croppedBase64Card = await captureDocument({
                jpegQuality: kycConfig.id.cropping.clientJpegQuality,
                maxOutputWidth: kycConfig.id.openCV.maxOutputWidth,
            });
            // Fallback: no clean quad available — a corner is off-frame or a finger
            // is covering part of the edge, so the contour isn't a 4-corner convex
            // quad. Send the FULL frame instead and let AWS Textract locate and crop
            // the ID itself (it returns its own croppedImageData). This is what makes
            // capture succeed when the corners aren't all visible.
            if (!croppedBase64Card) {
                console.warn(
                    '[IDCapture] no quad — falling back to full-frame capture for Textract',
                );
                croppedBase64Card = captureFrame();
            }
            if (!croppedBase64Card) {
                throw new Error('Could not capture the document. Please try again.');
            }
            // The right way up — a card held sideways was captured sideways or upside
            // down (uprightCard, 2026-12-01). A face is expected on the front and on a
            // passport; that is what tells which way is up.
            croppedBase64Card = await uprightCard(croppedBase64Card, activeSide === 'front' || isPassport);

            if (activeSide === 'front') {
                frontImageRef.current = croppedBase64Card;
            } else if (activeSide === 'back' && frontImageRef.current) {
                const isSame = await areImagesTooSimilar(frontImageRef.current, croppedBase64Card);
                if (isSame) {
                    console.warn(
                        '🛑 Captured image is too similar to the front side. Rejecting silently.',
                    );
                    setCaptureHint(t('idHintFrontAgain'));
                    setPollState('aligning');
                    setFlipLockout(true);
                    setIsVerifying(false);
                    // Re-armed after a short pause rather than only once the card leaves the
                    // frame (flipping it inside the frame never did). Still the front? This
                    // check refuses it again.
                    isArmedRef.current = false;
                    window.setTimeout(() => {
                        isArmedRef.current = true;
                        setUnlockTick((n) => n + 1);
                    }, 2000);
                    return; // SILENT ABORT: Do not send to AWS
                }
            }

            // The captured card starts where the ID was on screen (see quadRef).
            {
                const q = quadRef.current;
                const box = viewfinderRef.current?.getBoundingClientRect();
                if (q.corners && box?.width) {
                    const pts = [q.corners.topLeft, q.corners.topRight, q.corners.bottomRight, q.corners.bottomLeft].map(
                        (p) => ({ x: (shouldMirror ? 1 - p.x / q.width : p.x / q.width) * box.width, y: (p.y / q.height) * box.height }),
                    );
                    const xs = pts.map((p) => p.x);
                    const ys = pts.map((p) => p.y);
                    const cardW = Math.max(...xs) - Math.min(...xs);
                    const finalW = Math.min(box.width * (11 / 12), 448);
                    const dx = q.corners.topRight.x - q.corners.topLeft.x;
                    const dy = q.corners.topRight.y - q.corners.topLeft.y;
                    const tilt = (Math.atan2(dy, dx) * 180) / Math.PI;
                    setCardFrom({
                        x: (Math.min(...xs) + Math.max(...xs)) / 2 - box.width / 2,
                        y: (Math.min(...ys) + Math.max(...ys)) / 2 - box.height / 2,
                        scale: Math.max(0.3, Math.min(1.2, cardW / finalW)),
                        rotate: shouldMirror ? -tilt : tilt,
                    });
                }
            }
            setDebugPreview(croppedBase64Card);

            setPollState('processing');
            setStatusText(t('idStatusProcessing'));

            const result = await kycServiceRef.current.analyzeId(
                croppedBase64Card,
                activeSide,
                sessionHintRef.current,
                // The back's portrait is compared with this (a Syrian back has nothing else to match).
                activeSide === 'back' ? idFaceImageRef.current : undefined,
            );
            // Status and code only: the result carries the name, numbers,
            // birthday and the ID images, and the console is not private.

            // The backend's own crop is upright and is what the front/back slots show:
            // the preview switches to it, so the two always agree (2026-12-01).
            if (result.croppedImageData) setDebugPreview(result.croppedImageData);

            if (result.status !== 'success') {
                const hint = codeToHint(result.code, result.reason, result.message, result.missingFields);
                setCaptureHint(hint);
                setPollState('aligning');
                setStatusText(hint ?? t('idStatusRetry'));
                return;
            }

            await applyAnalyzeIdSuccess(result, activeSide, croppedBase64Card);
        } catch (error) {
            console.error('❌ AWS Submission Failed:', error);
            setPollState('aligning');
            setCaptureHint(t('idStatusRetry'));
            setStatusText(t('idStatusAlign'));
        } finally {
            setIsVerifying(false);
        }
    }, [
        activeSide,
        applyAnalyzeIdSuccess,
        docCorners,
        isActive,
        isReady,
        isVerifying,
        startCamera,
        captureDocument,
        captureFrame,
    ]);

    // Corner bracket colour encodes the real-time local pre-check state:
    //  gold (#FFD700)   → idle, camera not started yet
    //  red  (#EF4444)   → any check failing:
    //                      too_dark | too_bright | glare | too_blurry |
    //                      moving   | card_not_detected
    //  amber (#F59E0B)  → all checks pass, building 1-second stability window
    //                      OR capturing (frame being cropped, pre-AWS)
    //  blue  (#388CFF)  → AWS Textract call in progress
    //  green (#22C55E)  → ready, capture succeeded, or done

    /*
     * The brackets' colour tells the capture's story, and nothing else (2026-12-02):
     *   yellow  at rest, or moving in — not the ID yet;
     *   orange  locked on: this IS the ID;
     *   green   the two-second hold, and the capture it ends in.
     * After a result — taken or refused — they go back out yellow, so the next
     * side starts clean. (A refusal used to paint them red; the reason is in the
     * message.)
     */
    const cornerColor =
        pollState === 'success' || pollState === 'done' || pollState === 'processing' || pollState === 'capturing'
            ? '#22C55E'
            : pollState === 'aligning' && locked && holdingSteady
              ? '#22C55E'
              : pollState === 'aligning' && locked
                ? '#F59E0B'
                : '#FFD700';

    const cornerBracketSize = 18;
    const cornerInset = 20;
    /*
     * How far OUTSIDE the card each bracket sits (2026-12-01). On the card's own
     * corner a bracket's arms lay along the card's edges, over the ID; with this
     * gap they frame it from just outside.
     */
    const cornerGap = 8;
    /*
      ── These four brackets are PHYSICAL, and must not mirror in Arabic ────────
      Their positions come from `docCorners`, which are pixels measured on the
      raw camera frame: `topLeft.x` counts from the left edge of the picture in
      every language. The frame itself does not mirror either — the video and
      the SVG mask above are painted in raw-frame space.

      They used to be placed with `start-0` / `end-0`, and in RTL that is not
      merely the wrong edge, it silently drops the coordinate: `start-0` becomes
      `right: 0`, which with a fixed `w-18` and an inline `left` over-constrains
      the box, and CSS resolves that by ignoring `left` when the direction is
      RTL. So in Arabic the left-hand brackets stayed welded to the right edge
      of the viewfinder no matter where the card was, and the screen read as
      "it cannot see my ID" when detection was in fact working perfectly.

      Hence physical `left-0`/`right-0` on the elements below, and `right:auto`
      / `bottom: auto` written out on all four here: with only one inset per
      axis ever set, the box can never be over-constrained in either direction.
      This is the documented exception to AGENTS.md §9 — logical utilities
      mirror UI, and this is not UI, it is an annotation drawn on a photograph.
    */
    /*
      ⚠️ These read `isLockedOn`, NOT `docCorners`. The difference is the whole
      behaviour of this screen.

      Keyed on `docCorners` the brackets tracked EVERY quad OpenCV returned,
      several times a second, so they spent the whole session twitching around
      the frame over books, edges of the desk and shadows. That reads as a
      scanner that cannot make up its mind, and it trains the user to ignore
      the one moment the brackets are actually telling them something.

      Keyed on `isLockedOn` they have exactly two states: resting in the frame's
      own corners (the `left-0`/`right-0`/`top-0`/`bottom-0` classes on the
      elements, which is what an empty style object falls back to), or snapped
      onto the card. The snap IS the message — "this is your ID, hold still" —
      and the capture follows two seconds later. Nothing in between.

      `docCorners` is still non-null inside every branch below, because
      `isLockedOn` requires `isCardDetected`, which is `!!docCorners`.
    */
    /*
     * The brackets close onto the card as soon as ALL FOUR of its corners are inside
     * the frame (2026-11-24) — not only once it is centred and close enough, which is
     * what the capture waits for (isLockedOn). Seeing the corners land is the cue that
     * the card was found; centring it is the next step.
     */
    const bracketsOnCard =
        !releasing &&
        locked &&
        !!docCorners &&
        !!scannerOverlay &&
        [docCorners.topLeft, docCorners.topRight, docCorners.bottomRight, docCorners.bottomLeft].every(
            (p) => p.x >= 2 && p.y >= 2 && p.x <= scannerOverlay.width - 2 && p.y <= scannerOverlay.height - 2,
        );
    // Corners by position round the card, so each bracket points inward (byQuadrant).
    // At rest they sit in the frame's corners, WRITTEN OUT as top/left (2026-12-01):
    // left to the classes (right-0 / bottom-0) the return could not animate — it
    // jumped — because a transition cannot run between `left` and `right`.
    const bc = docCorners ? byQuadrant(docCorners) : null;
    useEffect(() => {
        if (bc && scannerOverlay) quadRef.current = { corners: bc, width: scannerOverlay.width, height: scannerOverlay.height };
    });
    /*
     * The card held STEADY (useSteadyQuad) — it moves only when the card really
     * moves, so detection noise no longer shakes the brackets or the blur (2026-12-02).
     */
    const steady = useSteadyQuad(
        bc,
        scannerOverlay ? Math.min(scannerOverlay.width, scannerOverlay.height) * STEADY_SHARE : 8,
    );
    /*
     * A SYMMETRIC frame: the brackets sit on the card's upright outline, the same
     * gap outside it on every side — not each on its own detected corner, which
     * with a tilted card and per-frame noise left them uneven.
     *
     * The right and bottom brackets are placed by their OWN far edge
     * (translate -100%), not by subtracting their size in px: the bracket is in
     * scaled units and the corners are in px, so on a phone the subtraction put
     * those two further in than the others.
     */
    const box = steady
        ? {
              l: Math.min(steady.topLeft.x, steady.bottomLeft.x),
              r: Math.max(steady.topRight.x, steady.bottomRight.x),
              t: Math.min(steady.topLeft.y, steady.topRight.y),
              b: Math.max(steady.bottomLeft.y, steady.bottomRight.y),
          }
        : null;
    const onCard = bracketsOnCard && !flipLockout && !!box;
    const at = (x: number, y: number) => ({
        top: `${Math.max(0, y)}px`,
        left: `${Math.max(0, x)}px`,
        right: 'auto',
        bottom: 'auto',
    });
    const topLeftStyle = {
        ...(onCard && box ? at(box.l - cornerInset - cornerGap, box.t - cornerInset - cornerGap) : at(0, 0)),
    };
    const topRightStyle = {
        ...(onCard && box
            ? at(box.r - cornerInset + cornerGap, box.t - cornerInset - cornerGap)
            : { top: '0px', left: '100%', right: 'auto', bottom: 'auto' }),
        transform: 'translate(-100%, 0)',
    };
    const bottomLeftStyle = {
        ...(onCard && box
            ? at(box.l - cornerInset - cornerGap, box.b - cornerInset + cornerGap)
            : { top: '100%', left: '0px', right: 'auto', bottom: 'auto' }),
        transform: 'translate(0, -100%)',
    };
    const bottomRightStyle = {
        ...(onCard && box
            ? at(box.r - cornerInset + cornerGap, box.b - cornerInset + cornerGap)
            : { top: '100%', left: '100%', right: 'auto', bottom: 'auto' }),
        transform: 'translate(-100%, -100%)',
    };

    const verifyingBounds = docCorners
        ? {
              left: Math.min(
                  docCorners.topLeft.x,
                  docCorners.topRight.x,
                  docCorners.bottomLeft.x,
                  docCorners.bottomRight.x,
              ),
              top: Math.min(
                  docCorners.topLeft.y,
                  docCorners.topRight.y,
                  docCorners.bottomLeft.y,
                  docCorners.bottomRight.y,
              ),
              right: Math.max(
                  docCorners.topLeft.x,
                  docCorners.topRight.x,
                  docCorners.bottomLeft.x,
                  docCorners.bottomRight.x,
              ),
              bottom: Math.max(
                  docCorners.topLeft.y,
                  docCorners.topRight.y,
                  docCorners.bottomLeft.y,
                  docCorners.bottomRight.y,
              ),
          }
        : null;

    // 1. Derived booleans are declared above (before cornerColor) so they are available
    //    throughout the render. The aliases below preserve existing reference names.

    // Back to aligning after a capture: the brackets' way back out (BRACKET_TRANSITION), then free.
    useEffect(() => {
        if (!releasing || pollState !== 'aligning' || isVerifying) return;
        const id = window.setTimeout(() => setReleasing(false), RELEASE_BACK_MS);
        return () => window.clearTimeout(id);
    }, [releasing, pollState, isVerifying]);

    // Lift flip lockout UI only when the scanner actually detects a card on the back side
    useEffect(() => {
        if (activeSide === 'back' && isCardDetected && flipLockout) {
            setFlipLockout(false);
        }
    }, [activeSide, isCardDetected, flipLockout]);

    // Proximity hint — overrides debounce status when card is detected but too far
    useEffect(() => {
        if (pollState !== 'aligning' || flipLockoutRef.current) return;
        if (isCardDetected && !isCardCloseEnough) {
            if (statusDebounceRef.current) {
                clearTimeout(statusDebounceRef.current);
                statusDebounceRef.current = null;
            }
            setStatusText(t('idStatusMoveCloser'));
        }
    }, [isCardDetected, isCardCloseEnough, pollState]);

    // Stable ref to always hold the latest handleCaptureClick without causing effect re-runs
    const captureActionRef = useRef(handleCaptureClick);
    useEffect(() => {
        captureActionRef.current = handleCaptureClick;
    }, [handleCaptureClick]);

    useEffect(() => {
        if (!isCardDetected) {
            isArmedRef.current = true;
        }
    }, [isCardDetected]);

    /*
     * The capture itself: HOLD_MS after the hold began (2026-12-02). Its own
     * effect, on the hold alone. Inside the status effect below, any change to
     * what that effect reads — centred or not, a card seen or missed for a frame —
     * cleared the timer and started the two seconds over, so with a card in a
     * hand it almost never fired.
     */
    /*
     * ⚠️ Counted from the LOCK, not from lock-and-still (2026-12-03). On a phone's
     * own camera a card held in the hand rarely read as still at the same moment
     * as locked — the corners are re-found every frame and jitter (a thumb near
     * one, the autofocus) — so the brackets sat on the card and nothing was taken
     * for 10 s and more. Now: HOLD_MS after the brackets close, the capture waits
     * for a still frame, but never longer than STILL_WAIT_MS more.
     */
    useEffect(() => {
        if (!locked || !isActive || isVerifying || pollState !== 'aligning' || releasing) return;
        if (!isArmedRef.current || flipLockoutRef.current) return;
        const started = Date.now();
        let id = 0;
        const tryCapture = () => {
            if (!isLockedOnRef.current) return;
            if (isStableRef.current || Date.now() - started >= HOLD_MS + STILL_WAIT_MS) {
                captureActionRef.current();
                return;
            }
            id = window.setTimeout(tryCapture, 150);
        };
        id = window.setTimeout(tryCapture, HOLD_MS);
        return () => window.clearTimeout(id);
    }, [locked, isActive, isVerifying, pollState, releasing, unlockTick]);

    // 3. Smart Auto-Capture Effect — the status line while aligning
    useEffect(() => {
        // Guard: Only trigger if the camera is active, we are in the aligning phase, and not already verifying
        if (
            !isActive ||
            isVerifying ||
            pollState !== 'aligning' ||
            releasing ||
            !isArmedRef.current ||
            flipLockoutRef.current
        ) {
            return;
        }

        /*
          The countdown runs off `isLockedOn` — the SAME gate the brackets read
          — so the second the user is being asked to hold for is always a
          second the brackets are sitting on their card. Previously this ran on
          a bare `isCardDetected`, which meant a quad found on a book started a
          capture the user had no idea was coming.

          The timer is cleared by this effect's own cleanup the instant lock-on
          or stability is lost, so drifting off-centre cancels the shot rather
          than firing a blurred one.
        */
        if (holdingSteady) {
            setStatusText(t('idStatusHoldSteady'));
            return;
        }

        if (isCardDetected && !isCardCentered) {
            // Something rectangular is in shot, but off to one side — almost
            // always furniture rather than the document being offered up.
            setStatusText(t('idStatusCenter'));
        } else if (locked && !holdingSteady) {
            setStatusText(t('idStatusHoldStill'));
        }
        // CRITICAL: handleCaptureClick is NOT in this array — the ref handles it
    }, [locked, isCardDetected, isCardCentered, isActive, isVerifying, pollState, holdingSteady, unlockTick, releasing]);

    return (
        <div className="flex flex-col items-center justify-start h-full bg-white">
            {/* {debugPreview && (
                <img
                    src={debugPreview}
                    alt="Crop Preview"
                    className="absolute bottom-16 end-16 w-128 h-80 object-contain border-2 border-red-500 z-90 bg-black"
                    onClick={() => {
                        const win = window.open();
                        if (win)
                            win.document.write(
                                `<img src="${debugPreview}" style="max-width: 100%;"/>`,
                            );
                    }}
                />
            )} */}
            <ExitConfirmDialog
                open={showExitDialog}
                onCancel={() => setShowExitDialog(false)}
                onConfirm={() => {
                    stopCamera();
                    router.push('/home');
                }}
            />

            {/*
              ── What gives on a short screen, and what must not ──────────────
              Everything below the spacers carries `shrink-0`, and that is not
              belt-and-braces: a flex item shrinks by DEFAULT, so on any viewport
              shorter than the frame was drawn for, the browser took the
              shortfall out of the tallest item — the 350 x 400 viewfinder. It
              measured 387.5 tall at 932 and 246 in Safari at 745, i.e. the
              camera window quietly changed aspect ratio and the card guide
              stopped matching the card.

              The viewfinder's SHAPE is the thing that cannot be approximate —
              it is what the user aligns their ID against — but its size can
              give, so on a short screen it scales down whole rather than
              squashing (see `aspect-[350/400]` on it below).

              The shortfall is split, and the shares say which of them the user
              should notice last. White space goes first: the 100 above the
              title carries the largest weight, then the gap under the
              thumbnails, and the frame gives up only what is left over. The 12
              under the button stays rigid so the button never sits flush on the
              bottom edge.

              ── Read FlexSpace's note before touching these numbers ───────────
              They are flex-shrink factors, and two things about them are not
              what they look like. They are WEIGHTED BY SIZE, so a share on the
              93px spacer is worth a fraction of the same share on the 372px
              frame. And they must SUM TO >= 1 or flexbox only absorbs part of
              the shortfall and lets the rest overflow.

              That second rule is what hid the foot of this screen. The old
              values (0.15 / 0.2 / 0.65) summed to exactly 1, which held until
              the small spacer collapsed to zero and froze; the survivors then
              summed to 0.35, absorption stopped, and 82px — the privacy badge
              and the whole start button — sat below the fold, behind the
              browser's toolbar. Measured, not guessed: the screen root was
              656px with a 727px scrollHeight.

              The frame keeps a share of exactly 1 on its own, so whatever else
              has bottomed out it can still finish absorbing alone and nothing
              is ever pushed off the screen. Do NOT lower it below 1 to protect
              the frame further — that is the same cliff as the paragraph above,
              and it trades a slightly smaller camera for a missing button.

              ── Why the spacers carry 40 and the frame carries 1 ──────────────
              The frame should stay the size it was DRAWN, and the white space
              around it should disappear first. Flexbox has no "spend this one
              last" — it splits the shortfall proportionally, all at once, by
              `share x size`. So "last" has to be bought with weight:

                  100 spacer   40 x 100 = 4000
                  32  spacer   40 x  32 = 1280
                  frame         1 x 400 =  400   <- 6% of the total

              On an iPhone (about 81 of shortfall) the frame therefore gives up
              ~6 of its 400 and the two spacers absorb the rest — a camera
              window at 394 instead of the 333 it sat at when the shares were
              0.8 / 0.2, which put 82% of the weight on the frame itself.

              Their capacity is 132 together, so they cover any shortfall up to
              that ALONE and the frame is untouched. Past it they freeze at zero
              and the frame's share of 1 takes over and finishes the job by
              itself — which is what keeps a very short screen fitting rather
              than clipping. The frame is the last thing to give, not the first,
              and it still cannot be the thing that overflows.
            */}
            <FlexSpace size={100} share={10} />
            {/* Header */}
            <h1 className="fz-30 leading-none font-bold text-center text-[#1D1D1D] mb-5 shrink-0">
                Identity Verification !
            </h1>
            <div className="flex shrink-0 items-center justify-center gap-8 mb-11">
                <Image
                    src={liveDetectIdSvg}
                    alt="live detect ID"
                    className="object-contain w-20 h-20"
                />
                <span className="fz-16 font-medium text-[#1D1D1D]">Live Detection Your ID</span>
            </div>

            {/* Camera viewfinder */}
            <div
                ref={viewfinderRef}
                // 350 x 400 at full size, and SMALLER AT THE SAME SHAPE when
                // there is not enough height — never squashed.
                //
                // The width is deliberately `auto`: with `aspect-[350/400]` and
                // a definite height, the width is derived from the height, so
                // the two always move together. Setting both (as `w-350 h-400`
                // did) makes the ratio inert — the browser shrank the height
                // alone and the frame became 350 x 246 in Safari, a different
                // rectangle from the one the ID has to be aligned inside.
                //
                // `shrink` (flex-shrink: 1), replacing an inline
                // `style={{ flexShrink: 0.2 }}` — 0.2 had no utility, 1 does, so
                // this is a class like everything else on the screen.
                //
                // The spacers above carry far heavier weights, so they still
                // give up their white space first and the frame remains the
                // last thing to go — but a factor of 1 means the frame can
                // absorb the whole remaining shortfall BY ITSELF once those
                // spacers have bottomed out and frozen. That is what stops the
                // foot of the screen being pushed under the browser toolbar;
                // see the note above the header, and FlexSpace on why factors
                // under 1 under-absorb.
                //
                // `min-h-0` is load-bearing next to it: a flex item defaults to
                // `min-height: auto` and would refuse to shrink past its
                // content no matter what factor it carries.
                //
                // ── THE WHOLE FRAME IS LTR, IN EVERY LANGUAGE ───────────────
                // This is the documented exception to AGENTS.md §9, and it is
                // owned here rather than piecemeal further down.
                //
                // Everything inside this box is drawn ON a photograph, in the
                // photograph's own coordinates. `docCorners` and `overlay` come
                // out of useDocumentScanner measured against `video.clientWidth`
                // / `clientHeight` — physical pixels counted from the video's
                // LEFT edge, in Arabic exactly as in English, because a camera
                // frame has no reading direction. The mask path, the brackets
                // and the crop all share that one space.
                //
                // Under `<html dir="rtl">` the layer drawn on top of it did
                // not. Logical utilities (`start-`/`end-`) resolved to the
                // opposite edge from the numbers feeding them, and worse, an
                // inline `left` next to a `start-0` and a fixed width
                // over-constrains the box — CSS then silently DROPS `left` in
                // RTL, so a bracket froze at an edge instead of tracking the
                // card. The screen read as "it cannot see my ID" while
                // detection was working perfectly.
                //
                // One `dir="ltr"` here pins the video, the mask, the brackets,
                // the progress bar, the status line and the processing preview
                // to the same handedness as the pixels underneath them. The
                // screen's real UI — title, tabs, thumbnails, button — sits
                // OUTSIDE this box and still mirrors normally.
                dir="ltr"
                className="relative aspect-[350/400] h-400 w-auto max-w-350 min-h-0 shrink mx-auto rad-30 overflow-hidden bg-[#000000] mb-10"
            >
                <video
                    ref={videoRef}
                    className="w-full h-full object-cover"
                    playsInline
                    muted
                    autoPlay
                    style={{ transform: shouldMirror ? 'scaleX(-1)' : 'none' }}
                />
                {/* Over a hand-off, the phone's raw video is what is SEEN (2026-11-24):
                    the browser plays it, so it stays smooth while the page works; the
                    scanner still reads its own copy underneath. See LivenessCamera. */}
                {rawPreview && (
                    <video
                        ref={(el) => {
                            rawVideoRef.current = el;
                            if (el && el.srcObject !== rawPreview) {
                                el.srcObject = rawPreview;
                                void el.play().catch(() => {});
                            }
                        }}
                        aria-hidden
                        autoPlay
                        muted
                        playsInline
                        className="pointer-events-none absolute inset-0 h-full w-full object-cover"
                        style={{ transform: shouldMirror ? 'scaleX(-1)' : 'none' }}
                    />
                )}
                <canvas ref={canvasRef} className="hidden" />
                {/* Soft focus round the card once we are sure it is the document — a
                    gentle blur that fades in, where a near-black mask used to snap onto
                    any rectangle (2026-12-01). Mirrored by its numbers, not CSS: see
                    DocFocus. */}
                {scannerOverlay && (
                    <DocFocus
                        corners={steady}
                        width={scannerOverlay.width}
                        height={scannerOverlay.height}
                        mirror={!!shouldMirror}
                        on={bracketsOnCard && !flipLockout}
                        // The picture on screen: the phone's, over a hand-off.
                        source={() => (rawPreview ? rawVideoRef.current : videoRef.current)}
                    />
                )}

                {/* Corner brackets — animate from frame edges onto the detected card. Always
                    mounted (2026-12-02): hidden while the card is turned over, they jumped
                    away from it instead of easing back to the frame.
                    Same mirror as the overlay above — positioned from raw-frame
                    coordinates; `dir="ltr"` for the same reason: those run left to
                    right in every language, so no RTL flip from <html dir> here. */}
                <div
                    dir="ltr"
                    className="absolute inset-20 pointer-events-none"
                    style={{ transform: shouldMirror ? 'scaleX(-1)' : undefined }}
                >
                    {/* Top-left */}
                    <div
                        className="absolute top-0 left-0 w-18 h-18"
                        style={{
                            borderTop: `3px solid ${cornerColor}`,
                            borderLeft: `3px solid ${cornerColor}`,
                            borderRadius: '10px 0 0 0',
                            transition:
                                BRACKET_TRANSITION,
                            ...topLeftStyle,
                        }}
                    />
                    {/* Top-right */}
                    <div
                        className="absolute top-0 right-0 w-18 h-18"
                        style={{
                            borderTop: `3px solid ${cornerColor}`,
                            borderRight: `3px solid ${cornerColor}`,
                            borderRadius: '0 10px 0 0',
                            transition:
                                BRACKET_TRANSITION,
                            ...topRightStyle,
                        }}
                    />
                    {/* Bottom-left */}
                    <div
                        className="absolute bottom-0 left-0 w-18 h-18"
                        style={{
                            borderBottom: `3px solid ${cornerColor}`,
                            borderLeft: `3px solid ${cornerColor}`,
                            borderRadius: '0 0 0 10px',
                            transition:
                                BRACKET_TRANSITION,
                            ...bottomLeftStyle,
                        }}
                    />
                    {/* Bottom-right */}
                    <div
                        className="absolute bottom-0 right-0 w-18 h-18"
                        style={{
                            borderBottom: `3px solid ${cornerColor}`,
                            borderRight: `3px solid ${cornerColor}`,
                            borderRadius: '0 0 10px 0',
                            transition:
                                BRACKET_TRANSITION,
                            ...bottomRightStyle,
                        }}
                    />
                </div>
                {(pollState === 'processing' || isVerifying) && debugPreview && (
                    // Fades and settles in over a soft blur, rather than popping up over
                    // near-black (2026-12-01).
                    <motion.div
                        // The LIVE camera behind, softly blurred — no black, no white
                        // (2026-12-01). The camera keeps running while the card is checked.
                        className="absolute inset-0 z-50 flex items-center justify-center overflow-hidden"
                        style={{ backdropFilter: 'blur(14px) saturate(1.15)', WebkitBackdropFilter: 'blur(14px) saturate(1.15)' }}
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
                    >
                        {/* Relative wrapper is CRITICAL for the 100% height animation to work */}
                        <motion.div
                            // From the ID's place on screen up to flat and centred
                            // (cardFrom); and, once it is taken, on into its slot below —
                            // the same layoutId as the slot's picture (2026-12-02).
                            layoutId={`idcard-${isPassport ? 'front' : activeSide}`}
                            className="relative w-11/12 max-w-md overflow-hidden rounded-xl"
                            initial={{ ...cardFrom, opacity: 0.85 }}
                            animate={{ x: 0, y: 0, scale: 1, rotate: 0, opacity: 1 }}
                            transition={{ duration: 0.85, ease: [0.22, 1, 0.36, 1] }}
                        >
                            {/* The frozen captured card */}
                            <img
                                src={debugPreview}
                                alt="Processing ID"
                                className="w-full h-auto object-contain"
                            />

                            {/* The same scan as a read QR code (ScanOverlay): a line down and
                                back up, the card sharp round it and blurred away from it. */}
                            <ScanOverlay image={debugPreview} thin />
                        </motion.div>
                    </motion.div>
                )}

                {/* Stability progress bar — fills as the frame holds steady */}
                {pollState === 'aligning' && checkResult?.pass && (
                    <div className="absolute bottom-0 start-0 end-0 h-0.75 bg-black/20 overflow-hidden">
                        <div
                            className="h-full transition-all duration-150"
                            style={{
                                width: `${Math.min(100, (stableDuration / 1000) * 100)}%`,
                                backgroundColor: readyToCapture ? '#22C55E' : '#F59E0B',
                            }}
                        />
                    </div>
                )}

                {/*
                  A blocked camera takes over the frame.

                  The retry goes in the MIDDLE of the frame, where the picture
                  would be — there is nothing behind it to obscure, and a
                  control tucked under an empty black rectangle is easy to miss.
                */}
                {cameraError && (
                    <div className="absolute inset-0 z-20 flex items-center justify-center">
                        <button
                            onClick={startCamera}
                            title={t('idTryAgain')}
                            aria-label={t('idTryAgain')}
                            className="flex h-56 w-56 items-center justify-center rad-16 border border-white/50 text-white transition-colors hover:border-white"
                        >
                            <Icon name="kyc/retry" size={26} mask />
                        </button>
                    </div>
                )}

                {/* Status overlay inside the frame */}
                {/* The same small frosted badge as the face check (2026-12-01) — and not
                    on the computer over a hand-off, where the phone shows it; a camera
                    error still shows, it is about this computer. */}
                {(cameraError || (pollState !== 'idle' && pollState !== 'done' && !rawPreview)) && (
                    <div className="absolute inset-x-0 bottom-8 z-20 flex justify-center px-12 text-center">
                        {/*
                          The camera error speaks in the STATUS line's place
                          rather than in a block of its own below the frame.
                          It is the same kind of message — what the screen is
                          doing and what to do about it — and it was previously
                          said twice over, in two different designs, while
                          "Align ID within frame" carried on instructing
                          somebody whose camera had never opened.

                          It also names the way out. A denied permission is
                          sticky per origin: the browser will not ask again, so
                          "allow it in settings" can be the whole answer only if
                          the user is willing to go there. The phone hand-off in
                          the corner works without any of that, and is worth
                          pointing at from the one place they are looking.
                        */}
                        <p
                            className={`rz-frost fz-12 leading-snug font-medium text-white ${
                                cameraError ? 'rad-12' : 'rz-pill rad-12'
                            }`}
                            style={{ padding: '0.3125rem 0.625rem' }}
                        >
                            {cameraError
                                ? `${t(cameraErrorKind === 'denied' ? 'idCameraDenied' : 'idCameraFailed')} ${t('idCameraErrorPhone')}`
                                : statusText}
                        </p>
                    </div>
                )}

                {/* Rejection hint — below the viewfinder, old style */}
                {/* {(captureHint || showFlipHint) && pollState === 'aligning' && (
                    <div className="absolute -bottom-1 start-0 end-0 px-10">
                        <p className="text-xs text-[#E53E3E] bg-red-50 border border-red-200 rad-12 px-12 py-8 text-center leading-snug">
                            {captureHint ?? 'Show the side of your ID with your photo'}
                        </p>
                    </div>
                )} */}
            </div>

            {/*
              The phone-camera hand-off. OUTSIDE the frame so its caption is not
              clipped by `overflow-hidden`; the QR overlay is portalled back in
              via `frameRef`.

              `environment` because this is a document: a mirrored back camera
              would render the text on an ID backwards.

              `onLive` re-runs startCamera(). The shim redirects the NEXT
              getUserMedia call, not a camera already opened or already failed,
              so the screen has to ask again to receive the stream.
            */}
            {/*
              Hidden until the camera is actually being asked for.
              
              Before "Start Live Detection" there is no camera open and nothing
              to hand off — offering an alternative to a device that has not been
              tried yet is noise, and worse, it invites the choice at the one
              moment the user has no information to make it with.
            */}
            {/*
              Shown once the camera has been ASKED for — or the moment asking
              failed. The error message inside the frame points at this icon as
              the way out, so it has to be there whenever that message is; a
              blocked `startCamera()` can leave `pollState` at 'idle', which
              would have hidden the one control being recommended.
            */}
            {/* Mounted from the start, but on a computer its QR opens only once
                "Start Live Detection Your ID" is pressed (2026-11-23); on a phone the
                panel renders nothing. */}
            <CameraHandoffPanel
                /* The frame's existing ref — it is the same element, and a
               second ref on it would be two names for one thing. */
                frameRef={viewfinderRef}
                facing="environment"
                // Everything this screen draws, for the phone (2026-11-24).
                idMirror={{
                    state: pollState,
                    status: cameraError ? t(cameraErrorKind === 'denied' ? 'idCameraDenied' : 'idCameraFailed') : statusText,
                    color: cornerColor,
                    // In the video's PIXELS; the panel turns them into fractions as it sends.
                    corners: rawCorners
                        ? [rawCorners.topLeft, rawCorners.topRight, rawCorners.bottomRight, rawCorners.bottomLeft].map(
                              (p): [number, number] => [p.x, p.y],
                          )
                        : null,
                    locked: bracketsOnCard,
                    hold: pollState === 'aligning' && checkResult?.pass ? Math.min(1, stableDuration / 1000) : null,
                    holdReady: readyToCapture,
                    side: activeSide,
                    passport: isPassport,
                    finished: pollState === 'done' && (isPassport || activeSide === 'back'),
                    canRetry: pollState === 'idle' || !!cameraError,
                }}
                // Retry pressed on the phone: as the Start button here (or, after a camera
                // failure, its retry).
                onPhoneRetry={() => {
                    if (cameraError) void startCamera();
                    else if (pollState === 'idle') void handleCaptureClick();
                }}
                idPreview={pollState === 'processing' || isVerifying ? debugPreview : null}
                // The QR waits for "Start Live Detection Your ID" (2026-11-23).
                // Not once every side is captured: the phone then closes, and no new
                // QR may open before the next step (2026-12-01).
                armed={handoffArmed && !(pollState === 'done' && (isPassport || activeSide === 'back'))}
                onLive={() => {
                    void startCamera();
                }}
            />

            {/* Tabs */}
            {isPassport ? (
                <div className="flex shrink-0 items-center justify-center mb-12">
                    <div className="text-center">
                        <div className="inline-flex items-center justify-center gap-4 pb-8">
                            <Image
                                src={idFrontSvg}
                                alt="passport"
                                width={16}
                                height={16}
                                className="object-contain"
                            />
                            <span className="text-xs font-medium text-[#388CFF]">Passport</span>
                        </div>
                        <div className="mx-auto w-306">
                            <FaceProgressBar pct={pollState === 'done' ? 100 : 0} tone="idle" />
                        </div>
                    </div>
                </div>
            ) : (
                <div className="flex shrink-0 items-center justify-center gap-4 mb-12">
                    <div className=" w-153 text-center">
                        <div className={`inline-flex items-center justify-center gap-4 pb-8`}>
                            <Image
                                src={idFrontSvg}
                                alt="front"
                                width={16}
                                height={16}
                                className="object-contain"
                                style={{
                                    filter:
                                        activeSide === 'front'
                                            ? 'none'
                                            : 'grayscale(1) opacity(0.4)',
                                }}
                            />
                            <span
                                className={`text-xs font-medium ${activeSide === 'front' ? 'text-[#388CFF]' : 'text-gray-400'}`}
                            >
                                Front Side
                            </span>
                        </div>
                        <div className="mx-auto w-153">
                            <FaceProgressBar
                                pct={activeSide === 'front' ? 0 : 100}
                                tone={activeSide === 'front' ? 'locked' : 'idle'}
                            />
                        </div>
                    </div>
                    <div className=" w-153 text-center">
                        <div className={`inline-flex items-center justify-center gap-4 pb-8`}>
                            <Image
                                src={idBackSvg}
                                alt="back"
                                width={16}
                                height={16}
                                className="object-contain"
                                style={{
                                    filter:
                                        activeSide === 'back'
                                            ? 'none'
                                            : 'grayscale(1) opacity(0.4)',
                                }}
                            />
                            <span
                                className={`text-xs font-medium ${activeSide === 'back' ? 'text-[#388CFF]' : 'text-gray-400'}`}
                            >
                                Back Side
                            </span>
                        </div>
                        <div className="mx-auto w-153">
                            <FaceProgressBar
                                pct={pollState === 'done' ? 100 : 0}
                                tone={activeSide === 'back' ? 'idle' : 'locked'}
                            />
                        </div>
                    </div>
                </div>
            )}

            {/*
              Captured thumbnails — ALWAYS rendered, empty until they are filled.
              This used to mount only once a side had been captured, so the row
              appeared out of nowhere and shoved everything below it down at the
              exact moment the user was reading the result of their capture. The
              slots are part of the design's vertical rhythm, not a reward for
              finishing: they hold their space from the first paint and fill in
              place, so taking the front picture changes one box and nothing
              else on the screen moves.

              An unfilled slot is INVISIBLE — space, not an empty grey card. The
              fill and the border arrive with the picture. A placeholder card
              reads as a thing that failed to load, and on a screen whose whole
              job is "photograph this", a grey rectangle where a photograph goes
              is the worst possible thing to draw.
            */}
            {isPassport ? (
                <div className="flex shrink-0 justify-center mb-12">
                    {/* Not clipped (no overflow-hidden): the card flies in from the frame and
                        must be seen on its way; the picture rounds itself. */}
                    <div
                        className={`w-306 h-180 rad-15 ${
                            frontImageData ? 'bg-gray-100 border border-gray-100' : ''
                        }`}
                    >
                        {frontImageData && (
                            <motion.img
                                // Flies in from the frame, shrinking to fit (2026-12-02).
                                layoutId="idcard-front"
                                transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
                                src={frontImageData}
                                alt="Passport"
                                className="w-full h-full rad-15 object-cover"
                            />
                        )}
                    </div>
                </div>
            ) : (
                // gap-4, not gap-8, so this row is exactly as wide as the tab
                // strip above it (153 + 4 + 153). The two are read as one
                // column — a tab and the picture it produced — and 4px of
                // disagreement between them is visible as a wobble.
                <div className="flex shrink-0 gap-4 mb-12">
                    <div
                        className={`flex-1 w-153 h-96 rad-15 ${
                            frontImageData ? 'bg-gray-100 border border-gray-100' : ''
                        }`}
                    >
                        {frontImageData && (
                            <motion.img
                                // Flies in from the frame, shrinking to fit (2026-12-02).
                                layoutId="idcard-front"
                                transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
                                src={frontImageData}
                                alt="Front"
                                className="w-full h-full rad-15 object-cover"
                            />
                        )}
                    </div>
                    <div
                        className={`flex-1 w-153 h-96 rad-15 ${
                            backImageData ? 'bg-gray-100 border border-gray-100' : ''
                        }`}
                    >
                        {backImageData && (
                            <motion.img
                                // Flies in from the frame, shrinking to fit (2026-12-02).
                                layoutId="idcard-back"
                                transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
                                src={backImageData}
                                alt="Back"
                                className="w-full h-full rad-15 object-cover"
                            />
                        )}
                    </div>
                </div>
            )}

            {/*
              40, not the 160 this used to be. The thumbnail slots below the
              tabs now hold their space from the first paint instead of
              appearing on capture, and that added ~110 of permanent height —
              which came straight out of the viewfinder, leaving it 303 x 347 on
              the very canvas it is drawn 350 x 400 for. This gap gave that
              height back.

              It is only a MINIMUM: `mt-auto` on the block below still pushes the
              badge and the button to the foot, so on a tall screen the leftover
              space lands here anyway. What changed is that the space is now
              slack the frame never has to pay for.
            */}
            <FlexSpace size={32} share={60} />
            {/* Camera error */}
            <div className="mt-auto flex shrink-0 items-center flex-col justify-end">
                {/* Privacy badge */}
                <div className="flex items-center flex-col justify-center gap-8 mb-12">
                    <Image src={shieldSvg} alt="shield" className="w-15 h-15 object-contain" />
                    <span className="fz-12 text-[#388CFF]">Your Privacy Is Completely Safe</span>
                </div>

                {/* Start button — only shown on idle */}
                {pollState === 'idle' && (
                    <button
                        onClick={handleCaptureClick}
                        className="w-390 h-60 py-16 rad-20 border border-dashed border-[#5D5C5D]/50 text-[#1D1D1D] fz-16 font-medium disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                        Start Live Detection Your ID
                    </button>
                )}
            </div>

            {/* 12 from the foot, STATIC. This screen ends on a button with no
                text link under it, and the rule is the same 12 either way. */}
            <FlexSpace size={12} share={0} />
        </div>
    );
}
