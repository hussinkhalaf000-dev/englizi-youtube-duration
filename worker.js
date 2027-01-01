
const YOUTUBE_API = "https://www.googleapis.com/youtube/v3/videos";
const VALID_ID = /^[a-zA-Z0-9_-]{11}$/;
const CACHE_PREFIX = "yt-duration-v1:";
const VALID_CACHE_SECONDS = 86400;
const MISSING_CACHE_SECONDS = 300;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    }
  });
}

function parseDuration(value) {
  const match = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value || "");
  if (!match) return null;

  const days = Number(match[1] || 0);
  const hours = Number(match[2] || 0);
  const minutes = Number(match[3] || 0);
  const seconds = Number(match[4] || 0);

  const total = days * 86400 + hours * 3600 + minutes * 60 + seconds;

  if (!Number.isSafeInteger(total) || total <= 0) return null;
  return { iso: value, seconds: total };
}

function extractId(value) {
  if (VALID_ID.test(value || "")) return value;

  try {
    const url = new URL(value);

    if (url.hostname === "youtu.be") {
      return url.pathname.slice(1).split("/")[0];
    }

    if (
      url.hostname === "youtube.com" ||
      url.hostname.endsWith(".youtube.com")
    ) {
      if (url.pathname === "/watch") return url.searchParams.get("v");

      const parts = url.pathname.split("/");
      if (["embed", "shorts", "live"].includes(parts[1])) {
        return parts[2];
      }
    }
  } catch (_) {}

  return null;
}

function cacheRequest(id) {
  return new Request(
    "https://cache.engliziacademy.invalid/" +
    CACHE_PREFIX + encodeURIComponent(id)
  );
}

async function getCached(id, cache) {
  try {
    const response = await cache.match(cacheRequest(id));
    if (response) return await response.json();
  } catch (_) {}

  return null;
}

async function putCached(id, data, cache) {
  try {
    const ttl = data.found
      ? VALID_CACHE_SECONDS
      : MISSING_CACHE_SECONDS;

    await cache.put(
      cacheRequest(id),
      new Response(JSON.stringify(data), {
        headers: {
          "Cache-Control": `public, max-age=${ttl}`
        }
      })
    );
  } catch (_) {}
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Access-Control-Max-Age": "86400"
        }
      });
    }

    if (request.method !== "GET") {
      return json({ success: false, error: "Method not allowed" }, 405);
    }

    if (url.pathname === "/health") {
      return json({
        success: true,
        service: "Englizi Academy YouTube Duration API",
        configured: Boolean(env.YT_API_KEY)
      });
    }

    const apiKey = env.YT_API_KEY;

    if (!apiKey) {
      return json({
        success: false,
        error: "YouTube API key is not configured"
      }, 503);
    }

    let ids = [];

    if (url.searchParams.has("ids")) {
      const raw = url.searchParams.get("ids").split(",");

      if (raw.length > 50) {
        return json({
          success: false,
          error: "Maximum 50 video IDs per request"
        }, 400);
      }

      ids = raw.map(extractId);
    } else {
      ids = [
        extractId(
          url.searchParams.get("id") ||
          url.searchParams.get("url") ||
          ""
        )
      ];
    }

    if (!ids.length || ids.some(id => !id || !VALID_ID.test(id))) {
      return json({
        success: false,
        error: "Invalid YouTube video ID"
      }, 400);
    }

    ids = [...new Set(ids)];

    const cache = caches.default;
    const results = {};
    const missing = [];

    for (const id of ids) {
      const cached = await getCached(id, cache);

      if (cached) {
        results[id] = cached;
      } else {
        missing.push(id);
      }
    }

    if (missing.length) {
      const apiUrl = new URL(YOUTUBE_API);

      apiUrl.searchParams.set("part", "contentDetails");
      apiUrl.searchParams.set("id", missing.join(","));
      apiUrl.searchParams.set("key", apiKey);

      let response;

      try {
        response = await fetch(apiUrl.toString());
      } catch (_) {
        return json({
          success: false,
          error: "YouTube API network error"
        }, 502);
      }

      if (!response.ok) {
        return json({
          success: false,
          error: "YouTube API request failed",
          upstream_status: response.status
        }, 502);
      }

      let payload;

      try {
        payload = await response.json();
      } catch (_) {
        return json({
          success: false,
          error: "Invalid response from YouTube API"
        }, 502);
      }

      if (payload.error) {
        return json({
          success: false,
          error: "YouTube API returned an error"
        }, 502);
      }

      const found = new Map(
        (payload.items || []).map(item => [item.id, item])
      );

      for (const id of missing) {
        const item = found.get(id);

        const duration = item
          ? parseDuration(item.contentDetails?.duration)
          : null;

        const result = duration
          ? {
              success: true,
              found: true,
              videoId: id,
              duration: duration.iso,
              durationSeconds: duration.seconds
            }
          : {
              success: true,
              found: false,
              videoId: id,
              duration: null,
              durationSeconds: null
            };

        results[id] = result;
        await putCached(id, result, cache);
      }
    }

    if (url.searchParams.has("ids")) {
      return json({
        success: true,
        count: ids.length,
        results: ids.map(id => results[id])
      });
    }

    return json(results[ids[0]]);
  }
};
