import assert from "node:assert/strict";
import test from "node:test";
import {
  parseIso8601DurationSeconds,
  YouTubeQuotaExceededError,
  YouTubeService,
} from "./youtube.service.js";
import { createLocalHttpServer, readJsonBody, sendJson } from "../test-utils/http-server.js";
import { testConfig, testMetadata } from "../test-utils/fixtures.js";

const apiService = (apiRoot: string): YouTubeService =>
  new YouTubeService(testConfig(), { apiRoot, auth: "local-test-key" });

test("scans all upload pages in batches and returns only public blank-description videos", async (context) => {
  const requestedVideoBatches: string[][] = [];
  const pageTokens: Array<string | null> = [];
  const videoIds = Array.from({ length: 51 }, (_, index) => `video-${index}`);
  const server = await createLocalHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname.endsWith("/channels")) {
      sendJson(response, 200, {
        items: [{ contentDetails: { relatedPlaylists: { uploads: "uploads-1" } } }],
      });
      return;
    }
    if (url.pathname.endsWith("/playlistItems")) {
      const token = url.searchParams.get("pageToken");
      pageTokens.push(token);
      sendJson(response, 200, token
        ? { items: [{ snippet: { resourceId: { videoId: videoIds[50] } } }] }
        : {
          items: videoIds.slice(0, 50).map((videoId) => ({ snippet: { resourceId: { videoId } } })),
          nextPageToken: "page-2",
        });
      return;
    }
    if (url.pathname.endsWith("/videos")) {
      const ids = url.searchParams.getAll("id").flatMap((value) => value.split(","));
      requestedVideoBatches.push(ids);
      sendJson(response, 200, {
        items: ids.map((id) => ({
          id,
          snippet: {
            title: `Title ${id}`,
            description: id === "video-0" ? "Existing description" : id === "video-1" ? " \n " : "",
            publishedAt: "2026-01-01T00:00:00Z",
          },
          status: {
            privacyStatus: id === "video-2" ? "private" : "public",
          },
        })),
      });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  });
  context.after(() => server.close());

  const results = await apiService(server.url).findVideosMissingDescriptions();
  assert.deepEqual(pageTokens, [null, "page-2"]);
  assert.deepEqual(requestedVideoBatches.map((batch) => batch.length), [50, 1]);
  assert.equal(results.length, 49);
  assert.equal(results[0]?.id, "video-1");
  assert.equal(results[0]?.publishedAt, "2026-01-01T00:00:00Z");
  assert.equal(results.some((video) => video.id === "video-0"), false);
  assert.equal(results.some((video) => video.id === "video-2"), false);
});

test("excludes non-public videos and orders candidates from most recent first", async (context) => {
  const server = await createLocalHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname.endsWith("/channels")) {
      sendJson(response, 200, {
        items: [{ contentDetails: { relatedPlaylists: { uploads: "uploads-1" } } }],
      });
      return;
    }
    if (url.pathname.endsWith("/playlistItems")) {
      sendJson(response, 200, {
        items: [
          { snippet: { resourceId: { videoId: "older-public" } } },
          { snippet: { resourceId: { videoId: "unlisted-video" } } },
          { snippet: { resourceId: { videoId: "newest-public" } } },
        ],
      });
      return;
    }
    if (url.pathname.endsWith("/videos")) {
      sendJson(response, 200, {
        items: [
          {
            id: "older-public",
            snippet: { title: "Older", description: "", publishedAt: "2026-01-01T00:00:00Z" },
            status: { privacyStatus: "public" },
          },
          {
            id: "unlisted-video",
            snippet: { title: "Unlisted", description: "", publishedAt: "2026-01-03T00:00:00Z" },
            status: { privacyStatus: "unlisted" },
          },
          {
            id: "newest-public",
            snippet: { title: "Newest", description: "", publishedAt: "2026-01-02T00:00:00Z" },
            status: { privacyStatus: "public" },
          },
        ],
      });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  });
  context.after(() => server.close());

  const results = await apiService(server.url).findVideosMissingDescriptions();
  assert.deepEqual(results.map((video) => video.id), ["newest-public", "older-public"]);
});

test("rejects malformed YouTube channel responses", async (context) => {
  const server = await createLocalHttpServer(async (_request, response) =>
    sendJson(response, 200, { items: "not-an-array" }),
  );
  context.after(() => server.close());
  await assert.rejects(apiService(server.url).findVideosMissingDescriptions());
});

test("downloads English SRT captions first and falls back when a track fails", async (context) => {
  const attemptedCaptionIds: string[] = [];
  const server = await createLocalHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname.endsWith("/captions")) {
      sendJson(response, 200, {
        items: [
          { id: "caption-fr", snippet: { language: "fr" } },
          { id: "caption-en", snippet: { language: "en" } },
        ],
      });
      return;
    }
    const captionId = url.pathname.split("/").at(-1) ?? "";
    attemptedCaptionIds.push(captionId);
    if (captionId === "caption-en") {
      sendJson(response, 403, { error: { message: "caption unavailable" } });
      return;
    }
    response.statusCode = 200;
    response.setHeader("content-type", "text/plain");
    response.end("1\n00:00:01,000 --> 00:00:02,000\nBonjour\n");
  });
  context.after(() => server.close());

  const transcript = await apiService(server.url).downloadSrtTranscript("video-1");
  assert.match(transcript, /Bonjour/);
  assert.deepEqual(attemptedCaptionIds, ["caption-en", "caption-fr"]);
});

test("fails explicitly when no caption tracks are available", async (context) => {
  const server = await createLocalHttpServer(async (_request, response) =>
    sendJson(response, 200, { items: [] }),
  );
  context.after(() => server.close());
  await assert.rejects(
    apiService(server.url).downloadSrtTranscript("video-1"),
    /No caption tracks found/,
  );
});

test("classifies a Google daily quota error while listing captions", async (context) => {
  const server = await createLocalHttpServer(async (_request, response) => {
    sendJson(response, 403, {
      error: {
        code: 403,
        message: "Quota exceeded",
        errors: [{ reason: "quotaExceeded", domain: "global", message: "Quota exceeded" }],
      },
    });
  });
  context.after(() => server.close());

  await assert.rejects(
    apiService(server.url).downloadSrtTranscript("video-1"),
    YouTubeQuotaExceededError,
  );
});

test("updates metadata while preserving the existing category and snippet fields", async (context) => {
  let updateBody: unknown;
  const currentSnippet = {
    title: "Original title",
    description: "",
    categoryId: "22",
    tags: ["old-tag"],
    defaultLanguage: "en",
  };
  const server = await createLocalHttpServer(async (request, response) => {
    if (request.method === "GET") {
      sendJson(response, 200, { items: [{ id: "video-1", snippet: currentSnippet }] });
      return;
    }
    updateBody = await readJsonBody(request);
    const body = updateBody as {
      id: string;
      snippet: typeof currentSnippet & { title: string; description: string; tags: string[] };
    };
    sendJson(response, 200, { id: body.id, snippet: body.snippet });
  });
  context.after(() => server.close());

  await apiService(server.url).updateVideoMetadata("video-1", testMetadata);
  const sentSnippet = (updateBody as { snippet: typeof currentSnippet }).snippet;
  assert.equal(sentSnippet.categoryId, "22");
  assert.equal(sentSnippet.defaultLanguage, "en");
  assert.deepEqual(sentSnippet.tags, testMetadata.tags);
  assert.equal(sentSnippet.title, testMetadata.title);
  assert.match(sentSnippet.description, /Reviewed summary\./);
});

test("rejects a YouTube response that does not confirm the requested update", async (context) => {
  const server = await createLocalHttpServer(async (request, response) => {
    if (request.method === "GET") {
      sendJson(response, 200, {
        items: [{ id: "video-1", snippet: { title: "Original", description: "", categoryId: "22" } }],
      });
      return;
    }
    sendJson(response, 200, {
      id: "video-1",
      snippet: { title: "Unexpected", description: "not the draft" },
    });
  });
  context.after(() => server.close());
  await assert.rejects(
    apiService(server.url).updateVideoMetadata("video-1", testMetadata),
    /unexpected update result/,
  );
});

test("populates canonical YouTube URL and best available thumbnail on candidates", async (context) => {
  const server = await createLocalHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname.endsWith("/channels")) {
      sendJson(response, 200, {
        items: [{ contentDetails: { relatedPlaylists: { uploads: "uploads-1" } } }],
      });
      return;
    }
    if (url.pathname.endsWith("/playlistItems")) {
      sendJson(response, 200, {
        items: [
          { snippet: { resourceId: { videoId: "vid-max" } } },
          { snippet: { resourceId: { videoId: "vid-high" } } },
        ],
      });
      return;
    }
    if (url.pathname.endsWith("/videos")) {
      sendJson(response, 200, {
        items: [
          {
            id: "vid-max",
            snippet: {
              title: "MaxRes Video",
              description: "",
              thumbnails: {
                default: { url: "https://i.ytimg.com/vi/vid-max/default.jpg" },
                maxres: { url: "https://i.ytimg.com/vi/vid-max/maxresdefault.jpg" },
              },
            },
            status: { privacyStatus: "public" },
          },
          {
            id: "vid-high",
            snippet: {
              title: "High Video",
              description: "",
              thumbnails: {
                medium: { url: "https://i.ytimg.com/vi/vid-high/mqdefault.jpg" },
                high: { url: "https://i.ytimg.com/vi/vid-high/hqdefault.jpg" },
              },
            },
            status: { privacyStatus: "public" },
          },
        ],
      });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  });
  context.after(() => server.close());

  const results = await apiService(server.url).findVideosMissingDescriptions();
  const byId = new Map(results.map((item) => [item.id, item]));
  assert.equal(byId.get("vid-max")?.url, "https://www.youtube.com/watch?v=vid-max");
  assert.equal(byId.get("vid-max")?.thumbnailUrl, "https://i.ytimg.com/vi/vid-max/maxresdefault.jpg");
  assert.equal(byId.get("vid-high")?.url, "https://www.youtube.com/watch?v=vid-high");
  assert.equal(byId.get("vid-high")?.thumbnailUrl, "https://i.ytimg.com/vi/vid-high/hqdefault.jpg");
});

test("parses ISO 8601 durations and populates durationSeconds on candidates", async (context) => {
  assert.equal(parseIso8601DurationSeconds("PT9M59S"), 599);
  assert.equal(parseIso8601DurationSeconds("PT10M"), 600);
  assert.equal(parseIso8601DurationSeconds("PT1H2M3S"), 3723);
  assert.equal(parseIso8601DurationSeconds("invalid"), undefined);

  const server = await createLocalHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname.endsWith("/channels")) {
      sendJson(response, 200, {
        items: [{ contentDetails: { relatedPlaylists: { uploads: "uploads-1" } } }],
      });
      return;
    }
    if (url.pathname.endsWith("/playlistItems")) {
      sendJson(response, 200, {
        items: [{ snippet: { resourceId: { videoId: "vid-short" } } }],
      });
      return;
    }
    if (url.pathname.endsWith("/videos")) {
      sendJson(response, 200, {
        items: [{
          id: "vid-short",
          snippet: { title: "Short", description: "" },
          status: { privacyStatus: "public" },
          contentDetails: { duration: "PT9M59S" },
        }],
      });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  });
  context.after(() => server.close());

  const results = await apiService(server.url).findVideosMissingDescriptions();
  assert.equal(results[0]?.durationSeconds, 599);
});

test("searches channel videos across visibility filters and updates privacyStatus", async (context) => {
  const updatePayloads: unknown[] = [];
  const server = await createLocalHttpServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname.endsWith("/channels")) {
      sendJson(response, 200, {
        items: [{ contentDetails: { relatedPlaylists: { uploads: "uploads-1" } } }],
      });
      return;
    }
    if (request.method === "GET" && url.pathname.endsWith("/playlistItems")) {
      sendJson(response, 200, {
        items: [
          { snippet: { resourceId: { videoId: "vid-pub" } } },
          { snippet: { resourceId: { videoId: "vid-priv" } } },
          { snippet: { resourceId: { videoId: "vid-unl" } } },
        ],
      });
      return;
    }
    if (request.method === "GET" && url.pathname.endsWith("/videos")) {
      const ids = url.searchParams.getAll("id").flatMap((value) => value.split(","));
      const allItems = [
        {
          id: "vid-pub",
          snippet: { title: "Grace Series Part 1", description: "Public desc", categoryId: "22", tags: ["grace"] },
          status: { privacyStatus: "public", embeddable: true },
        },
        {
          id: "vid-priv",
          snippet: { title: "Grace Series Part 2", description: "Private desc", categoryId: "22", tags: ["private"] },
          status: { privacyStatus: "private", embeddable: true },
        },
        {
          id: "vid-unl",
          snippet: { title: "Unlisted Keynote", description: "", categoryId: "22" },
          status: { privacyStatus: "unlisted", embeddable: true },
        },
      ];
      sendJson(response, 200, {
        items: allItems.filter((item) => ids.includes(item.id)),
      });
      return;
    }
    if (request.method === "PUT" && url.pathname.endsWith("/videos")) {
      const body = await readJsonBody(request) as {
        id: string;
        snippet: { title: string; description: string };
        status?: { privacyStatus?: string };
      };
      updatePayloads.push(body);
      sendJson(response, 200, {
        id: body.id,
        snippet: body.snippet,
        status: body.status,
      });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  });
  context.after(() => server.close());

  const yt = apiService(server.url);
  const allGrace = await yt.searchChannelVideos({ query: "grace", visibility: "all" });
  assert.deepEqual(allGrace.map((r) => r.candidate.id), ["vid-pub", "vid-priv"]);

  const privateOnly = await yt.searchChannelVideos({ query: "", visibility: "private" });
  assert.deepEqual(privateOnly.map((r) => r.candidate.id), ["vid-priv"]);

  const byUrl = await yt.searchChannelVideos({ query: "https://youtu.be/vid-unl", visibility: "unlisted" });
  assert.deepEqual(byUrl.map((r) => r.candidate.id), ["vid-unl"]);

  const single = await yt.getVideoById("vid-priv");
  assert.equal(single?.candidate.privacyStatus, "private");
  assert.deepEqual(single?.tags, ["private"]);

  await yt.updateVideoMetadata("vid-priv", testMetadata, { privacyStatus: "public" });
  assert.equal(
    (updatePayloads[0] as { status?: { privacyStatus?: string; embeddable?: boolean } })?.status?.privacyStatus,
    "public",
  );
  assert.equal(
    (updatePayloads[0] as { status?: { embeddable?: boolean } })?.status?.embeddable,
    true,
  );
});
