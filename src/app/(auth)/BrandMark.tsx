'use client';

import { usePathname } from 'next/navigation';
import { Icon } from '@/components/ui/Icon';

/**
 * The rdb mark, pinned top-start on the sign-in screens — but NOT on the KYC
 * flow (`/login/identity`: the face check, the ID, the summary, the match).
 * Its screens fill the space the mark sits in and covered most of it, so there
 * it only ever showed as a stray red shape; it is left out (2026-12-02).
 */
export function BrandMark() {
    const pathname = usePathname();
    if (pathname?.startsWith('/login/identity')) return null;

    return (
        // `z-10` is load-bearing: the mark is painted before the screen, and every
        // screen fills its box with `bg-white`, which would otherwise cover it.
        <div className="absolute top-30 start-30 z-10">
            <Icon name="auth/rdb" width={72} height={52} alt="Ramaaz Digital Banking" />
            {/* On a phone the titles span the width and start right here, so the word
                would sit on top of them: the mark alone there (the word stays for
                screen readers). */}
            <p className="text-[#388CFF] text-center mt-4 font-medium phone:sr-only">Root</p>
        </div>
    );
}
