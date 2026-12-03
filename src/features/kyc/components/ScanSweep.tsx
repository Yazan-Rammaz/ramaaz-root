'use client';

import { useEffect } from 'react';
import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react';

/** One pass of the line, top to bottom (s); it comes back the same way. */
const PASS_S = 2.6;
/** How far behind the line the clear band reaches, at full speed (% of height). */
const TRAIL = 38;
/** The blur the line wipes away (px). */
const BLUR_PX = 10;

/**
 * The scan line as a wiper (2026-12-03), FaceMatchScreen while matching: the
 * photo under a blur, and the line CLEARS it as it passes — sharp right at the
 * line, the blur flowing back in behind it. Every pass clears it again.
 *
 * The clear band's length follows the line's speed, so it shrinks to nothing as
 * the line slows into each turn and grows again on the way back: the band
 * changes sides with no jump.
 *
 * One motion value drives both the line and the mask, so they never drift
 * apart. The line moves by transform (compositor); the mask is a gradient
 * string. Reduced motion: nothing — the focus blur under it is enough.
 */
export function ScanSweep({ src, on, className = '' }: { src: string | null; on: boolean; className?: string }) {
    const reduce = useReducedMotion();
    return (
        <AnimatePresence>
            {on && !reduce && (
                <motion.span
                    key="scan-sweep"
                    aria-hidden
                    className="pointer-events-none absolute inset-0"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
                >
                    <Sweep src={src} className={className} />
                </motion.span>
            )}
        </AnimatePresence>
    );
}

function Sweep({ src, className }: { src: string | null; className: string }) {
    const p = useMotionValue(0);

    useEffect(() => {
        const run = animate(p, [0, 1, 0], { duration: PASS_S * 2, ease: 'easeInOut', repeat: Infinity });
        return () => run.stop();
    }, [p]);

    const lineY = useTransform(() => `${(p.get() * 99).toFixed(2)}%`);
    const mask = useTransform(() => {
        const at = p.get() * 99 + 0.4;
        const v = p.getVelocity();
        const len = TRAIL * Math.min(1, Math.abs(v) / (1.65 / PASS_S));
        const pos = (n: number) => `${n.toFixed(2)}%`;
        // Clear AT the line, back to full blur `len` behind it.
        return v >= 0
            ? `linear-gradient(to bottom, #000 0%, #000 ${pos(at - len)}, transparent ${pos(at)}, #000 ${pos(at + 1.5)}, #000 100%)`
            : `linear-gradient(to bottom, #000 0%, #000 ${pos(at - 1.5)}, transparent ${pos(at)}, #000 ${pos(at + len)}, #000 100%)`;
    });

    return (
        <>
            {src && (
                <motion.img
                    src={src}
                    alt=""
                    className={`absolute inset-0 h-full w-full object-cover ${className}`}
                    style={{
                        filter: `blur(${BLUR_PX}px) saturate(1.1)`,
                        maskImage: mask,
                        WebkitMaskImage: mask,
                    }}
                />
            )}
            {/* The line — above the mesh and the ID card. */}
            <motion.span className="absolute inset-0 z-20" style={{ y: lineY, willChange: 'transform' }}>
                <span
                    className="absolute start-0 end-0 top-0"
                    style={{
                        height: '1.5px',
                        background:
                            'linear-gradient(90deg, transparent 0%, rgba(122,168,255,0.95) 50%, transparent 100%)',
                        boxShadow: '0 0 8px 1px rgba(122,168,255,0.6)',
                    }}
                />
            </motion.span>
        </>
    );
}
