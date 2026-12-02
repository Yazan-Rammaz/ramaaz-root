#!/usr/bin/env node
/**
 * Populates public/vendor with the two runtimes ID capture needs.
 *
 * Both are loaded by the browser during ID capture:
 *   opencv.js   — finds the document's four corners
 *   mediapipe/  — face landmarker, used to tell an ID's photo side from its back
 *
 * They must be served from our own origin. The CSP is
 * `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:`, so pulling them from
 * cdn.jsdelivr.net / docs.opencv.org is blocked — and a KYC flow should not
 * depend on third-party hosting at runtime regardless.
 *
 * public/vendor is gitignored (~43 MB). Committing it here would bloat rdb's
 * history permanently, and ID capture is scheduled to move to the ramaaz-kyc
 * repo — where these files will be committed properly. Until then this script
 * runs on postinstall so a fresh clone just works.
 *
 * MediaPipe's WASM is copied from node_modules (never downloaded) so the served
 * copy cannot drift from the installed @mediapipe/tasks-vision version. The
 * MODEL is a separate matter — see below.
 *
 * Run manually with:  npm run sync:vendor
 */
import {
    mkdirSync,
    readdirSync,
    readFileSync,
    copyFileSync,
    existsSync,
    statSync,
    writeFileSync,
    cpSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const vendor = join(root, 'public', 'vendor');

/*
 * A package's folder, wherever the package manager put it (2026-12-03). npm hoists
 * every dependency to node_modules/<name>; pnpm only the ones package.json names,
 * and keeps the rest (@tensorflow/tfjs-backend-wasm comes in through AWS's
 * liveness component) beside the package that needs them. Built with pnpm, the
 * fixed node_modules path was missing, the TF wasm was never copied, and the face
 * check failed in production with a RUNTIME_ERROR. Looked for: at the usual
 * place, then resolved from each package that depends on it, then in pnpm's store.
 *
 * Resolved through the package's MAIN file, walking up to its folder — not
 * `<name>/package.json`, which a package with an "exports" map may refuse.
 */
function packageDir(name, via = []) {
    const plain = join(root, 'node_modules', ...name.split('/'));
    if (existsSync(join(plain, 'package.json'))) return plain;
    for (const from of via) {
        try {
            let dir = dirname(createRequire(from).resolve(name));
            while (dir !== dirname(dir)) {
                const pj = join(dir, 'package.json');
                if (existsSync(pj) && JSON.parse(readFileSync(pj, 'utf8')).name === name) return dir;
                dir = dirname(dir);
            }
        } catch {
            /* next */
        }
    }
    // pnpm keeps every package at node_modules/.pnpm/<name@version>/node_modules/<name>.
    const store = join(root, 'node_modules', '.pnpm');
    if (existsSync(store)) {
        const prefix = name.replace('/', '+') + '@';
        for (const entry of readdirSync(store).filter((e) => e.startsWith(prefix)).sort().reverse()) {
            const dir = join(store, entry, 'node_modules', ...name.split('/'));
            if (existsSync(join(dir, 'package.json'))) return dir;
        }
    }
    return null;
}
/** A file inside a dependency's folder, to resolve ITS dependencies from. */
function packageJsonOf(name) {
    const dir = packageDir(name);
    return dir ? join(dir, 'package.json') : null;
}

/*
 * Where opencv.js comes from, tried in order (2026-11-29). One host only meant one
 * outage failed every deploy: docs.opencv.org answered 504 three times and both
 * consoles' Cloudflare builds stopped. The usual address first (the latest 4.x, as
 * before), then the same site's pinned 4.10.0, then the identical build on a
 * different network (jsDelivr, @techstark/opencv-js 4.10.0).
 */
const OPENCV_URLS = [
    'https://docs.opencv.org/4.x/opencv.js',
    'https://docs.opencv.org/4.10.0/opencv.js',
    'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js',
];
/** Sanity floor — the real file is ~10.5 MB; anything smaller is an error page. */
const OPENCV_MIN_BYTES = 5 * 1024 * 1024;

/**
 * The face landmarker MODEL — and the reason this block exists.
 *
 * @mediapipe/tasks-vision ships the WASM runtime but NOT the .task weights, so
 * copying node_modules/**\/wasm (above) produces a vendor directory that looks
 * complete and is not. Because public/vendor is gitignored, the gap is
 * invisible on any machine where someone once fetched the file by hand — and
 * fatal on every clean checkout, including CI.
 *
 * What that failure looks like is the worst part of it. `useFaceLandmarker`
 * deliberately never throws: the model 404s, `isReady` stays false, and the
 * face screen shows a working camera that simply never captures, with nothing
 * on screen to say why. This was live on the deployed worker —
 * vision_wasm_internal.js served 200 while face_landmarker.task served 404.
 *
 * Downloaded, like opencv.js, for the same reason: no package ships it.
 */
const FACE_MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';
/** The real file is ~3.7 MB; anything smaller is an error page. */
const FACE_MODEL_MIN_BYTES = 2 * 1024 * 1024;

/**
 * Selfie Segmenter — separates the person from the room behind them.
 *
 * `services/portrait.ts` uses it to defocus the background of the captured
 * face. Tiny next to everything else here (~250 KB) and from the same MediaPipe
 * bucket as the face landmarker above, so it is fetched the same way and for
 * the same reason: `script-src`/`connect-src` are `'self'`, and the KYC flow
 * does not depend on a third-party CDN at runtime.
 *
 * ⚠️ Unlike the others, a failure here is purely cosmetic. `loadSegmenter`
 * returns null when the model is missing and `applyPortrait` hands back the
 * original photograph untouched — the capture still happens and the sign-in
 * still completes. That is why the warning below does not say the flow is
 * broken: it is not.
 */
const SEGMENTER_MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite';
/** The real file is ~250 KB. An error page is a few KB. */
const SEGMENTER_MIN_BYTES = 100 * 1024;

/**
 * Blazeface — the face detector Amazon's Face Liveness component runs in the
 * browser before it will stream anything.
 *
 * `FaceLivenessDetectorCore` defaults to fetching this from tfhub.dev and its
 * WASM backend from cdn.jsdelivr.net. Both are blocked here on purpose:
 * `script-src` and `connect-src` are `'self'`, and a sign-in that depends on
 * two third-party CDNs staying reachable is a sign-in with two more ways to
 * fail — in countries where that reachability is not a given. Same reasoning
 * that put opencv.js and MediaPipe in this directory.
 *
 * One manifest and one weight shard; the manifest names the shard, so both are
 * fetched from the same directory.
 */
const BLAZEFACE_BASE =
    'https://tfhub.dev/tensorflow/tfjs-model/blazeface/1/default/1/model.json?tfjs-format=file';
/** ~64 KB of JSON; anything much smaller is an error page. */
const BLAZEFACE_MIN_BYTES = 20 * 1024;
/** The one shard is ~192 KB. An error page is a few KB. */
const BLAZEFACE_SHARD_MIN_BYTES = 100 * 1024;

// ── MediaPipe: copy from node_modules ───────────────────────────────────────
function syncMediapipe() {
    const src = join(packageDir('@mediapipe/tasks-vision') ?? join(root, 'node_modules', '@mediapipe', 'tasks-vision'), 'wasm');
    const dest = join(vendor, 'mediapipe');
    if (!existsSync(src)) {
        console.error(`[sync-vendor] missing ${src} — run npm install first.`);
        return false;
    }
    mkdirSync(dest, { recursive: true });
    let n = 0;
    let bytes = 0;
    for (const name of readdirSync(src)) {
        const from = join(src, name);
        if (!statSync(from).isFile()) continue;
        copyFileSync(from, join(dest, name));
        bytes += statSync(from).size;
        n++;
    }
    console.log(`[sync-vendor] mediapipe: ${n} files (${(bytes / 1048576).toFixed(1)} MB)`);
    return true;
}

/**
 * A download, tried `attempts` times with a growing pause. One flaky fetch of
 * opencv.js on a Cloudflare build shipped Management's ID scanner without its
 * engine (`/vendor/opencv.js` 404, "Looking for your ID…" for ever).
 */
async function fetchWithRetry(url, attempts) {
    let last;
    for (let i = 1; i <= attempts; i++) {
        try {
            const res = await fetch(url, { redirect: 'follow' });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return Buffer.from(await res.arrayBuffer());
        } catch (err) {
            last = err;
            console.warn(`[sync-vendor] ${url}: attempt ${i}/${attempts} failed (${err.message})`);
            if (i < attempts) await new Promise((r) => setTimeout(r, 2000 * i));
        }
    }
    throw last;
}

// ── OpenCV: download (no npm package ships a browser build we can use) ──────
async function syncOpenCv() {
    const dest = join(vendor, 'opencv.js');
    if (existsSync(dest) && statSync(dest).size >= OPENCV_MIN_BYTES) {
        console.log('[sync-vendor] opencv.js: already present, skipping');
        return true;
    }
    mkdirSync(vendor, { recursive: true });
    for (const url of OPENCV_URLS) {
        console.log(`[sync-vendor] opencv.js: downloading from ${url} …`);
        try {
            const buf = await fetchWithRetry(url, 2);
            // Guard against a proxy/captive-portal HTML page being written as JS —
            // it would fail confusingly at runtime instead of here.
            if (buf.length < OPENCV_MIN_BYTES) {
                throw new Error(`got ${buf.length} bytes, expected >= ${OPENCV_MIN_BYTES}`);
            }
            writeFileSync(dest, buf);
            console.log(`[sync-vendor] opencv.js: ${(buf.length / 1048576).toFixed(1)} MB from ${url}`);
            return true;
        } catch (err) {
            console.warn(`[sync-vendor] opencv.js from ${url} failed: ${err.message} — trying the next source`);
        }
    }
    console.error('[sync-vendor] opencv.js FAILED from every source.');
    console.error('[sync-vendor] ID capture will not work until this succeeds.');
    return false;
}

// ── The face landmarker model ───────────────────────────────────────────────
async function syncFaceModel() {
    const dest = join(vendor, 'mediapipe', 'face_landmarker.task');
    if (existsSync(dest) && statSync(dest).size >= FACE_MODEL_MIN_BYTES) {
        console.log('[sync-vendor] face_landmarker.task: already present, skipping');
        return true;
    }
    mkdirSync(join(vendor, 'mediapipe'), { recursive: true });
    console.log(`[sync-vendor] face_landmarker.task: downloading …`);
    try {
        const res = await fetch(FACE_MODEL_URL, { redirect: 'follow' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        // Same guard as opencv: a captive-portal HTML page written as a .task
        // would 404 nothing and fail silently at runtime instead of here.
        if (buf.length < FACE_MODEL_MIN_BYTES) {
            throw new Error(`got ${buf.length} bytes, expected >= ${FACE_MODEL_MIN_BYTES}`);
        }
        writeFileSync(dest, buf);
        console.log(
            `[sync-vendor] face_landmarker.task: ${(buf.length / 1048576).toFixed(1)} MB`,
        );
        return true;
    } catch (err) {
        console.error(`[sync-vendor] face_landmarker.task FAILED: ${err.message}`);
        console.error('[sync-vendor] The face check will open a camera and never capture.');
        return false;
    }
}

// ── The selfie segmenter model ──────────────────────────────────────────────
async function syncSegmenterModel() {
    const dest = join(vendor, 'mediapipe', 'selfie_segmenter.tflite');
    if (existsSync(dest) && statSync(dest).size >= SEGMENTER_MIN_BYTES) {
        console.log('[sync-vendor] selfie_segmenter.tflite: already present, skipping');
        return true;
    }
    mkdirSync(join(vendor, 'mediapipe'), { recursive: true });
    console.log('[sync-vendor] selfie_segmenter.tflite: downloading …');
    try {
        const res = await fetch(SEGMENTER_MODEL_URL, { redirect: 'follow' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length < SEGMENTER_MIN_BYTES) {
            throw new Error(`got ${buf.length} bytes, expected >= ${SEGMENTER_MIN_BYTES}`);
        }
        writeFileSync(dest, buf);
        console.log(`[sync-vendor] selfie_segmenter.tflite: ${(buf.length / 1024).toFixed(0)} KB`);
        return true;
    } catch (err) {
        console.error(`[sync-vendor] selfie_segmenter.tflite FAILED: ${err.message}`);
        // Deliberately mild. This one is cosmetic — see the note at the URL.
        console.error('[sync-vendor] Portrait mode will be skipped; captures are unaffected.');
        return false;
    }
}

// ── TensorFlow WASM backend: copy from node_modules ─────────────────────────
// Same argument as MediaPipe's WASM — copied rather than downloaded so the
// served binaries cannot drift from the @tensorflow/tfjs-backend-wasm version
// the liveness component was built against.
function syncTfjsWasm() {
    const via = ['@aws-amplify/ui-react-liveness', '@aws-amplify/ui-react'].map(packageJsonOf).filter(Boolean);
    const src = join(
        packageDir('@tensorflow/tfjs-backend-wasm', via) ?? join(root, 'node_modules', '@tensorflow', 'tfjs-backend-wasm'),
        'dist',
    );
    const dest = join(vendor, 'tfjs-wasm');
    if (!existsSync(src)) {
        console.error(`[sync-vendor] missing ${src} — run npm install first.`);
        return false;
    }
    mkdirSync(dest, { recursive: true });
    let n = 0;
    let bytes = 0;
    for (const name of readdirSync(src)) {
        // Only the binaries the browser fetches at runtime. The package also
        // ships JS entry points, which the bundler handles itself.
        if (!name.endsWith('.wasm')) continue;
        const from = join(src, name);
        if (!statSync(from).isFile()) continue;
        copyFileSync(from, join(dest, name));
        bytes += statSync(from).size;
        n++;
    }
    console.log(`[sync-vendor] tfjs-wasm: ${n} files (${(bytes / 1048576).toFixed(1)} MB)`);
    return n > 0;
}

// ── Blazeface: download the manifest and the shard it names ─────────────────
async function syncBlazeface() {
    const dest = join(vendor, 'blazeface');
    const manifestPath = join(dest, 'model.json');

    // The manifest ALONE is not proof of a working model, and treating it as
    // proof is what shipped a broken one: the weight shard was an HTML error
    // page, the manifest beside it was perfectly valid, and this function then
    // skipped the download on every subsequent install. Check the shards it
    // names as well — see the note on the query string below for how they came
    // to be HTML in the first place.
    const shardsOnDisk = (path) => {
        try {
            return JSON.parse(readFileSync(path, 'utf8')).weightsManifest?.flatMap(
                (w) => w.paths ?? [],
            );
        } catch {
            return undefined;
        }
    };
    if (existsSync(manifestPath) && statSync(manifestPath).size >= BLAZEFACE_MIN_BYTES) {
        const shards = shardsOnDisk(manifestPath);
        const complete =
            shards?.length &&
            shards.every((s) => {
                const p = join(dest, s);
                return existsSync(p) && statSync(p).size >= BLAZEFACE_SHARD_MIN_BYTES;
            });
        if (complete) {
            console.log('[sync-vendor] blazeface: already present, skipping');
            return true;
        }
        console.log('[sync-vendor] blazeface: weights missing or truncated, re-downloading …');
    }
    mkdirSync(dest, { recursive: true });
    console.log('[sync-vendor] blazeface: downloading …');
    try {
        const res = await fetch(BLAZEFACE_BASE, { redirect: 'follow' });
        if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
        const text = await res.text();
        if (text.length < BLAZEFACE_MIN_BYTES) {
            throw new Error(`manifest was ${text.length} bytes — probably an error page`);
        }
        writeFileSync(manifestPath, text);

        // The manifest names its own weight files, so follow it rather than
        // hardcoding a shard count that a future model revision could change.
        const manifest = JSON.parse(text);
        const shards = (manifest.weightsManifest ?? []).flatMap((w) => w.paths ?? []);
        if (shards.length === 0) throw new Error('manifest lists no weight files');

        const base = new URL(BLAZEFACE_BASE);
        for (const shard of shards) {
            // ⚠️ `?tfjs-format=file` must be carried onto the shard, and
            // `new URL(shard, base)` drops it. Without it tfhub answers 200
            // with its HTML landing page — not a 404 — so `bin.ok` is true and
            // 5 KB of `<!DOCTYPE html>` gets written where the weights belong.
            // tfjs then fails to parse them and Amplify reports the useless
            // "error loading the blazeface model … ensure it is a fully
            // qualified url", which sends you looking at the URL you pass the
            // component rather than at the file on disk.
            const url = new URL(shard, base);
            url.search = base.search;
            const bin = await fetch(url.toString(), { redirect: 'follow' });
            if (!bin.ok) throw new Error(`${shard} HTTP ${bin.status}`);
            const bytes = Buffer.from(await bin.arrayBuffer());
            if (bytes.length < BLAZEFACE_SHARD_MIN_BYTES) {
                throw new Error(
                    `${shard} was ${bytes.length} bytes — probably an error page, not weights`,
                );
            }
            writeFileSync(join(dest, shard), bytes);
        }
        console.log(`[sync-vendor] blazeface: model.json + ${shards.length} shard(s)`);
        return true;
    } catch (err) {
        console.error(`[sync-vendor] blazeface FAILED: ${err.message}`);
        console.error('[sync-vendor] The AWS liveness check will not start.');
        return false;
    }
}

/*
 * The downloads, kept between builds (2026-12-03). public/vendor starts empty on
 * every Cloudflare build, so ~15MB was fetched from the internet each time —
 * slow, and a build failed whenever one of those hosts was down. They are kept
 * in .next/cache, which Workers Builds' build cache saves and restores (with the
 * cache turned on): copied in before the syncs (each then says "already
 * present"), copied back out after. The node_modules copies (MediaPipe wasm, TF
 * wasm) are not kept — they come with the install.
 */
const CACHE = join(root, '.next', 'cache', 'kyc-vendor');
const DOWNLOADS = ['opencv.js', 'mediapipe/face_landmarker.task', 'mediapipe/selfie_segmenter.tflite', 'blazeface'];
for (const item of DOWNLOADS) {
    const from = join(CACHE, item);
    const to = join(vendor, item);
    if (existsSync(from) && !existsSync(to)) {
        cpSync(from, to, { recursive: true });
        console.log(`[sync-vendor] ${item}: restored from the build cache`);
    }
}

// All of them, unconditionally — `a && await b` would skip a download whenever
// an earlier step failed, which is exactly the fresh-clone case.
const mediapipeOk = syncMediapipe();
const faceModelOk = await syncFaceModel();
const tfjsOk = syncTfjsWasm();
const blazefaceOk = await syncBlazeface();
const openCvOk = await syncOpenCv();
// Not in `ok`: portrait mode is cosmetic and fails soft, so a flaky download
// here must not print the "completed with errors" line that sends someone
// hunting for a broken KYC flow.
await syncSegmenterModel();
const ok = mediapipeOk && faceModelOk && tfjsOk && blazefaceOk && openCvOk;
// Kept for the next build (see CACHE). Best effort: a cache that cannot be
// written only costs the next build its downloads.
for (const item of DOWNLOADS) {
    try {
        const from = join(vendor, item);
        if (existsSync(from)) cpSync(from, join(CACHE, item), { recursive: true });
    } catch {
        /* no cache this time */
    }
}
// Do not fail the install: a developer who never touches KYC should not be
// blocked by a flaky download. The warning above is the signal.
if (!ok) console.warn('[sync-vendor] completed with errors (see above).');
// `--strict` (the build): a missing KYC runtime FAILS the deploy instead of
// shipping capture screens that can never work. Cloudflare then keeps the
// previous version live. The install stays lenient, as above.
if (!ok && process.argv.includes('--strict')) {
    console.error('[sync-vendor] --strict: refusing to build without the KYC runtime files.');
    process.exit(1);
}
