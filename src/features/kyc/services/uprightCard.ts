import { detectStill, landmarkerReady } from '@/features/kyc/hooks/useFaceLandmarker';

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
 *
 * ⚠️ Cheap on purpose (2026-12-02). It sits between the capture and the check,
 * on the main thread, and it used to run the face model on EVERY front capture —
 * loading it first (≈15MB) when the ID came before the face check. Over a
 * hand-off that froze the computer for seconds after the shot, and the phone
 * with it. Now a landscape crop is used as it is (the usual case: no work at
 * all), and the face only decides a portrait crop's turn when the model is
 * ALREADY loaded; otherwise the quarter turn alone. The backend's own crop,
 * which the slots show, is upright either way.
 */
export async function uprightCard(dataUrl: string, expectFace: boolean): Promise<string> {
    try {
        const img = await load(dataUrl);
        const portrait = img.naturalHeight > img.naturalWidth;
        // Quarter turns to try, best guess first.
        const candidates = portrait ? [90, 270] : [0, 180];
        if (!portrait) return dataUrl;
        if (!expectFace || !landmarkerReady()) return rotate(img, candidates[0]);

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
    const face = (await detectStill(img, 500))?.faceLandmarks?.[0];
    if (!face?.length) return false;
    // MediaPipe face mesh: 33 / 263 are the outer eye corners, 13 / 14 the lips.
    const eyes = (face[33].y + face[263].y) / 2;
    const mouth = (face[13].y + face[14].y) / 2;
    return eyes < mouth;
}
