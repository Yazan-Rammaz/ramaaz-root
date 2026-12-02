import type { ReactNode } from 'react';
import { BrandMark } from './BrandMark';

/**
 * Auth shell — full-bleed, with the rdb brand mark pinned top-start (not on the
 * KYC flow — see BrandMark). Individual
 * auth screens own their vertical layout (and the reserved on-screen-keyboard
 * space at the bottom).
 *
 * NOTE: the top-start mark size/inset is an assumption pending XD values.
 */
export default function AuthLayout({ children }: { children: ReactNode }) {
    return (
        // `h-full`, not `h-screen`. `h-screen` is `100vh`, which on iOS Safari
        // is the LARGE viewport — the height with the toolbar hidden — so the
        // foot of every auth screen would sit behind Safari's bar. `h-full`
        // inherits the body's `100svh` instead, which is the visible box.
        <div className="relative h-full overflow-hidden">
            {/* The rdb mark — on every sign-in screen except the KYC flow (BrandMark). */}
            <BrandMark />

            {children}
        </div>
    );
}
