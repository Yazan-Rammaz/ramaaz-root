'use client';

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react';
import { useTranslations } from 'next-intl';
import { Icon } from '@/components/ui/Icon';
import { CustomQRCode } from '@/components/ui/CustomQR';

const rem = (px: number) => `${px * 0.0625}rem`;

/** Height of the line above the code and of the retry below it. */
const SLOT = 20;
/** Space between each of them and the code. */
const GAP = 14;

/** The generating blur's range (px): it starts at the max and breathes down and back. */
const GEN_BLUR_MIN = 4;
const GEN_BLUR_MAX = 6;
/** One leg of the generating blur, max → min or back, and of the reveal (seconds). */
const GEN_LEG_S = 1.5;
/** The scan's blur at its farthest from the line — the same kind, a little lighter. */
const BLUR_SCANNED = 3;
/**
 * The scan's gradient, outermost first (2026-12-01): each layer is the code at
 * `blur` px, fully shown within `band` of the line and faded out over the next
 * `fade` (XD px). Beyond the last fade it is BLUR_SCANNED; at the line, sharp.
 *
 * SCAN_STEPS blur levels from sharp to BLUR_SCANNED (the code below them is the
 * last), each band wider than the one above it, and every fade long enough to
 * overlap the next band edges — so the blur rises with distance from the line
 * across SCAN_REACH. Fewer steps read as one blur with a clear stripe.
 *
 * ⚠️ Not evenly spaced in px of blur. Under ~1.5 px a blur barely shows, so even
 * steps looked sharp for half the reach and then heavy all at once. The blur
 * follows a square root of the distance instead: it starts to show right by the
 * line and keeps rising gently all the way out.
 */
const SCAN_STEPS = 20;
/** Sharp within this of the line (XD px). */
const SCAN_CORE = 4;
/** At BLUR_SCANNED from this far from the line (XD px). */
const SCAN_REACH = 220;
// SCAN_STEPS layers of their own, every one a different blur, over the code at
// BLUR_SCANNED.
const SCAN_LAYERS = Array.from({ length: SCAN_STEPS }, (_, i) => {
    // Outermost (most blurred) first; the last is the sharp one at the line.
    const t = (SCAN_STEPS - 1 - i) / SCAN_STEPS;
    return {
        blur: Number((BLUR_SCANNED * Math.sqrt(t)).toFixed(2)),
        band: SCAN_CORE + (SCAN_REACH - SCAN_CORE) * t,
        fade: 28,
    };
});

/** How long each instruction stays STILL before the next slides in. */
const TIP_MS = 2000;

/**
 * The slide, in two halves that never overlap (2026-12-01). It was both lines
 * crossing the full width at once on the iOS curve, which starts abruptly: two
 * sentences passing through each other mid-frame. Now the old one drifts a short
 * way right as it fades, THEN the new one drifts in from the left — short travel,
 * soft curves on both ends.
 */
const SLIDE_DISTANCE = '1.5rem';
const SLIDE_OUT = { duration: 0.45, ease: [0.4, 0, 1, 1] as const };
const SLIDE_IN = { duration: 0.6, ease: [0, 0, 0.2, 1] as const };
/** The whole swap, out then in — added to TIP_MS so each line is still for its full TIP_MS. */
const SWAP_MS = (SLIDE_OUT.duration + SLIDE_IN.duration) * 1000;

/**
 * The instructions over a code that is ready to scan, one at a time (2026-12-01):
 * each stays TIP_MS, then drifts out to the right and the next drifts in from the left,
 * round and round. While the pointer is over the frame (`paused`) the current one
 * stays put; when it leaves, that one gets its full TIP_MS again. The frame is
 * `dir="ltr"` in every language, so the direction is the same in Arabic.
 */
function HandoffTips({ paused }: { paused: boolean }) {
    const t = useTranslations('auth');
    const reduce = useReducedMotion();
    const tips = [t('handoffTip1'), t('handoffTip2'), t('handoffTip3'), t('handoffTip4')];
    const [index, setIndex] = useState(0);

    useEffect(() => {
        if (paused) return;
        const id = window.setTimeout(() => setIndex((i) => i + 1), TIP_MS + SWAP_MS);
        return () => window.clearTimeout(id);
    }, [paused, index]);

    return (
        <AnimatePresence initial={false} mode="wait">
            <motion.p
                key={index}
                role="status"
                aria-live="polite"
                className="absolute inset-0 truncate text-center fz-12 font-medium text-[#1D1D1D]"
                style={{ lineHeight: rem(SLOT), willChange: 'transform, opacity' }}
                initial={reduce ? { opacity: 0 } : { x: `-${SLIDE_DISTANCE}`, opacity: 0 }}
                animate={{ x: 0, opacity: 1, transition: SLIDE_IN }}
                exit={
                    reduce
                        ? { opacity: 0, transition: SLIDE_OUT }
                        : { x: SLIDE_DISTANCE, opacity: 0, transition: SLIDE_OUT }
                }
            >
                {tips[index % tips.length]}
            </motion.p>
        </AnimatePresence>
    );
}

/** The scan line fading in, before it moves. */
const SCAN_LINE_IN_MS = 500;
/** One trip of the line, top to bottom or back. */
const SCAN_LEG_MS = 2400;
/** The blur fading in, as the line turns back up for the first time. */
const SCAN_BLUR_IN_MS = 900;

/**
 * The scan, once the phone has read the code (2026-12-01) — in order, so the
 * step from waiting is gentle rather than everything at once:
 *
 *   1. the line fades in where it starts (SCAN_LINE_IN_MS);
 *   2. it makes its first trip down over the SHARP code (SCAN_LEG_MS);
 *   3. as it turns back up, the blur fades in (SCAN_BLUR_IN_MS), and from then
 *      on the line goes up and down with the code sharp only around it.
 *
 * Mounted only while scanned, so every scan starts again from step 1.
 *
 * The blur is a fully blurred copy of the code with sharper copies over it, each
 * shown only in a band around the line and fading out over a long soft edge — so
 * the code is sharp at the line and blurs with distance from it. All of them fade
 * in together, as one, over the sharp code beneath.
 *
 * ⚠️ Each copy clips ITSELF (rounded, overflow hidden) and blurs itself, exactly
 * like the code under it. Clipped by a wrapper instead, their blurred edges were
 * cut off hard while the code underneath faded softly, and their outlines showed
 * as they moved.
 */
/** The line's height over an ID card — half the QR code's (2026-12-02). */
const SCAN_LINE_THIN = 6;

export function ScanOverlay({ image, thin = false }: { image: string; thin?: boolean }) {
    const [blurOn, setBlurOn] = useState(false);
    useEffect(() => {
        const id = window.setTimeout(() => setBlurOn(true), SCAN_LINE_IN_MS + SCAN_LEG_MS);
        return () => window.clearTimeout(id);
    }, []);

    const copy = (blur: number, key: number | string, band?: { band: number; fade: number }) => (
        <span
            key={key}
            className={`overflow-hidden rad-12 ${band ? 'qr-scan-layer' : 'absolute inset-0'}`}
            style={
                {
                    filter: `blur(${blur}px)`,
                    ...(band && { '--clear': rem(band.band), '--ramp': rem(band.fade) }),
                } as CSSProperties
            }
        >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={image} alt="" className="h-full w-full" draggable={false} />
        </span>
    );

    return (
        <span
            aria-hidden
            className="qr-scan"
            // The line waits where it starts while it fades in, then sets off.
            style={{ animationDelay: `${SCAN_LINE_IN_MS}ms`, animationDuration: `${SCAN_LEG_MS}ms` }}
        >
            <span
                className="absolute inset-0"
                style={{ opacity: blurOn ? 1 : 0, transition: `opacity ${SCAN_BLUR_IN_MS}ms ease-in-out` }}
            >
                {copy(BLUR_SCANNED, 'base')}
                {SCAN_LAYERS.map((layer, i) => copy(layer.blur, i, layer))}
            </span>
            <span
                className="qr-scan-line"
                style={{ animationDuration: `${SCAN_LINE_IN_MS}ms`, ...(thin && { height: rem(SCAN_LINE_THIN) }) }}
            />
        </span>
    );
}

/**
 * The hand-off QR in the frame, from the first frame to the scan (2026-12-01).
 *
 * One layout for every moment, so the code never jumps: while it is being made the
 * SAME code is drawn under a still blur; when it is ready the blur lifts off the
 * same dots. The square is as large as the frame allows — the height left between
 * the instructions and the retry, never the width past the padding.
 *
 * It replaced a black frame with rings growing out of the middle, then a
 * "Preparing the code…" line, then a smaller code with steps under it.
 *
 *   generating  blurred, still
 *   ready       instructions slide across the top; the code's three black corners
 *               breathe (`qr-finder-breathe`, globals.css) — "point a camera here"
 *   scanned     the corners hold, and a scan line runs down the code until the
 *               phone's camera arrives
 */
export function HandoffQr({
    url,
    generating,
    scanned = false,
    onNewCode,
}: {
    /** The code's own URL, known from the start — drawn blurred until it is ready. */
    url: string | null;
    /** Still being made: blurred, and not to be scanned. */
    generating: boolean;
    /** The phone has read the code and is connecting. */
    scanned?: boolean;
    onNewCode: () => void;
}) {
    const t = useTranslations('auth');
    const reduce = useReducedMotion();

    /*
     * Which code is ON SCREEN, and the blur over it (2026-12-01).
     *
     * A new code does not replace the old one the moment it exists. While it is
     * being made the code already on screen — the old one, or nothing the first
     * time — starts at GEN_BLUR_MAX and breathes down to GEN_BLUR_MIN and back.
     * It never goes sharp, so the old code cannot be read. When the new one is ready,
     * the blur finishes rising to its peak, the new code is swapped in UNDER the
     * full blur, and the blur then clears to reveal it. So no code is ever seen
     * changing, and the new one first appears by coming into focus.
     *
     * Driven from here, not a CSS loop, because the swap has to wait for the peak.
     */
    // Starts at the max: the very first frame is already fully blurred.
    const blur = useMotionValue(GEN_BLUR_MAX);
    const filter = useTransform(blur, (v) => `blur(${v}px)`);

    const [shownUrl, setShownUrl] = useState<string | null>(null);
    /** The code whose reveal has finished — it is in focus and can be scanned. */
    const [settledUrl, setSettledUrl] = useState<string | null>(null);
    const shownRef = useRef<string | null>(null);
    /** Whether the code was being made on the previous pass — see the silent swap below. */
    const wasGeneratingRef = useRef(generating);

    useEffect(() => {
        const wasGenerating = wasGeneratingRef.current;
        wasGeneratingRef.current = generating;
        if (generating) {
            if (reduce) {
                blur.set(GEN_BLUR_MAX);
                return;
            }
            // Up to the max first (a sharp code on "New code" climbs there), then
            // max → min → max, round and round.
            let loop: ReturnType<typeof animate> | null = null;
            const toMax = animate(blur, GEN_BLUR_MAX, {
                duration: GEN_LEG_S * Math.max(0, (GEN_BLUR_MAX - blur.get()) / GEN_BLUR_MAX),
                ease: 'easeInOut',
                onComplete: () => {
                    loop = animate(blur, [GEN_BLUR_MAX, GEN_BLUR_MIN, GEN_BLUR_MAX], {
                        duration: GEN_LEG_S * 2,
                        ease: 'easeInOut',
                        repeat: Infinity,
                    });
                },
            });
            return () => {
                toMax.stop();
                loop?.stop();
            };
        }
        if (!url) return;
        /*
         * A code REFRESHED while it waited (useCameraHandoff, 2026-12-01): the old
         * one is replaced before its room expires. Swapped straight in — no blur,
         * no reveal — so nothing on screen seems to happen.
         */
        if (!wasGenerating && shownRef.current && url !== shownRef.current) {
            shownRef.current = url;
            setShownUrl(url);
            setSettledUrl(url);
            blur.set(0);
            return;
        }
        // The first code was on screen (blurred) from the start — see `displayUrl`.
        if (url === (shownRef.current ?? url)) {
            // Nothing to swap: just bring the code on screen into focus.
            shownRef.current = url;
            const clear = animate(blur, 0, {
                duration: reduce ? 0 : GEN_LEG_S * (blur.get() / GEN_BLUR_MAX),
                ease: 'easeInOut',
                onComplete: () => {
                    setShownUrl(url);
                    setSettledUrl(url);
                },
            });
            return () => clear.stop();
        }

        let down: ReturnType<typeof animate> | null = null;
        const reveal = () => {
            shownRef.current = url;
            setShownUrl(url);
            down = animate(blur, 0, {
                duration: reduce ? 0 : GEN_LEG_S,
                ease: 'easeInOut',
                onComplete: () => setSettledUrl(url),
            });
        };
        // Up to the peak — only as far as it still has to go — then swap and clear.
        const up = animate(blur, reduce ? 0 : GEN_BLUR_MAX, {
            duration: reduce ? 0 : GEN_LEG_S * Math.max(0, (GEN_BLUR_MAX - blur.get()) / (GEN_BLUR_MAX - GEN_BLUR_MIN)),
            ease: 'easeInOut',
            onComplete: reveal,
        });
        return () => {
            up.stop();
            down?.stop();
        };
    }, [generating, url, reduce, blur]);

    /*
     * The code drawn. The FIRST time there is no old code to blur, so the new one
     * is drawn from the moment its address exists — under the full blur, where it
     * cannot be read. Without this the card stood empty and white until the reveal.
     */
    const displayUrl = shownUrl ?? url;

    // In focus and not yet read: the only time the code can be scanned.
    const settled = !generating && !!url && settledUrl === url;
    const ready = settled && !scanned;

    // The pointer over the frame holds the current instruction (see HandoffTips).
    const [hovered, setHovered] = useState(false);

    /*
     * The code as ONE image, for the scan's blur layers (2026-12-01).
     *
     * They were SCAN_STEPS live copies of the SVG — about a thousand shapes each,
     * twenty times over — and mounting them at the scan froze the page for ~0.4 s
     * (a long task, measured). The code on screen is turned into a data URL once,
     * when the scan starts, and every layer draws that image: decoded once, cheap
     * to blur and mask.
     */
    const qrBoxRef = useRef<HTMLDivElement>(null);
    const [qrImage, setQrImage] = useState<string | null>(null);
    useLayoutEffect(() => {
        if (!scanned || !displayUrl) return;
        const svg = qrBoxRef.current?.querySelector('svg');
        if (svg) setQrImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.outerHTML)}`);
    }, [scanned, displayUrl]);

    // The line above and the retry below are the same height, with the same gap
    // to the code, so the space over it and under it is equal.
    return (
        <div
            className="flex h-full w-full flex-col items-center"
            style={{ gap: rem(GAP) }}
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
        >
            {/* The line's space is always kept, so the code is the same size in
                every phase; only the words come and go. Mounted only while the code
                can be scanned, so each new code starts again from the first step. */}
            <div className="relative w-full shrink-0 overflow-hidden" style={{ height: rem(SLOT) }}>
                {/* Fades out at the scan rather than vanishing. */}
                <AnimatePresence>
                    {ready && (
                        <motion.div
                            key="tips"
                            className="absolute inset-0"
                            exit={{ opacity: 0, transition: { duration: 0.4, ease: 'easeOut' } }}
                        >
                            <HandoffTips paused={hovered} />
                        </motion.div>
                    )}
                </AnimatePresence>
            </div>

            <div className="relative min-h-0 w-full flex-1">
                {/*
                  Centred ABSOLUTELY, not by the flex row it used to sit in. Its width
                  comes from its height (`aspect-square h-full`), and the row centred
                  it on a width it had not resolved yet, so the extra width spilled
                  out to the right: the code sat a few px off centre. The frame is
                  `dir="ltr"`, so `start` is the left here.
                */}
                <div className="absolute start-1/2 top-1/2 aspect-square h-full max-w-full -translate-x-1/2 -translate-y-1/2">
                    {/*
                      The code on screen, under the generating blur (above). Once it
                      is scanned the blur belongs to ScanOverlay, which fades it in
                      late.

                      ⚠️ The blur sits on the ROUNDED, CLIPPING box itself, not on
                      something inside it: that is what gives the generating look,
                      its soft edges included. Moved inside, the clip cut the blur
                      off hard at the edges and it looked like a different effect.
                    */}
                    <motion.div
                        aria-hidden={!settled || undefined}
                        ref={qrBoxRef}
                        className="absolute inset-0 overflow-hidden rad-12"
                        style={{ filter }}
                    >
                        {/* The old code while a new one is made; the first time, the new
                            one itself, under the full blur (see `displayUrl`). */}
                        {displayUrl && (
                            <CustomQRCode
                                value={displayUrl}
                                size={240}
                                fill
                                finderClassName={ready ? 'qr-finder-breathe' : undefined}
                            />
                        )}
                    </motion.div>

                    {/*
                      Read by the phone: a scan line goes down the code and back up
                      (`qr-scan`, globals.css) until the phone's camera arrives.

                      In order, so the change from waiting is gentle: the line fades
                      in, makes its first trip down over the sharp code, and only as
                      it turns back up does the blur fade in (ScanOverlay).
                    */}
                    {scanned && qrImage && <ScanOverlay image={qrImage} />}
                </div>
            </div>

            {/* A fresh code, once one is up. Hidden — not removed — while it is
                being made, so its space stays and the code does not move when it
                appears; `invisible` also takes it out of reach and of the tab order. */}
            <button
                type="button"
                onClick={onNewCode}
                aria-label={t('handoffNewCode')}
                title={t('handoffNewCode')}
                className={`flex shrink-0 items-center justify-center text-[#707070]${generating ? ' invisible' : ''}`}
                style={{ height: rem(SLOT) }}
            >
                <Icon name="kyc/retry" size={20} mask />
            </button>
        </div>
    );
}
