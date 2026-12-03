'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { useTranslations } from 'next-intl';
import { useVerification } from '@/features/kyc/context/VerificationContext';
import type { IDDocument } from '@/features/kyc/types/verification';
import { api } from '@/features/kyc/services/kycApi';
import { useRouter } from 'next/navigation';
import ExitConfirmDialog from '../ExitConfirmDialog';
import { FlexSpace } from '@/components/ui/FlexSpace';
import { fetchStoredFace } from '@/features/kyc/services/storedFace';
import { useFacePhoto } from '@/features/kyc/hooks/useFacePhoto';
import { SparkField } from '@/features/kyc/components/SparkField';
import { AiScanRing } from '@/features/kyc/components/AiScanRing';
import { ScanSweep } from '@/features/kyc/components/ScanSweep';
import { VERDICT_PASS, VerdictMesh } from '@/features/kyc/components/VerdictMesh';
import { FaceFocusBlur } from '@/features/kyc/components/FaceFocusBlur';
import { useStillMesh } from '@/features/kyc/hooks/useStillMesh';
import { MIRROR_CLASS } from '@/features/kyc/config/capture';
import { Icon } from '@/components/ui/Icon';

type MatchState = 'matching' | 'success' | 'review' | 'failed';

/**
 * Animation timing.
 *
 * The sequence the design asks for is: show the captured face alone for a
 * beat, run the comparison against the ID, then hold the verdict long enough
 * to be read before moving on.
 *
 * `TOTAL_ANIM_MS` is the comparison itself, and it is a FLOOR rather than a
 * wait: the real AWS call usually returns sooner, and finishing the animation
 * early would show a verdict before the person had understood what was being
 * compared. The screen advances on whichever finishes last.
 */
const FACE_ONLY_MS = 2_000; // the captured face, alone, before the ID appears
const TOTAL_ANIM_MS = 4_000; // the comparison animation
const OPACITY_STEP_MS = 1_000; // each opacity transition lasts 1 sec
const FRAME_FLASHES_PER_CYCLE = 3; // flashes 3 times during each ID-visible cycle
const FRAME_FLASH_MS = 300; // each flash lasts 300 ms

/**
 * How long the screen is held after the enrolment is accepted, before the
 * sign-in moves on to the dashboard.
 *
 * ⚠️ IT DELAYS A REDIRECT, so it is a real cost paid by somebody who has just
 * finished and wants to be in. Three seconds is the length of the celebration
 * itself — the wash, its wake and the burst all land inside it (see
 * `match-wash` / `match-burst` in globals.css) — and nothing waits on this but
 * the animation. Shorten it and the wake is cut off mid-way; lengthen it and
 * the screen is holding a finished person on a finished screen.
 */
const CELEBRATION_MS = 3_000;

/**
 * What this screen hands to whoever owns the enrolment exchange.
 *
 * Deliberately this feature's OWN vocabulary — an `IDDocument`, a selfie, two
 * numbers — and not the auth backend's `evidence` shape. The caller translates.
 * That is the same seam `onCapture` uses one screen earlier, and it exists for
 * the same reason: this component drives a camera and a comparison, and has no
 * business knowing the sign-in protocol or holding a credential. It also keeps
 * the feature portable (see PORTING.md), which it would not be if a KYC screen
 * imported a Server Action from `features/auth`.
 */
export type EnrolmentInput = {
    idDocument: IDDocument;
    /** The frame captured at the face step — never re-shot for this. */
    selfie: string;
    /** What Rekognition scored that selfie against the document photo. */
    selfieVsIdScore: number;
    livenessConfidence?: number;
    /**
     * Called the moment the enrolment is ACCEPTED and before the sign-in moves
     * on. Awaited — whatever it returns is held for.
     *
     * ── Why the screen cannot simply do this itself ─────────────────────────
     * Because it never gets the chance. Acceptance and navigation are the same
     * event from here: the final Server Action calls `redirect()`, so the
     * router leaves this route as part of the response and the success branch
     * below is, by its own comment, "usually unreachable". There is no moment
     * on this side of `onEnroll` in which the answer is known and the screen
     * still exists.
     *
     * So the pause is opened from the inside. The implementation calls this
     * after the Worker has passed the document and signed for it, and waits on
     * it before the exchange that redirects — which is the one place where the
     * result is certain and the screen is still mounted.
     *
     * ⚠️ AFTER ACCEPTANCE, NEVER AFTER THE COMPARISON. The comparison runs at a
     * threshold of zero and passes on any two faces; the real one is applied
     * afterwards. A celebration hung on the compare would announce a result the
     * next call can still refuse, which is the exact failure the ordering in
     * `finaliseAfterAnimation` was written to avoid.
     */
    onAccepted?: () => Promise<void> | void;
};

export default function FaceMatchScreen({
    onEnroll,
}: {
    /**
     * Submits the enrolment. Returning an error shows it; returning nothing
     * means the caller took over — typically by redirecting, which is what the
     * real implementation does on its way to the device step.
     */
    onEnroll?: (input: EnrolmentInput) => Promise<{ error?: string } | void>;
} = {}) {
    const {
        goTo,
        livenessResult,
        idDocument,
        setMatchResult,
        resetSession,
        storedFaceSrc,
    } = useVerification();
    const router = useRouter();

    const t = useTranslations('auth');
    const [matchState, setMatchState] = useState<MatchState>('matching');
    /**
     * The three-second send-off. Set from inside the enrolment — see
     * `onAccepted` — and never cleared: the next thing that happens is the
     * redirect, and unmounting the celebration before then would leave a blank
     * green-bordered frame for the last moment of the sign-in.
     */
    const [celebrating, setCelebrating] = useState(false);
    /**
     * A message the SERVER sent, shown instead of our own line when there is
     * one.
     *
     * Deliberately not translated: it arrives as text, in whatever language the
     * backend speaks, and inventing a key for a sentence we did not write would
     * mean showing something other than what it said.
     */
    const [serverMessage, setServerMessage] = useState<string | null>(null);
    /*
     * The subtitle as a message KEY, not a sentence.
     *
     * It used to hold the English text itself, which meant a language change
     * mid-screen left the previous locale's copy on screen until something
     * happened to overwrite it — state does not re-render through `t`. Holding
     * the key and resolving it below fixes that for free.
     */
    const [subtitleKey, setSubtitleKey] = useState<'matchComparing' | 'matchDone' | 'matchWrong'>(
        'matchComparing',
    );
    const [showExitDialog, setShowExitDialog] = useState(false);
    /** False for the first FACE_ONLY_MS — the face is shown on its own. */
    const [comparing, setComparing] = useState(false);
    const [animDone, setAnimDone] = useState(false);
    const [frameFlashOn, setFrameFlashOn] = useState(false);

    const apiResultRef = useRef<{
        status: 'success' | 'error';
        matchScore?: number;
        message?: string;
    } | null>(null);

    // (Removed with the session: root has no KYC session to consume. The
    // challenge carries the whole flow, and re-submitting is governed by its
    // five-attempt budget on the server — not by a client-side spent flag.)

    /** Guards `runMatch` against overlapping runs. See the note there. */
    const matchInFlight = useRef(false);
    /** The comparison currently in flight, so the finaliser can wait for it. */
    const matchPendingRef = useRef<Promise<unknown> | null>(null);
    /**
     * The captured face `runMatch` actually used — from memory, or refetched
     * from the backend after a reload.
     *
     * The enrolment below needs the SAME image the comparison ran on, and after
     * a refresh that is not `livenessResult`, which is gone. A ref because it is
     * resolved inside an async run and nothing renders from it.
     */
    const resolvedFaceRef = useRef<string | null>(null);
    /**
     * Set when `runMatch` refused before comparing — no face, no ID image — and
     * already said why. The finaliser must then stay quiet: it would otherwise
     * overwrite that specific message with the generic one.
     */
    const failedEarlyRef = useRef(false);

    const handleFailure = useCallback((msg?: string) => {
        // NOTE: do NOT increment the attempt count here. A failed face
        // detection / compare is not a "try" — the count is bumped once per
        // actual submit (see finaliseAfterAnimation). The final block/decision
        // is owned by the NestJS backend, never the client.
        setMatchState('failed');
        // The server's own words when it gave any, otherwise ours. Its
        // message is not translated — it is a backend string — so it is shown
        // as sent rather than guessed at.
        setServerMessage(msg ?? null);
        setSubtitleKey('matchWrong');
    }, []);

    const finaliseAfterAnimation = useCallback(async () => {
        // Wait for the comparison if it has not landed yet. The animation is a
        // minimum duration for the sake of the person watching, not a deadline
        // for AWS — so a request still in flight is waited on rather than
        // written off. Only a cycle with no request at all is a real failure.
        let data = apiResultRef.current;
        if (!data && matchPendingRef.current) {
            await matchPendingRef.current;
            data = apiResultRef.current;
        }
        if (failedEarlyRef.current) return;
        if (!data) {
            console.error('[FaceMatch] no compare result when the animation finished');
            handleFailure();
            return;
        }
        if (data.status === 'success') {
            const score = data.matchScore ?? 90;
            setMatchResult({
                isMatch: true,
                confidence: score / 100,
                similarity: score,
                verdict: 'pass',
                errorMessage: null,
            });
            // ⚠️ NOT done yet — and this is the whole point of the ordering.
            //
            // A passing COMPARE is not a passing ENROLMENT. The comparison here
            // runs against `passThreshold`, which is 0, so it passes on any two
            // images with a detectable face; the backend then applies the real
            // threshold and can refuse. Announcing "Done" here and printing a
            // failure a few seconds later is what that gap looked like on
            // screen. The success state is set below, after the enrolment has
            // actually been accepted — and by then the redirect to the device
            // step is usually already in flight, which is the honest signal
            // that it worked.
            // The face the comparison ran on — which after a reload is the
            // refetched copy, not `livenessResult`. Reading state here is what
            // made a reloaded page skip the submit and report a mismatch.
            const selfie = livenessResult?.faceImageData ?? resolvedFaceRef.current;

            if (idDocument && selfie) {
                // ── Two calls, and no KYC session ────────────────────────────
                //
                // The images go to the WORKER, which analyses them and commits
                // what it measured to POST /v1/kyc/submit over a signed
                // channel; the backend decides and mints a single-use
                // stepToken, and only THAT is posted to
                // /v1/auth/identity-document. The images never reach the auth
                // path — posting them there now answers 422.
                //
                // What this is NOT is RDB's flow: three uploads to
                // /media/upload/direct, a country lookup against /countries,
                // then URLs posted to /kyc/submit. All of those 404 here, and
                // the first symptom was this screen dying on "session start
                // failed: Unauthorized", because /session is guarded by an
                // access token that does not exist mid sign-in.
                //
                // There is no KYC session to start at all: the challenge
                // carries the flow, which is why nothing here fetches one.
                // See `backend docs/sign-in-and-sessions/from-backend/2026-09-30-root-first-sign-in.md` §5.
                //
                // The action redirects on success — applyStage() routes on
                // whatever stage the backend named, so there is no navigation
                // to write here and no 'success' step on this path.
                //
                // With device verification off that answer is COMPLETED with
                // the tokens, and the administrator lands in the dashboard.
                // It used to be DEVICE_REQUIRED and the passkey screen. Which
                // one arrives is the server's business, not this screen's —
                // do not hard-code either.
                if (!onEnroll) {
                    // No enrolment seam supplied. Loud in the console, because
                    // the alternative is a screen that looks like it verified
                    // somebody and stored nothing.
                    console.error('[FaceMatch] no onEnroll seam supplied');
                    handleFailure();
                    return;
                }

                const result = await onEnroll({
                    idDocument,
                    selfie,
                    selfieVsIdScore: score,
                    /*
                     * Accepted — hold the screen for three seconds and say so.
                     *
                     * This is the only point in the flow where the answer is
                     * certain AND this screen still exists; a moment later the
                     * Server Action redirects and the route is gone. See
                     * `onAccepted` on EnrolmentInput for why the pause has to
                     * be opened from inside the enrolment rather than around
                     * it.
                     *
                     * The state goes to `success` at the same time, so the
                     * frame's border turns green under the celebration and the
                     * status line stops saying the comparison is running.
                     */
                    onAccepted: () => {
                        setMatchState('success');
                        setServerMessage(null);
                        setSubtitleKey('matchDone');
                        setCelebrating(true);
                        return new Promise<void>((resolve) =>
                            setTimeout(resolve, CELEBRATION_MS),
                        );
                    },
                    // Optional-chained: after a reload the selfie comes from
                    // the backend and `livenessResult` is null, so the
                    // confidence from that run is simply not available here.
                    // The backend already has it — the Worker committed it with
                    // the face — so omitting it costs nothing.
                    livenessConfidence: livenessResult?.metrics?.confidence,
                });

                // Only reached when the caller did NOT redirect — i.e. it
                // failed.
                //
                // The backend's reason goes to the CONSOLE, never to the
                // screen. It is written for whoever is integrating — "selfie
                // below threshold", a correlation id, a validation field — and
                // on a sign-in screen it is at best noise and at worst a
                // description of how close an attacker got. One fixed line
                // here; the detail stays where it is useful.
                if (result?.error) {
                    console.error('[FaceMatch] enrolment refused:', result.error);
                    handleFailure();
                    return;
                }

                // Accepted. Usually unreachable, because the action redirects
                // to the device step by throwing — but shown when it does
                // return, so "Done" is only ever true.
                setMatchState('success');
                setServerMessage(null);
                setSubtitleKey('matchDone');
            } else {
                console.warn('[FaceMatch] Skipping submit — missing:', {
                    hasIdDocument: !!idDocument,
                    hasFace: !!selfie,
                });

                // ⚠️ A MISSING FRAME IS NOT A FAILED MATCH, and saying so was a
                // lie the user could not argue with.
                //
                // `livenessResult` is React state holding a ~300KB data URL, so
                // a page refresh anywhere in enrolment drops it. This branch
                // then ran and the screen announced "ID Matching With Your Photo
                // Not Correct" — accusing somebody's face of not being their
                // face, when what actually happened is that we lost the
                // photograph and never compared anything at all.
                //
                // Nothing was submitted and nothing was judged, so the honest
                // message names the refresh. Recovery is still a restart: the
                // frame only exists in this tab, and re-opening the link is what
                // rebuilds the sequence. That changes when the backend stores
                // step data by token — see docs/kyc/step-restore.md — and this
                // whole branch becomes unreachable.
                handleFailure(
                    selfie
                        ? undefined
                        : 'Your photo could not be loaded. Open your access link again to restart.',
                );
            }
        } else {
            setMatchResult({
                isMatch: false,
                confidence: 0,
                similarity: 0,
                verdict: 'fail',
                errorMessage: data.message ?? t('matchNoMatch'),
            });
            // Same rule as above: the service's own wording goes to the
            // console, the screen gets the one fixed line.
            if (data.message) console.error('[FaceMatch] compare failed:', data.message);
            handleFailure();
        }
    }, [handleFailure, setMatchResult, goTo]);

    const runMatch = useCallback(async () => {
        // One comparison at a time.
        //
        // `reactStrictMode` double-invokes the mount effect in dev, so this
        // fired twice within the same millisecond — and each call clears
        // `apiResultRef` on entry. The second clear lands while the first
        // cycle's animation is finishing, `finaliseAfterAnimation` reads a null
        // ref, and the screen reports "Face match timed out" for a request that
        // answered in under a second. The retry button can produce the same
        // overlap with a double tap.
        if (matchInFlight.current) return;
        matchInFlight.current = true;

        setMatchState('matching');
        setServerMessage(null);
        setSubtitleKey('matchComparing');
        setAnimDone(false);
        hasFinalisedRef.current = false;
        apiResultRef.current = null;
        failedEarlyRef.current = false;

        /*
         * ⚠️ THE PENDING PROMISE COVERS THE WHOLE RUN — the face refetch as well
         * as the comparison — and it is published BEFORE the first await.
         *
         * It used to be set only once the compare request went out. On a first
         * enrolment `livenessResult` is gone (the face step was a different
         * page), so the face is refetched first — and over a slow link that
         * took ten seconds, longer than the whole animation. The finaliser then
         * found no request at all, declared the match failed, and the compare
         * went out a second later and SUCCEEDED, to nobody (observed
         * 2026-10-03: "always fails the first time, passes on a rescan").
         */
        const run = (async () => {
            /**
             * The captured face — from memory, or refetched from the backend.
             *
             * ⚠️ The refetch is what makes a REFRESH survivable. `livenessResult`
             * is React state holding the frame, and a reload destroys it, so this
             * guard used to fail with `hasLiveFace: false` on a screen that was
             * visibly SHOWING the face — because the picture came from the stored
             * copy while the comparison still demanded the lost bytes.
             *
             * `/api/face-capture` serves that same stored image from our own
             * origin, so it can simply be fetched back. It is the frame Rekognition
             * judged, committed by the Worker — if anything a better source than
             * the browser's own copy, which was only ever the still it displayed.
             */
            let liveFace = livenessResult?.faceImageData ?? '';
            if (!liveFace && storedFaceSrc) {
                try {
                    liveFace = await fetchStoredFace();
                } catch (err) {
                    console.error('[FaceMatch] could not refetch the stored face:', err);
                }
            }
            resolvedFaceRef.current = liveFace || null;

            const idFace = idDocument?.idFaceImageData || idDocument?.frontImageData || '';

            if (!liveFace || !idFace) {
                console.error('[FaceMatch] missing face or ID image', {
                    hasLiveFace: Boolean(liveFace),
                    hasIdFace: Boolean(idFace),
                });
                // Name the cause. A missing FACE after a reload is not "your face
                // does not match your ID" — nothing was compared.
                failedEarlyRef.current = true;
                handleFailure(
                    !liveFace
                        ? 'Your photo could not be loaded. Open your access link again to restart.'
                        : undefined,
                );
                return;
            }

            // Fire AWS CompareFaces in parallel with the 10s animation.
            // This was a raw fetch, so an access token that expired during the
            // verification flow failed the match outright; api.kyc refreshes and
            // retries. It also never throws, so the catch is gone.
            // The request is kept as a PROMISE, not just as a result.
            //
            // The animation is a floor, not a guarantee: it can finish while this
            // call is still out — a slow network, a cold Rekognition call, a phone
            // that throttled the tab. Reading only the settled result meant
            // `finaliseAfterAnimation` saw `null` and reported the match as timed
            // out, discarding a request that then answered fine a moment later.
            // Holding the promise lets the finaliser WAIT for the answer it
            // already asked for instead of giving up on it — see `run` above.
            const res = await api.kyc.compareFace({
                selfieImageData: liveFace,
                idFaceImageData: idFace,
            });
            apiResultRef.current = res.ok ? res.data : { status: 'error', message: res.error.message };
        })().finally(() => {
            matchInFlight.current = false;
        });
        matchPendingRef.current = run;
        await run;
    }, [livenessResult, idDocument, handleFailure, storedFaceSrc]);

    useEffect(() => {
        runMatch();
    }, []);

    // Drive the comparison animation: every 2s a new cycle (1s ID visible, 1s
    // face visible). During the ID-visible second, fire 3 frame-flashes 300ms apart.
    //
    // The cycles do not begin immediately. For FACE_ONLY_MS the captured face
    // sits alone, so the person recognises themselves before anything is
    // compared against them — the ID sliding in then reads as an act rather
    // than as two images that were always on screen together.
    useEffect(() => {
        if (matchState !== 'matching') return;
        const start = Date.now();
        const openTimer = window.setTimeout(() => setComparing(true), FACE_ONLY_MS);
        const cycleMs = OPACITY_STEP_MS * 2; // 2000 ms per cycle
        const flashGap = OPACITY_STEP_MS / FRAME_FLASHES_PER_CYCLE; // ≈ 333 ms

        const flashTimers: number[] = [];
        const cycleInterval = window.setInterval(() => {
            // Schedule the 3 flashes at the start of every cycle (when ID is opaque).
            for (let i = 0; i < FRAME_FLASHES_PER_CYCLE; i++) {
                const t1 = window.setTimeout(() => setFrameFlashOn(true), i * flashGap);
                const t2 = window.setTimeout(
                    () => setFrameFlashOn(false),
                    i * flashGap + FRAME_FLASH_MS,
                );
                flashTimers.push(t1, t2);
            }
        }, cycleMs);
        // Fire the first flash burst immediately
        for (let i = 0; i < FRAME_FLASHES_PER_CYCLE; i++) {
            const t1 = window.setTimeout(() => setFrameFlashOn(true), i * flashGap);
            const t2 = window.setTimeout(
                () => setFrameFlashOn(false),
                i * flashGap + FRAME_FLASH_MS,
            );
            flashTimers.push(t1, t2);
        }

        const stopTimer = window.setTimeout(() => {
            window.clearInterval(cycleInterval);
            flashTimers.forEach(window.clearTimeout);
            setAnimDone(true);
        }, TOTAL_ANIM_MS);

        return () => {
            window.clearTimeout(openTimer);
            window.clearInterval(cycleInterval);
            window.clearTimeout(stopTimer);
            flashTimers.forEach(window.clearTimeout);
            const elapsed = Date.now() - start;
            void elapsed; // keep linter happy; useful when debugging timing
        };
    }, [matchState]);

    const hasFinalisedRef = useRef(false);
    // Once the animation completes, look at the API result and decide.
    // Guard with a ref so the effect never fires twice even if finaliseAfterAnimation
    // changes identity after the first state update (which would cause an infinite loop).
    useEffect(() => {
        if (!animDone || hasFinalisedRef.current) return;
        hasFinalisedRef.current = true;
        finaliseAfterAnimation();
    }, [animDone]); // eslint-disable-line react-hooks/exhaustive-deps

    /*
     * The frame's edge (2026-12-03). While matching it carries no colour of its
     * own — the moving AI light (AiScanRing) is the edge. On the verdict a thin
     * line in the verdict colour fades in with a soft glow outside it, both on
     * one long ease, so the result arrives as light rather than a hard stroke.
     */
    const borderColor =
        matchState === 'success' ? '#34D317' : matchState === 'failed' ? '#FF5F61' : 'transparent';
    const frameShadow =
        matchState === 'success'
            ? '0 0 0 0.25rem rgb(52 211 23 / 0.14), 0 0.75rem 2.25rem -0.5rem rgb(52 211 23 / 0.45)'
            : matchState === 'failed'
              ? '0 0 0 0.25rem rgb(255 95 97 / 0.12), 0 0.75rem 2.25rem -0.5rem rgb(255 95 97 / 0.4)'
              : '0 0 0 0 transparent, 0 0.75rem 2.25rem -0.5rem rgb(56 140 255 / 0.25)';

    /**
     * What to DRAW. Falls back to the stored capture so a refresh shows a face
     * instead of a grey "Face Photo" box, and carries the look whichever source
     * it came from — so the picture beside the document is the one the person
     * posed for, not a harsher twin of it. See `useFacePhoto`.
     *
     * ⚠️ NOT WHAT GETS SUBMITTED, for three reasons now.
     *
     * The enrolment above still requires `livenessResult.faceImageData` — the
     * real bytes — because one of these sources is a URL, and a URL posted as
     * `selfie` is not an image. So a reloaded page can show you your face and
     * still, correctly, refuse to submit a capture it does not have.
     *
     * The look is the other two: skin smoothing attenuates exactly the
     * mid-frequency band CompareFaces reads, and the portrait blur softens the
     * boundary at the hair and jaw. Perfectly good to look at, and not
     * something to score a face on. `runMatch` above builds its OWN `liveFace`
     * from `faceImageData` / `fetchStoredFace()` — the untouched bytes — and
     * that is the one CompareFaces is given.
     *
     * ⚠️ Named `facePhoto`, not `liveFace`, deliberately. Both existed as
     * `liveFace` in this one component: the evidence inside `runMatch` and the
     * picture out here. Different scopes, so it compiled, but the two now
     * differ in a way that matters — one is retouched — and a later edit that
     * reached for the wrong one would quietly hand a smoothed face to a
     * comparison. Different things, different names.
     */
    const facePhoto = useFacePhoto(livenessResult, storedFaceSrc);
    const idImage = idDocument?.frontImageData || idDocument?.idFaceImageData;
    /**
     * The face as a wireframe, worn while matching and on the verdict — the same mark the face
     * check's own pass wears. Read up front, while the comparison runs, so it
     * is ready the instant acceptance lands rather than appearing a beat late.
     */
    const successMesh = useStillMesh(facePhoto ?? null);

    return (
        // `overflow-y-auto` is the last resort, the same one IDSummaryScreen
        // has: if the elastic space runs out the screen scrolls rather than
        // pushing Rematch off the bottom edge. At 932 there is slack, so nothing
        // scrolls and the frame is untouched.
        //
        // ⚠️ `px-20`, not the `px-40` this carried. On the 430 canvas that left
        // a 350 content box holding a `w-390` button — 40 over, running off the
        // side. IDSummaryScreen, which this screen is otherwise a twin of, has
        // always been `px-20`; the buttons were copied across and the padding
        // was not.
        <div className="thin-scroll items-center flex min-h-0 h-full flex-col overflow-y-auto bg-white px-20">
            <ExitConfirmDialog
                open={showExitDialog}
                onCancel={() => setShowExitDialog(false)}
                onConfirm={() => router.push('/home')}
            />

            {/*
              ── The comparison frame is rigid; the white space gives ─────────
              350 x 400 on every viewport. Everything on this screen carries
              `shrink-0` so a short screen cannot take its shortfall out of the
              frame — a flex item shrinks by default, and the tallest item is
              always the first thing the browser reaches for.

              The margins are split rigid + elastic for the reason spelled out
              in IDSummaryScreen: flexbox freezes whatever hits zero and re-splits
              the remainder among the survivors, so the last spacer standing
              absorbs everything and a margin meant to give a little collapses
              entirely. 56 + 44 at the top, 24 + 11 at the foot — still the 100
              and 35 the frame asks for. Shares total 1: 0.25 top, 0.65 on the
              150 above the buttons, 0.10 at the foot.
            */}
            <FlexSpace size={100} share={0} />
            <FlexSpace size={44} share={0.25} />

            <h1 className="fz-25 leading-none font-bold text-center text-[#1D1D1D] mb-5 shrink-0">
                {t('identityTitle')}
            </h1>
            {/*
              ⚠️ No `whitespace-nowrap`. This line is not always the short
              status it was designed around — when the backend sends its own
              message it can be a full sentence, and a nowrap line that long
              overflows the container in BOTH directions, running under the
              logo above and off the edge beside it. Wrapping is the only
              behaviour that is correct for every message it can be handed.

              `w-full` so the wrap happens at the content width rather than at
              whatever the flex row happens to be.
            */}
            <div className="flex w-full max-w-300 shrink-0 flex-wrap items-center justify-center gap-x-8 gap-y-4 mb-11">
                {/* `<Icon>`, not `<Image src={svg}>`: the glyphs live in
                    /public/icons and are recoloured by the mask (AGENTS.md §5).
                    Decorative here — the sentence beside them says it. */}
                <Icon name="kyc/face_detect" width={16} height={16} alt="" />
                <Icon name="kyc/id_detect" width={16} height={16} alt="" />
                <span className="fz-12 text-center leading-normal font-medium text-[#1D1D1D]">
                    {serverMessage ?? t(subtitleKey)}
                </span>
            </div>

            {/* Comparison stage: face (back) and ID (front, fading) on the same canvas */}
            <div
                // 280 x 320 — four fifths of the 350 x 400 it was. The screen
                // has more to say than the camera screens do (a status line
                // that can run to a sentence, a review banner, two buttons),
                // and the stage was taking room from all of it. The ID overlay
                // below is scaled by the same fifth so the composition inside
                // is unchanged.
                //
                // `shrink-0` holds it at exactly that everywhere. It is
                // the whole point of the screen — the user is being shown the
                // two images that were compared — so it is the one thing that
                // must not be resized to make room.
                //
                // LTR in every language, the same exception the camera frames
                // take (see IDCaptureScreen and FaceLivenessScreen). What is
                // inside is a photograph and a scanned card pinned to it at
                // measured offsets, plus the bracket that marks the face on
                // that card — an arrangement of images, not a line of reading.
                // Mirrored, the ID slides to the far side of the frame and the
                // bracket lands on the wrong part of the document. The screen's
                // own copy is outside this box and still mirrors.
                dir="ltr"
                className="relative mx-auto shrink-0 overflow-hidden rad-30 w-300 h-350 bg-[#E9EEEE]"
                style={{
                    border: `0.09375rem solid ${borderColor}`,
                    backgroundClip: 'padding-box',
                    boxShadow: frameShadow,
                    transition:
                        'border-color 900ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 900ms cubic-bezier(0.22, 1, 0.36, 1)',
                }}
            >
                {/* User face. Never a "Face Photo" label (2026-12-03): until the
                    picture is ready — a refetch after a reload, the look still
                    being applied — the frame shimmers, and the photo fades in
                    over it. Keyed on the source so the retouched version
                    arriving after the raw one crossfades instead of swapping. */}
                <AnimatePresence>
                    {!facePhoto && (
                        <motion.div
                            key="face-skeleton"
                            aria-hidden
                            className="skeleton absolute inset-0"
                            initial={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: 0.5 }}
                        />
                    )}
                </AnimatePresence>
                <AnimatePresence initial={false}>
                    {facePhoto && (
                        <motion.img
                            key={facePhoto}
                            src={facePhoto}
                            alt=""
                            // Flipped from the same constant as IntroScreen and
                            // LivenessVerdict — see MIRROR_CLASS. Display only:
                            // what `runMatch` posts as `selfie` is built
                            // separately from the untouched bytes.
                            className={`absolute inset-0 w-full h-full object-cover ${MIRROR_CLASS}`}
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
                        />
                    )}
                </AnimatePresence>

                {/* The AI focus blur for EVERY state now (2026-12-03), the same
                    look the live camera and the ID scan have: it locks onto the
                    face as the screen opens, breathes while the comparison runs,
                    and settles on the verdict. One element across all states, so
                    the verdict arriving is a settle, never a swap. The glass
                    wave that was here is gone. */}
                {facePhoto && (
                    <FaceFocusBlur
                        src={facePhoto}
                        mesh={successMesh}
                        box={{ w: 300, h: 350 }}
                        scanning={matchState === 'matching'}
                        veiled={matchState === 'success' || matchState === 'failed'}
                        className={MIRROR_CLASS}
                    />
                )}

                {/* The scan line as a wiper while matching (2026-12-03): the
                    photo blurred, the line clearing it as it passes and the blur
                    flowing back in behind — see ScanSweep. Over the focus blur,
                    under the tint and the mesh; the line itself rides on top. */}
                <ScanSweep src={facePhoto} on={matchState === 'matching'} className={MIRROR_CLASS} />

                {/* While matching, a soft dark tint over the photo, so the mesh
                    reads clearly and the raw picture recedes; it lifts on the
                    verdict and hands the face back. */}
                <AnimatePresence>
                    {facePhoto && matchState === 'matching' && (
                        <motion.div
                            key="face-tint"
                            aria-hidden
                            className="pointer-events-none absolute inset-0"
                            style={{
                                background:
                                    'radial-gradient(ellipse at 50% 42%, rgb(8 18 40 / 0.28) 0%, rgb(8 18 40 / 0.42) 70%)',
                            }}
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
                        />
                    )}
                </AnimatePresence>

                {/* The face mesh (2026-12-03) — the same 3D web the face check
                    wears (VerdictMesh): it builds out from the centre of the
                    face while the comparison runs, sweeps green or red when the
                    result lands, and on a pass dissolves to give the face back.
                    Not remounted between states, so the web the person is
                    wearing is the one that turns colour. Below the ID card. */}
                {successMesh.ready && (
                    <VerdictMesh
                        phase={
                            matchState === 'success' ? 'passed' : matchState === 'failed' ? 'failed' : 'checking'
                        }
                        mesh={successMesh}
                        beam={false}
                        leaveOnFail
                    />
                )}

                {/* The AI at work, as light round the edge — while matching. */}
                <AiScanRing on={matchState === 'matching'} />

                {/* The stars, while the model is working — twenty of them, five
                    to seven alight at a time. See SparkField: same glyph, same
                    gleam and same coupling of size to rotation as the AI mark,
                    spread over the frame rather than stacked in the middle of
                    it.

                    Above the glass and below the ID card, for the same reason
                    the pane is: what the card says has to stay readable, and a
                    star drifting over a birth date is noise on the one thing
                    the user might actually want to check.

                    Only while `matching`. They mean "a model is going over this
                    photograph" — true for exactly as long as that is running,
                    and a decoration the moment it is not. */}
                <AnimatePresence>
                    {matchState === 'matching' && (
                        <motion.span
                            key="sparks"
                            aria-hidden
                            className="pointer-events-none absolute inset-0"
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
                        >
                            <SparkField />
                        </motion.span>
                    )}
                </AnimatePresence>

                {/* The send-off — the SAME pass the face check shows (see
                    LivenessVerdict): the mesh on the face turning green in one
                    sweep, the green light out of the centre and the green edge
                    on the frame, with the Face ID glyph only when no mesh could
                    be built. One success animation for the whole identity flow;
                    this screen's own double green wash and star burst were
                    replaced by it.

                    Above everything in the frame — the ID card, the scan line,
                    the glass — because for these seconds it IS the screen.

                    ⚠️ ONLY AFTER ACCEPTANCE (`celebrating` is set from the
                    enrolment's `onAccepted`). A passing COMPARE is not a
                    passing ENROLMENT — the comparison here runs at a threshold
                    of zero and the Worker applies the real one — so showing a
                    pass on the comparison would announce a result that can
                    still be refused. */}
                {/* The green light out of the centre only (2026-12-03) — not
                    VerdictMark's inset ring: that ring is square-cornered under
                    this rounded frame and doubled the frame's own green border
                    into thick blobs at the corners. The frame's border and its
                    soft glow carry the edge instead (see `frameShadow`). */}
                {celebrating && (
                    <span
                        aria-hidden
                        className="verdict-unlock pointer-events-none absolute inset-0 z-30"
                        style={{ '--verdict-color': VERDICT_PASS } as React.CSSProperties}
                    />
                )}

                {/* ID image — slides up into place, then crossfades over the
                    face every cycle; on the verdict it eases away instead of
                    vanishing. */}
                <AnimatePresence>
                {idImage && matchState === 'matching' && comparing && (
                    <motion.div
                        key="id-card"
                        className="absolute z-10 w-224 h-126 bottom-9 start-28"
                        initial={{ opacity: 0, y: 16, scale: 0.96 }}
                        animate={{ opacity: 1, y: 0, scale: 1 }}
                        exit={{ opacity: 0, y: 10, scale: 0.97 }}
                        transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
                    >
                    <motion.div
                        className="h-full w-full"
                        animate={{ opacity: [1, 1, 0.55, 0.55, 1] }}
                        transition={{
                            duration: 2,
                            ease: 'easeInOut',
                            times: [0, 0.4, 0.6, 0.85, 1],
                            repeat: Infinity,
                        }}
                    >
                        <img
                            src={idImage}
                            alt="ID"
                            className="w-full h-full object-cover bg-[#E9EEEE]"
                        />

                        {/* Small face frame on the ID — flashes 3× during each cycle.
                            Position approximates a typical ID layout (left-third). */}
                        <AnimatePresence>
                            {frameFlashOn && (
                                <motion.div
                                    initial={{ opacity: 0, scale: 0.94 }}
                                    animate={{ opacity: 1, scale: 1 }}
                                    exit={{ opacity: 0, scale: 0.94 }}
                                    transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                                    className="absolute pointer-events-none"
                                    style={{
                                        top: '22%',
                                        left: '8%',
                                        width: '28%',
                                        height: '46%',
                                        borderRadius: '0.375rem',
                                    }}
                                >
                                    <div className="absolute inset-0 rad-6" />
                                    {/* ID camera-style corner brackets */}
                                    <span
                                        className="absolute"
                                        style={{
                                            top: -2,
                                            left: -2,
                                            width: 14,
                                            height: 14,
                                            borderTop: '3px solid #FFD700',
                                            borderLeft: '3px solid #FFD700',
                                            borderRadius: '8px 0 0 0',
                                        }}
                                    />
                                    <span
                                        className="absolute"
                                        style={{
                                            top: -2,
                                            right: -2,
                                            width: 14,
                                            height: 14,
                                            borderTop: '3px solid #FFD700',
                                            borderRight: '3px solid #FFD700',
                                            borderRadius: '0 8px 0 0',
                                        }}
                                    />
                                    <span
                                        className="absolute"
                                        style={{
                                            bottom: -2,
                                            left: -2,
                                            width: 14,
                                            height: 14,
                                            borderBottom: '3px solid #FFD700',
                                            borderLeft: '3px solid #FFD700',
                                            borderRadius: '0 0 0 8px',
                                        }}
                                    />
                                    <span
                                        className="absolute"
                                        style={{
                                            right: -2,
                                            bottom: -2,
                                            width: 14,
                                            height: 14,
                                            borderRight: '3px solid #FFD700',
                                            borderBottom: '3px solid #FFD700',
                                            borderRadius: '0 0 8px 0',
                                        }}
                                    />
                                </motion.div>
                            )}
                        </AnimatePresence>
                    </motion.div>
                    </motion.div>
                )}
                </AnimatePresence>
            </div>

            {matchState === 'review' && (
                <div className="mt-20 mx-auto max-w-300 rad-12 border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-16 py-12 text-center">
                    <p className="fz-12 text-center leading-normal font-medium text-[#92400E]">
                        {t('matchReview')}
                    </p>
                </div>
            )}
            {matchState === 'failed' && (
                <p className="fz-12 max-w-300 shrink-0 text-center leading-normal text-[#1D1D1D] mt-12 mb-20">
                    {t('matchFailed')}
                </p>
            )}

            <FlexSpace size={150} share={0.75} />

            {matchState === 'failed' && (
                // The stray `flex-1` that used to open this block is gone: a
                // growing spacer inside a `mt-auto` block fights the very
                // alignment that block exists to do.
                <div className="mt-auto flex shrink-0 items-center flex-col justify-end">
                    <button
                        onClick={() => {
                            resetSession();
                            goTo('intro', -1);
                        }}
                        // mb-12 — the flow-wide gap between a button and the
                        // text link under it. The pair is one control with a
                        // secondary way out, not two sections.
                        className="mb-12 w-390 h-60 py-16 rad-20 border border-dashed border-[#5D5C5D]/50 text-[#1D1D1D] fz-16 font-medium"
                    >
                        {t('matchTryAgain')}
                    </button>
                    {/* <button
                        onClick={() => runMatch()}
                        title={t('matchRetry')}
                        aria-label={t('matchRetry')}
                        className="flex h-36 w-36 items-center justify-center rad-12 border border-[#5D5C5D]/40 text-[#4D84FF] transition-colors hover:border-[#4D84FF]"
                    >
                        <Icon name="kyc/retry" size={18} mask />
                    </button> */}
                </div>
            )}
            {/* 12 from the foot, STATIC — the flow-wide rule. */}
            <FlexSpace size={12} share={0} />
        </div>
    );
}
