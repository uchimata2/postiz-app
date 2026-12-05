// HomeFlow's check of the YouTube playlist patch. It runs the real YouTube
// provider against a stubbed YouTube API, so it needs no network and no
// channel. Run it in an image built from this branch, from /app:
//
//   docker run --rm -e TS_NODE_PROJECT=tsconfig.base.json -e TS_NODE_TRANSPILE_ONLY=1 \
//     -e 'TS_NODE_COMPILER_OPTIONS={"module":"commonjs"}' --entrypoint node <image> \
//     -r ts-node/register -r tsconfig-paths/register homeflow/checks/youtube-playlist.check.ts
//
// Expect every line PASS and exit 0. Nothing builds or imports this folder.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { YoutubeProvider } from '@gitroom/nestjs-libraries/integrations/social/youtube.provider';
import {
  BadBody,
  PublishedWithError,
  RefreshToken,
} from '@gitroom/nestjs-libraries/integrations/social.abstract';

type Call = { url: string; method: string; body?: any };
type Route = (c: Call) => Response | undefined;

let calls: Call[] = [];
let routes: Route[] = [];

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

(globalThis as any).fetch = async (url: string, opts: any = {}) => {
  const call: Call = {
    url: String(url),
    method: opts.method || 'GET',
    body: typeof opts.body === 'string' ? JSON.parse(opts.body) : undefined,
  };
  calls.push(call);
  for (const route of routes) {
    const res = route(call);
    if (res) return res;
  }
  throw new Error(`unexpected request ${call.method} ${call.url}`);
};

const stub = (...r: Route[]) => {
  calls = [];
  routes = r;
};

const listItems = (items: unknown[]): Route => (c) =>
  c.method === 'GET' && c.url.includes('/youtube/v3/playlistItems?')
    ? json(200, { items })
    : undefined;
const insertItem: Route = (c) =>
  c.method === 'POST' && c.url.includes('/youtube/v3/playlistItems?part=snippet')
    ? json(200, { id: 'ITEM1' })
    : undefined;
const inserts = () => calls.filter((c) => c.method === 'POST').length;

const yt = new YoutubeProvider();
const base = {
  uploadUri: 'https://upload.test/session',
  videoSize: 10,
  path: '/uploads/x.mp4',
  uploadedBytes: 10,
  thumbnail: '',
  videoId: 'VID1',
  postDbId: 'post-1',
};
const integration = {} as any;

async function check(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (e: any) {
    console.log(`FAIL ${name} - ${e?.message}`);
    process.exitCode = 1;
  }
}

(async () => {
  await check('playlists: every page, with names and video counts', async () => {
    stub(
      (c) =>
        c.url.includes('/youtube/v3/playlists?') && !c.url.includes('pageToken')
          ? json(200, {
              items: [{ id: 'PL1', snippet: { title: 'Crafted Legends' }, contentDetails: { itemCount: 3 } }],
              nextPageToken: 'P2',
            })
          : undefined,
      (c) =>
        c.url.includes('pageToken=P2')
          ? json(200, { items: [{ id: 'PL2', snippet: { title: 'Other' }, contentDetails: { itemCount: 0 } }] })
          : undefined
    );
    const r = await yt.playlists('tok');
    assert.deepEqual(r, [
      { id: 'PL1', name: 'Crafted Legends', videos: 3 },
      { id: 'PL2', name: 'Other', videos: 0 },
    ]);
    assert.ok(calls[0].url.includes('mine=true'));
  });

  await check('playlists is a registered tool (what /integration-trigger/:id accepts)', async () => {
    // the same read as IntegrationManager.getAllTools
    const tools = Reflect.getMetadata('custom:tool', YoutubeProvider.prototype) || [];
    assert.ok(tools.some((t: any) => t.methodName === 'playlists'), JSON.stringify(tools));
  });

  await check('no playlist: no playlist request, completes as before', async () => {
    stub();
    const r: any = await yt.finalizePost('tok', { ...base }, integration);
    assert.equal(r.status, 'completed');
    assert.equal(calls.length, 0);
  });

  await check('empty playlist setting counts as no playlist', async () => {
    stub();
    const r: any = await yt.finalizePost('tok', { ...base, playlist: '' }, integration);
    assert.equal(r.status, 'completed');
    assert.equal(calls.length, 0);
  });

  await check('playlist: checks the playlist, then adds the video', async () => {
    stub(listItems([]), insertItem);
    const r: any = await yt.finalizePost('tok', { ...base, playlist: 'PL1' }, integration);
    assert.equal(r.status, 'completed');
    assert.equal(r.releaseURL, 'https://www.youtube.com/watch?v=VID1');
    assert.ok(calls[0].url.includes('playlistId=PL1') && calls[0].url.includes('videoId=VID1'));
    assert.deepEqual(calls[1].body, {
      snippet: { playlistId: 'PL1', resourceId: { kind: 'youtube#video', videoId: 'VID1' } },
    });
  });

  await check('a retry finds the video already added: no second add', async () => {
    stub(listItems([{ id: 'ITEM1' }]));
    const r: any = await yt.finalizePost('tok', { ...base, playlist: 'PL1' }, integration);
    assert.equal(r.status, 'completed');
    assert.equal(inserts(), 0);
  });

  await check('deleted playlist: post stays published with id, URL and reason', async () => {
    stub((c) =>
      c.url.includes('/youtube/v3/playlistItems?')
        ? json(404, { error: { code: 404, errors: [{ reason: 'playlistNotFound' }] } })
        : undefined
    );
    const err: any = await yt
      .finalizePost('tok', { ...base, playlist: 'GONE' }, integration)
      .then(() => null, (e) => e);
    assert.ok(err instanceof PublishedWithError, `got ${err}`);
    assert.equal(err.releaseId, 'VID1');
    assert.equal(err.releaseURL, 'https://www.youtube.com/watch?v=VID1');
    assert.match(err.message, /uploaded to YouTube successfully.*playlist no longer exists/);
  });

  await check('unknown refusal on the add: still published, generic reason', async () => {
    stub(listItems([]), (c) =>
      c.method === 'POST' ? json(403, { error: { code: 403, errors: [{ reason: 'somethingNew' }] } }) : undefined
    );
    const err: any = await yt
      .finalizePost('tok', { ...base, playlist: 'PL1' }, integration)
      .then(() => null, (e) => e);
    assert.ok(err instanceof PublishedWithError, `got ${err}`);
    assert.match(err.message, /could not add it to the playlist/);
  });

  await check('expired token on the add: refresh path, not a published error', async () => {
    stub((c) =>
      c.url.includes('/youtube/v3/playlistItems?')
        ? json(401, { error: { code: 401, status: 'UNAUTHENTICATED' } })
        : undefined
    );
    const err: any = await yt
      .finalizePost('tok', { ...base, playlist: 'PL1' }, integration)
      .then(() => null, (e) => e);
    assert.ok(err instanceof RefreshToken, `got ${err}`);
  });

  await check('rejected thumbnail does not skip the playlist add', async () => {
    stub(listItems([]), insertItem);
    const original = (yt as any).runInConcurrent;
    (yt as any).runInConcurrent = async () => {
      throw new BadBody('youtube', '{}', '{}', 'thumbnail rejected');
    };
    try {
      const err: any = await yt
        .finalizePost('tok', { ...base, thumbnail: 'https://media.test/t.jpg', playlist: 'PL1' }, integration)
        .then(() => null, (e) => e);
      assert.ok(err instanceof PublishedWithError, `got ${err}`);
      assert.match(err.message, /thumbnail rejected/);
      assert.equal(inserts(), 1);
    } finally {
      (yt as any).runInConcurrent = original;
    }
  });

  await check('upload done, playlist set, no thumbnail: status check hands over to finalizePost', async () => {
    stub((c) => (c.url === base.uploadUri ? json(200, { id: 'VID9' }) : undefined));
    const r: any = await yt.checkPostStatus('tok', { ...base, videoId: undefined, playlist: 'PL1' }, integration);
    assert.equal(r.status, 'ready');
    assert.equal(r.pendingData.videoId, 'VID9');
  });

  await check('upload done, no playlist, no thumbnail: completes at once, as before', async () => {
    stub((c) => (c.url === base.uploadUri ? json(200, { id: 'VID9' }) : undefined));
    const r: any = await yt.checkPostStatus('tok', { ...base, videoId: undefined }, integration);
    assert.equal(r.status, 'completed');
    assert.equal(r.postId, 'VID9');
  });
})();
