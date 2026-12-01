import { detectStill } from '@/features/kyc/hooks/useFaceLandmarker';

/**
 * The captured card, turned the right way up (2026-12-01).
 *
 * The crop keeps whatever angle the card was held at, so a card held sideways —
 * in portrait — came out sideways or upside down in the preview, while the front
 * and back slots (which show the backend's own crop) were upright. Here:
 *
 *   1. a tall crop is turned to landscape — every ID card and passport data page
 *      is landscape;
 *   2. where a face is expected (the front, a passport) the turn that leaves the
 *      face UPRIGHT is kept: the face model only finds faces roughly the right
 *      way up, so each candidate is tried until one has a face with its eyes
 *      above its mouth;
 *   3. with no face to go by (the back), the landscape turn alone is used.
 *
 * Never throws: on any failure the original image comes back unchanged.
 */
export async function uprightCard(dataUrl: string, expectFace: boolean): Promise<string> {
    try {
        const img = await load(dataUrl);
        const portrait = img.naturalHeight > img.naturalWidth;
        // Quarter turns to try, best guess first.
        const candidates = portrait ? [90, 270] : [0, 180];
        if (!expectFace) return candidates[0] === 0 ? dataUrl : rotate(img, candidates[0]);

        for (const turn of candidates) {
            const url = turn === 0 ? dataUrl : rotate(img, turn);
            if (await hasUprightFace(turn === 0 ? img : await load(url))) return url;
        }
        return candidates[0] === 0 ? dataUrl : rotate(img, candidates[0]);
    } catch {
        return dataUrl;
    }
}

function load(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
    });
}

/** The image turned clockwise by `turn` degrees (a multiple of 90), as a JPEG data URL. */
function rotate(img: HTMLImageElement, turn: number): string {
    const quarter = turn % 180 !== 0;
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    const canvas = document.createElement('canvas');
    canvas.width = quarter ? h : w;
    canvas.height = quarter ? w : h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return img.src;
    ctx.translate(canvas.width / 2, canvas.height / 2);
    ctx.rotate((turn * Math.PI) / 180);
    ctx.drawImage(img, -w / 2, -h / 2);
    return canvas.toDataURL('image/jpeg', 0.92);
}

/** A face in the picture, the right way up: its eyes above its mouth. */
async function hasUprightFace(img: HTMLImageElement): Promise<boolean> {
    const face = (await detectStill(img, 4000))?.faceLandmarks?.[0];
    if (!face?.length) return false;
    // MediaPipe face mesh: 33 / 263 are the outer eye corners, 13 / 14 the lips.
    const eyes = (face[33].y + face[263].y) / 2;
    const mouth = (face[13].y + face[14].y) / 2;
    return eyes < mouth;
}
