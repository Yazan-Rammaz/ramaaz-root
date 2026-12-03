'use client';

import { useEffect } from 'react';
import { preloadKycAssets } from '@/features/kyc/services/kycPreload';

/**
 * Starts `preloadKycAssets` once the page has loaded and the browser is idle
 * (2026-12-03). Mounted once, in the root layout, so it runs on every page.
 * Skipped when the person asked to save data.
 */
export function KycPreload() {
    useEffect(() => {
        const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
        if (conn?.saveData) return;

        let idle: number | ReturnType<typeof setTimeout> = 0;
        const go = () => {
            if ('requestIdleCallback' in window) idle = window.requestIdleCallback(() => void preloadKycAssets(), { timeout: 4000 });
            else idle = setTimeout(() => void preloadKycAssets(), 1500);
        };
        if (document.readyState === 'complete') go();
        else window.addEventListener('load', go, { once: true });
        return () => {
            window.removeEventListener('load', go);
            if ('cancelIdleCallback' in window) window.cancelIdleCallback(idle as number);
            else clearTimeout(idle);
        };
    }, []);
    return null;
}
