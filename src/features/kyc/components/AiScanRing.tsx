'use client';

import { AnimatePresence, motion } from 'motion/react';

/**
 * The AI at work, drawn as light travelling round the frame's edge
 * (2026-12-03) — the iOS "Apple Intelligence" look: a soft multicolour glow
 * hugging the inside of the frame, slowly turning, with a thin bright line at
 * the very edge. CSS in globals.css (`.ai-scan-ring`).
 *
 * The colour turns by ROTATING a conic gradient on the compositor — no
 * per-frame repaint — inside a ring-shaped mask that takes the frame's own
 * corner radius (`border-radius: inherit`), so the corners stay round.
 *
 * Fades in and out on one long ease, so it arrives and leaves as light rather
 * than switching. Reduced motion: shown, not turning.
 */
export function AiScanRing({ on }: { on: boolean }) {
    return (
        <AnimatePresence>
            {on && (
                <motion.span
                    key="ai-scan-ring"
                    aria-hidden
                    className="ai-scan-ring pointer-events-none absolute inset-0 z-20"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
                >
                    <span className="ai-scan-ring__glow">
                        <span className="ai-scan-ring__spin" />
                    </span>
                    <span className="ai-scan-ring__line">
                        <span className="ai-scan-ring__spin" />
                    </span>
                </motion.span>
            )}
        </AnimatePresence>
    );
}
