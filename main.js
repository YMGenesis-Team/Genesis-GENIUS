/* global genesis */
(function () {
  "use strict";

  var GENIUS_CLIENT_ID = "JwGyGxn-wy5lDL2lKKdZbcPzG32pxfoRr0QG9ONUh0CX-_NYj6JHW3jyBjDjPyzp";
  var GENIUS_REDIRECT_URI = "https://genesis.ikuza.space/auth/genius/callback";
  var BROWSER_UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  var STORAGE_TOKEN_KEY = "genius_access_token";
  var STORAGE_USER_KEY = "genius_user";
  var STORAGE_STATE_KEY = "genius_oauth_state";
  var STORAGE_BINDINGS_KEY = "genius_track_bindings";

  var accessToken = "";
  var currentUser = null;
  var trackBindings = {};

  var MAX_CONCURRENT_FETCHES = 3;
  var activeFetches = 0;
  var fetchQueue = [];

  var songCache = {};
  var artistCache = {};
  var albumCache = {};
  var inflightSongs = {};

  function toast(msg, kind) {
    try {
      Promise.resolve(genesis.ui.toast(msg, kind || "info")).catch(function () {});
    } catch (_) {}
  }

  function runNextFetch() {
    while (activeFetches < MAX_CONCURRENT_FETCHES && fetchQueue.length > 0) {
      var task = fetchQueue.shift();
      activeFetches++;
      (function (t) {
        genesis.net
          .fetch(t.url, t.init)
          .then(t.resolve, t.reject)
          .finally(function () {
            activeFetches = Math.max(0, activeFetches - 1);
            runNextFetch();
          });
      })(task);
    }
  }

  function queuedFetch(url, init) {
    return new Promise(function (resolve, reject) {
      fetchQueue.push({ url: url, init: init, resolve: resolve, reject: reject });
      runNextFetch();
    });
  }

  function randomState() {
    var chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    var out = "";
    for (var i = 0; i < 24; i++) {
      out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
  }

  function hasCyrillic(input) {
    return /[а-яё]/i.test(String(input || ""));
  }

  function normalizeText(input) {
    return String(input || "")
      .toLowerCase()
      .replace(/\(feat[^)]*\)|\[feat[^\]]*\]|\(remaster[^)]*\)|\[remaster[^\]]*\]/g, " ")
      .replace(/[^a-zа-яё0-9\s]+/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function scoreMatch(wantTitle, wantArtist, hitTitle, hitArtist) {
    var wt = normalizeText(wantTitle);
    var ht = normalizeText(hitTitle);
    var wa = normalizeText(wantArtist);
    var ha = normalizeText(hitArtist);
    var score = 0;
    if (wt && ht) {
      if (wt === ht) score += 200;
      else if (ht.indexOf(wt) >= 0 || wt.indexOf(ht) >= 0) score += 130;
    }
    if (wa && ha) {
      if (wa === ha) score += 100;
      else if (ha.indexOf(wa) >= 0 || wa.indexOf(ha) >= 0) score += 65;
    }
    if (hasCyrillic(hitTitle) || hasCyrillic(hitArtist)) score += 10;
    return score;
  }

  function scoreArtist(wantName, hitName, verified) {
    var wn = normalizeText(wantName);
    var hn = normalizeText(hitName);
    var score = 0;
    if (wn && hn) {
      if (wn === hn) score += 200;
      else if (hn.indexOf(wn) >= 0 || wn.indexOf(hn) >= 0) score += 120;
    }
    if (verified) score += 20;
    return score;
  }

  async function loadState() {
    try {
      accessToken = (await genesis.storage.get(STORAGE_TOKEN_KEY)) || "";
      currentUser = (await genesis.storage.get(STORAGE_USER_KEY)) || null;
      trackBindings = (await genesis.storage.get(STORAGE_BINDINGS_KEY)) || {};
    } catch (_) {
      accessToken = "";
      currentUser = null;
      trackBindings = {};
    }
  }

  async function saveBinding(trackId, song) {
    if (!trackId || !song || !song.id) return;
    var existing = trackBindings[trackId];
    var changed =
      !existing || existing.id !== song.id || existing.title !== (song.title || "");
    if (changed) {
      trackBindings[trackId] = {
        id: song.id,
        url: song.url || "",
        title: song.title || "",
        artist: song.artist || "",
        updatedAt: Date.now()
      };
      var keys = Object.keys(trackBindings);
      if (keys.length > 300) {
        keys
          .sort(function (a, b) {
            return (trackBindings[a].updatedAt || 0) - (trackBindings[b].updatedAt || 0);
          })
          .slice(0, keys.length - 300)
          .forEach(function (k) {
            delete trackBindings[k];
          });
      }
      await genesis.storage.set(STORAGE_BINDINGS_KEY, trackBindings);
    }

    var showBadges = true;
    try {
      var settings = await genesis.settings.getAll();
      if (settings && settings.showTrackBadges === false) showBadges = false;
    } catch (_) {}

    if (showBadges) {
      await genesis.ui.setTrackBadge({
        trackId: trackId,
        label: "Genius",
        icon: "icon.svg",
        tooltip: "Genius: " + (song.title || "")
      });
    }
  }

  async function apiGet(path, params) {
    if (!accessToken) {
      throw new Error("AUTH_REQUIRED");
    }
    var qs = "";
    if (params) {
      var parts = [];
      Object.keys(params).forEach(function (k) {
        if (params[k] !== undefined && params[k] !== null && params[k] !== "") {
          parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(params[k])));
        }
      });
      if (parts.length > 0) qs = "?" + parts.join("&");
    }
    var res = await queuedFetch("https://api.genius.com" + path + qs, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + accessToken,
        Accept: "application/json"
      }
    });
    if (res.status === 401) {
      accessToken = "";
      currentUser = null;
      await genesis.storage.remove(STORAGE_TOKEN_KEY);
      await genesis.storage.remove(STORAGE_USER_KEY);
      throw new Error("AUTH_REQUIRED");
    }
    if (!res.ok) {
      throw new Error("Genius API HTTP " + res.status);
    }
    return JSON.parse(res.body);
  }

  async function publicJsonGet(url) {
    var res = await queuedFetch(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
        "User-Agent": BROWSER_UA
      }
    });
    if (!res.ok) throw new Error("Genius HTTP " + res.status);
    return JSON.parse(res.body);
  }

  function decodeEntities(str) {
    return String(str || "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#x27;/g, "'")
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/g, " ")
      .replace(/&#(\d+);/g, function (_, n) {
        return String.fromCharCode(Number(n));
      })
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) {
        return String.fromCharCode(parseInt(h, 16));
      });
  }

  function findDivClose(html, startAfterOpen) {
    var depth = 1;
    var i = startAfterOpen;
    while (i < html.length) {
      var next = html.indexOf("<", i);
      if (next < 0) return null;
      if (html.slice(next, next + 4) === "<div") {
        var c = html.charAt(next + 4);
        if (c === ">" || /\s/.test(c)) {
          var gt = html.indexOf(">", next);
          if (gt > next) {
            if (html.charAt(gt - 1) !== "/") depth++;
            i = gt + 1;
            continue;
          }
        }
      } else if (html.slice(next, next + 5) === "</div") {
        var gt2 = html.indexOf(">", next);
        if (gt2 > next) {
          depth--;
          if (depth === 0) return [next, gt2 + 1];
          i = gt2 + 1;
          continue;
        }
      }
      i = next + 1;
    }
    return null;
  }

  function extractLyricsFromHtml(html) {
    var marker = 'data-lyrics-container="true"';
    var excl = 'data-exclude-from-selection="true"';
    var pos = 0;
    var blocks = [];
    while (true) {
      var idx = html.indexOf(marker, pos);
      if (idx < 0) break;
      var openStart = html.lastIndexOf("<div", idx);
      if (openStart < 0) break;
      var openEnd = html.indexOf(">", openStart);
      if (openEnd < 0) break;
      var close = findDivClose(html, openEnd + 1);
      if (!close) break;
      var frag = html.slice(openEnd + 1, close[0]);
      while (true) {
        var ei = frag.indexOf(excl);
        if (ei < 0) break;
        var eo = frag.lastIndexOf("<div", ei);
        if (eo < 0) break;
        var ee = frag.indexOf(">", eo);
        if (ee < 0) break;
        var ec = findDivClose(frag, ee + 1);
        if (!ec) break;
        frag = frag.slice(0, eo) + frag.slice(ec[1]);
      }
      frag = frag.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "");
      var text = decodeEntities(frag).replace(/\n{3,}/g, "\n\n").trim();
      if (text) blocks.push(text);
      pos = close[1];
    }
    return blocks.length ? blocks.join("\n").trim() : null;
  }

  function flattenDom(node) {
    if (!node) return "";
    if (typeof node === "string") return node;
    if (Array.isArray(node)) return node.map(flattenDom).join("");
    if (node.tag === "br") return "\n";
    if (node.tag === "img") return "";
    var inner = flattenDom(node.children);
    if (node.tag === "p" || node.tag === "div" || node.tag === "blockquote") {
      return "\n" + inner + "\n";
    }
    return inner;
  }

  function getPlainDescription(desc) {
    if (!desc) return "";
    if (typeof desc === "string") {
      var s = desc.trim();
      return s && s !== "?" ? s : "";
    }
    if (typeof desc.plain === "string" && desc.plain.trim() && desc.plain.trim() !== "?") {
      return desc.plain.trim();
    }
    if (desc.dom) {
      return flattenDom(desc.dom).replace(/\n{3,}/g, "\n\n").trim();
    }
    return "";
  }

  async function startOAuth() {
    var state = randomState();
    await genesis.storage.set(STORAGE_STATE_KEY, state);
    var url =
      "https://api.genius.com/oauth/authorize" +
      "?client_id=" + encodeURIComponent(GENIUS_CLIENT_ID) +
      "&redirect_uri=" + encodeURIComponent(GENIUS_REDIRECT_URI) +
      "&scope=me" +
      "&state=" + encodeURIComponent(state) +
      "&response_type=token";
    await genesis.system.openUrl(url);
    toast("Подтвердите вход в Genius в открывшемся браузере.", "info");
  }

  async function logout() {
    accessToken = "";
    currentUser = null;
    songCache = {};
    artistCache = {};
    albumCache = {};
    await genesis.storage.remove(STORAGE_TOKEN_KEY);
    await genesis.storage.remove(STORAGE_USER_KEY);
    await genesis.ui.clearTrackBadge();
    toast("Аккаунт Genius отвязан.", "info");
  }

  async function handleDeepLink(payload) {
    if (!payload || !payload.path) return;
    if (payload.path.indexOf("oauth") < 0) return;
    var params = payload.params || {};
    if (params.error) {
      toast("Авторизация Genius отменена.", "error");
      return;
    }
    var token = params.access_token || "";
    var gotState = params.state || "";
    var expectedState = (await genesis.storage.get(STORAGE_STATE_KEY)) || "";
    await genesis.storage.remove(STORAGE_STATE_KEY);
    if (!token) {
      toast("Genius не вернул токен доступа.", "error");
      return;
    }
    if (expectedState && gotState && expectedState !== gotState) {
      toast("Ошибка проверки state при входе в Genius.", "error");
      return;
    }
    accessToken = token;
    await genesis.storage.set(STORAGE_TOKEN_KEY, token);
    try {
      var acct = await apiGet("/account", { text_format: "plain" });
      var u = acct && acct.response && acct.response.user;
      if (u) {
        currentUser = {
          id: u.id,
          name: u.name || u.login || "Genius User",
          login: u.login || "",
          iq: u.iq || 0
        };
        await genesis.storage.set(STORAGE_USER_KEY, currentUser);
      }
      genesis.messaging.send({
        type: "auth_state",
        authenticated: true,
        user: currentUser
      });
      toast(
        "Аккаунт Genius подключён" + (currentUser ? ": " + currentUser.name : ""),
        "success"
      );
    } catch (err) {
      toast("Ошибка проверки токена Genius: " + String(err), "error");
    }
  }

  async function searchSongs(query) {
    var data = await apiGet("/search", { q: query });
    var hits = (data && data.response && data.response.hits) || [];
    return hits
      .filter(function (h) {
        return h && h.result && h.result.id;
      })
      .map(function (h) {
        var r = h.result;
        return {
          id: r.id,
          kind: "song",
          title: r.title || "",
          subtitle: r.artist_names || (r.primary_artist && r.primary_artist.name) || "",
          imageUrl: r.song_art_image_thumbnail_url || r.header_image_thumbnail_url || null,
          url: r.url || "",
          pageviews: (r.stats && r.stats.pageviews) || null
        };
      });
  }

  function isGeniusMetaAccount(name) {
    return /^genius\b|genius.*translation|spotify|apple music|various artists/i.test(
      String(name || "").trim()
    );
  }

  // Надёжный поиск артиста через авторизованный api.genius.com/search,
  // исключая служебные аккаунты Genius вроде "Genius Russian Translations".
  async function resolveArtistId(name) {
    var trimmed = String(name || "").trim();
    if (!trimmed) return null;
    var candidates = [];
    var seen = {};

    function addCandidate(a) {
      if (!a || !a.id || seen[a.id]) return;
      seen[a.id] = true;
      var cname = String(a.name || "").trim();
      if (!cname || isGeniusMetaAccount(cname)) return;
      candidates.push({
        id: a.id,
        name: cname,
        verified: Boolean(a.is_verified),
        score: scoreArtist(trimmed, cname, Boolean(a.is_verified))
      });
    }

    try {
      var data = await apiGet("/search", { q: trimmed });
      var hits = (data && data.response && data.response.hits) || [];
      hits.forEach(function (h) {
        var r = h && h.result;
        if (!r) return;
        if (r.primary_artist) addCandidate(r.primary_artist);
        if (Array.isArray(r.featured_artists)) {
          r.featured_artists.forEach(addCandidate);
        }
      });
    } catch (_) {}

    if (candidates.length === 0) return null;
    candidates.sort(function (a, b) {
      return b.score - a.score;
    });
    return candidates[0].id;
  }

  async function resolveAlbumId(title, artist) {
    var q = ((artist || "") + " " + (title || "")).trim();
    if (!q) return null;

    // Находим треки через авторизованный /search, проверяем до 3 лучших на song.album
    try {
      var songs = await searchSongs(q);
      var top = songs.slice(0, 3);
      var best = null;
      for (var i = 0; i < top.length; i++) {
        try {
          var sd = await apiGet("/songs/" + top[i].id, { text_format: "plain" });
          var song = sd && sd.response && sd.response.song;
          var album = song && song.album;
          if (!album || !album.id) continue;
          var sc = scoreMatch(
            title,
            artist,
            album.name || "",
            (album.artist && album.artist.name) || (song.primary_artist && song.primary_artist.name) || ""
          );
          if (!best || sc > best.score) {
            best = { id: album.id, album: album, score: sc };
          }
        } catch (_) {}
      }
      if (best) return { id: best.id, album: best.album };
    } catch (_) {}

    return null;
  }

  async function fetchLyricsHtml(url) {
    if (!url) return null;
    try {
      var res = await queuedFetch(url, {
        method: "GET",
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "ru-RU,ru;q=0.9,en-US;q=0.8,en;q=0.7",
          "User-Agent": BROWSER_UA
        }
      });
      if (!res.ok) return null;
      return extractLyricsFromHtml(res.body);
    } catch (_) {
      return null;
    }
  }

  function stripLrcTimestamps(synced) {
    return String(synced || "")
      .split(/\r?\n/)
      .map(function (line) {
        return line.replace(/^\s*\[\d{1,2}:\d{2}(?:[.,]\d{1,3})?\]\s*/g, "").trim();
      })
      .join("\n")
      .trim();
  }

  async function fetchFallbackLyrics(track, title, artist) {
    // 1. Встроенный источник текстов приложения (Яндекс Музыка / LRCLIB / провайдеры)
    if (track && track.id && track.id !== "idle" && genesis.lyrics && genesis.lyrics.get) {
      try {
        var durSec =
          typeof track.durationSec === "number" && track.durationSec > 0
            ? track.durationSec
            : typeof track.durationMs === "number" && track.durationMs > 0
              ? track.durationMs / 1000
              : undefined;
        var res = await genesis.lyrics.get({
          trackId: track.id,
          title: track.title || title || undefined,
          artist: track.artist || artist || undefined,
          album: track.album || undefined,
          durationSec: durSec
        });
        if (res) {
          var txt = "";
          if (typeof res.plainText === "string" && res.plainText.trim()) {
            txt = res.plainText.trim();
          } else if (typeof res.plain === "string" && res.plain.trim()) {
            txt = res.plain.trim();
          } else if (Array.isArray(res.lines) && res.lines.length > 0) {
            txt = res.lines
              .map(function (l) { return (l && l.text) || ""; })
              .join("\n")
              .trim();
          }
          if (txt) return txt;
        }
      } catch (_) {}
    }

    // 2. Прямой fallback к lrclib.net
    var t = String(title || (track && track.title) || "").trim();
    var a = String(artist || (track && track.artist) || "").trim();
    if (t && a) {
      try {
        var lrcUrl =
          "https://lrclib.net/api/get?artist_name=" +
          encodeURIComponent(a) +
          "&track_name=" +
          encodeURIComponent(t);
        var lrcRes = await queuedFetch(lrcUrl, {
          method: "GET",
          headers: { Accept: "application/json" }
        });
        if (lrcRes.ok) {
          var data = JSON.parse(lrcRes.body);
          if (data && typeof data.plainLyrics === "string" && data.plainLyrics.trim()) {
            return data.plainLyrics.trim();
          }
          if (data && typeof data.syncedLyrics === "string" && data.syncedLyrics.trim()) {
            var stripped = stripLrcTimestamps(data.syncedLyrics);
            if (stripped) return stripped;
          }
        }
      } catch (_) {}
    }

    return null;
  }

  async function fetchReferents(songId) {
    var includeAnnotations = true;
    try {
      var settings = await genesis.settings.getAll();
      if (settings && settings.includeAnnotations === false) includeAnnotations = false;
    } catch (_) {}
    if (!includeAnnotations) return [];

    try {
      var rdata = await apiGet("/referents", {
        song_id: songId,
        text_format: "plain,dom",
        per_page: 50
      });
      var rawRefs = (rdata && rdata.response && rdata.response.referents) || [];
      var out = [];
      rawRefs.forEach(function (item) {
        var ann = item.annotations && item.annotations[0];
        if (!item.fragment || !ann) return;
        var body = getPlainDescription(ann.body);
        if (!body) return;
        out.push({
          id: item.id,
          fragment: item.fragment,
          body: body,
          url: item.url || null,
          verified: Boolean(ann.verified || item.classification === "verified"),
          votesTotal: typeof ann.votes_total === "number" ? ann.votes_total : 0,
          authors: (ann.authors || []).slice(0, 3).map(function (a) {
            var u = a.user || {};
            return {
              name: u.name || "",
              iq: u.iq || null,
              isVerifiedArtist:
                String(u.role_for_display || "").toLowerCase() === "verified_artist"
            };
          })
        });
      });
      return out;
    } catch (_) {
      return [];
    }
  }

  function findRussianTranslationSong(rawSong) {
    var rels = (rawSong && rawSong.song_relationships) || [];
    for (var i = 0; i < rels.length; i++) {
      var r = rels[i];
      var rtype = String(r.relationship_type || r.type || "").toLowerCase();
      if (rtype !== "translations" && rtype !== "translation_of") continue;
      var songs = r.songs || [];
      for (var j = 0; j < songs.length; j++) {
        var rs = songs[j];
        var label = (rs.title || "") + " " + (rs.full_title || "") + " " + (rs.artist_names || "");
        if (/russian|русск|перевод/i.test(label) || hasCyrillic(rs.title)) {
          return rs;
        }
      }
    }
    return null;
  }

  async function fetchSongDetails(songId, includeLyrics, track) {
    var cacheKey = songId + ":" + (includeLyrics ? "1" : "0");
    if (songCache[cacheKey]) return songCache[cacheKey];
    if (inflightSongs[cacheKey]) return inflightSongs[cacheKey];

    var promise = (async function () {
      var data = await apiGet("/songs/" + songId, { text_format: "plain,dom" });
      var s = data && data.response && data.response.song;
      if (!s) throw new Error("Song not found");

      var artistName = s.artist_names || (s.primary_artist && s.primary_artist.name) || "";
      var referents = await fetchReferents(s.id);
      var lyricsText = null;
      if (includeLyrics) {
        lyricsText = await fetchLyricsHtml(s.url);
        if (!lyricsText) {
          lyricsText = await fetchFallbackLyrics(track, s.title, artistName);
        }
      }

      var ruSong = null;
      var ruCandidate = findRussianTranslationSong(s);
      if (ruCandidate && ruCandidate.id && ruCandidate.id !== s.id) {
        try {
          var rd = await apiGet("/songs/" + ruCandidate.id, { text_format: "plain,dom" });
          var rs = rd && rd.response && rd.response.song;
          if (rs) {
            var ruRefs = await fetchReferents(rs.id);
            var ruLyrics = includeLyrics ? await fetchLyricsHtml(rs.url) : null;
            ruSong = {
              id: rs.id,
              title: rs.title || "",
              url: rs.url || "",
              description: getPlainDescription(rs.description),
              lyrics: ruLyrics,
              annotations: ruRefs
            };
          }
        } catch (_) {}
      }

      var result = {
        id: s.id,
        title: s.title || "",
        artist: artistName,
        artistId: (s.primary_artist && s.primary_artist.id) || null,
        url: s.url || "",
        coverUrl: s.song_art_image_url || s.song_art_image_thumbnail_url || null,
        releaseDate: s.release_date_for_display || s.release_date || null,
        recordingLocation: s.recording_location || null,
        description: getPlainDescription(s.description),
        pageviews: (s.stats && s.stats.pageviews) || null,
        contributors: (s.stats && s.stats.contributors) || 0,
        producers: (s.producer_artists || []).map(function (x) { return x.name; }).filter(Boolean),
        writers: (s.writer_artists || []).map(function (x) { return x.name; }).filter(Boolean),
        featuredArtists: (s.featured_artists || []).map(function (x) { return x.name; }).filter(Boolean),
        albumName: (s.album && s.album.name) || null,
        albumId: (s.album && s.album.id) || null,
        relationships: (s.song_relationships || [])
          .filter(function (r) { return r.songs && r.songs.length > 0; })
          .map(function (r) {
            return {
              type: r.relationship_type || r.type || "",
              songs: r.songs.map(function (rs) {
                return {
                  id: rs.id,
                  title: rs.title || "",
                  artist: rs.artist_names || (rs.primary_artist && rs.primary_artist.name) || "",
                  url: rs.url || ""
                };
              })
            };
          }),
        media: (s.media || []).filter(function (m) { return m.provider && m.url; }),
        lyrics: lyricsText,
        annotations: referents,
        ru: ruSong
      };
      if (!includeLyrics || lyricsText) {
        songCache[cacheKey] = result;
      }
      if (includeLyrics && lyricsText) songCache[songId + ":0"] = result;
      return result;
    })().finally(function () {
      delete inflightSongs[cacheKey];
    });

    inflightSongs[cacheKey] = promise;
    return promise;
  }

  async function fetchArtistDetails(artistId) {
    if (artistCache[artistId]) return artistCache[artistId];
    var data = await apiGet("/artists/" + artistId, { text_format: "plain,dom" });
    var a = data && data.response && data.response.artist;
    if (!a) throw new Error("Artist not found");
    var topSongs = [];
    try {
      var sdata = await apiGet("/artists/" + artistId + "/songs", {
        sort: "popularity",
        per_page: 12
      });
      topSongs = ((sdata && sdata.response && sdata.response.songs) || []).map(function (s) {
        return {
          id: s.id,
          title: s.title || "",
          artist: s.artist_names || (s.primary_artist && s.primary_artist.name) || a.name || "",
          releaseDate: s.release_date_for_display || null,
          pageviews: (s.stats && s.stats.pageviews) || null,
          url: s.url || ""
        };
      });
    } catch (_) {}
    var result = {
      id: a.id,
      name: a.name || "",
      alternateNames: a.alternate_names || [],
      description: getPlainDescription(a.description),
      imageUrl: a.image_url || null,
      url: a.url || "",
      iq: a.iq || null,
      followersCount: a.followers_count || null,
      isVerified: Boolean(a.is_verified),
      topSongs: topSongs
    };
    artistCache[artistId] = result;
    return result;
  }

  async function fetchAlbumDetails(albumId, fallbackHint) {
    if (albumCache[albumId]) return albumCache[albumId];
    var al = null;
    try {
      var data = await apiGet("/albums/" + albumId, { text_format: "plain,dom" });
      al = data && data.response && data.response.album;
    } catch (_) {}

    var tracks = [];
    if (al) {
      try {
        var tdata = await apiGet("/albums/" + albumId + "/tracks", { per_page: 50 });
        tracks = ((tdata && tdata.response && tdata.response.tracks) || [])
          .filter(function (t) { return t && t.song; })
          .map(function (t) {
            return {
              number: t.number || null,
              id: t.song.id,
              title: t.song.title || "",
              artist:
                t.song.artist_names ||
                (t.song.primary_artist && t.song.primary_artist.name) ||
                (al.artist && al.artist.name) ||
                "",
              pageviews: (t.song.stats && t.song.stats.pageviews) || null,
              url: t.song.url || ""
            };
          });
      } catch (_) {}
      var result = {
        id: al.id,
        name: al.name || "",
        artist: (al.artist && al.artist.name) || "",
        artistId: (al.artist && al.artist.id) || null,
        releaseDate: al.release_date_for_display || al.release_date || null,
        coverUrl: al.cover_art_url || null,
        url: al.url || "",
        description:
          getPlainDescription(al.description) ||
          getPlainDescription(al.description_preview),
        songPageviews: al.song_pageviews || null,
        tracks: tracks
      };
      albumCache[albumId] = result;
      return result;
    }

    // Fallback: собираем карточку альбома из song.album + треки через apiGet("/search")
    if (fallbackHint) {
      var hintArtist = (fallbackHint.artist && fallbackHint.artist.name) || "";
      var hintArtistId = (fallbackHint.artist && fallbackHint.artist.id) || null;
      var hintName = fallbackHint.name || "";
      try {
        var fq = (hintArtist + " " + hintName).trim();
        if (fq) {
          var sRes = await apiGet("/search", { q: fq });
          var hits = (sRes && sRes.response && sRes.response.hits) || [];
          hits.forEach(function (h) {
            var s = h && h.result;
            if (!s || !s.id) return;
            tracks.push({
              number: null,
              id: s.id,
              title: s.title || "",
              artist: s.artist_names || (s.primary_artist && s.primary_artist.name) || hintArtist,
              pageviews: (s.stats && s.stats.pageviews) || null,
              url: s.url || ""
            });
          });
        }
      } catch (_) {}
      if (tracks.length === 0 && hintArtistId) {
        try {
          var aSongs = await apiGet("/artists/" + hintArtistId + "/songs", {
            sort: "popularity",
            per_page: 20
          });
          ((aSongs && aSongs.response && aSongs.response.songs) || []).forEach(function (s) {
            tracks.push({
              number: null,
              id: s.id,
              title: s.title || "",
              artist: s.artist_names || (s.primary_artist && s.primary_artist.name) || hintArtist,
              pageviews: (s.stats && s.stats.pageviews) || null,
              url: s.url || ""
            });
          });
        } catch (_) {}
      }
      var fallbackResult = {
        id: fallbackHint.id || albumId,
        name: hintName,
        artist: hintArtist,
        artistId: hintArtistId,
        releaseDate: fallbackHint.release_date_for_display || fallbackHint.release_date || null,
        coverUrl: fallbackHint.cover_art_url || null,
        url: fallbackHint.url || "",
        description: getPlainDescription(fallbackHint.description_preview),
        songPageviews: null,
        tracks: tracks
      };
      albumCache[albumId] = fallbackResult;
      return fallbackResult;
    }

    throw new Error("Альбом не найден или недоступен через Genius API");
  }

  async function resolveTrackSongId(title, artist) {
    var q = ((artist || "") + " " + (title || "")).trim();
    if (!q) return null;
    var songs = await searchSongs(q);
    if (!songs.length) return null;
    songs.sort(function (a, b) {
      return (
        scoreMatch(title, artist, b.title, b.subtitle) -
        scoreMatch(title, artist, a.title, a.subtitle)
      );
    });
    return songs[0].id;
  }

  function openModalFor(payload) {
    genesis.ui.openModal({
      title: "Genius",
      file: "modal.html",
      width: 680,
      height: 580,
      data: Object.assign({}, payload, {
        authenticated: Boolean(accessToken),
        user: currentUser
      })
    });
  }

  async function init() {
    await loadState();

    genesis.ui.registerArtistContextMenuItem({
      id: "genius-artist",
      label: "Genius",
      icon: "icon.svg"
    });
    genesis.ui.registerAlbumContextMenuItem({
      id: "genius-album",
      label: "Genius",
      icon: "icon.svg"
    });
    genesis.ui.registerContextMenuItem({
      id: "genius-track",
      label: "Genius",
      icon: "icon.svg"
    });
    genesis.ui.registerLyricsTab({
      id: "genius",
      label: "Genius",
      icon: "icon.svg",
      file: "lyrics.html"
    });

    genesis.on("deepLink", function (payload) {
      void handleDeepLink(payload);
    });

    genesis.on("track:change", function (ev) {
      var track = ev && ev.track ? ev.track : ev;
      genesis.messaging.send({
        type: "track_changed",
        track: track || null,
        authenticated: Boolean(accessToken)
      });
    });

    genesis.on("settings:action", function (ev) {
      if (ev && ev.key === "loginBtn") void startOAuth();
      if (ev && ev.key === "logoutBtn") void logout();
    });

    genesis.on("ui:action", function (ev) {
      if (!ev) return;
      if (ev.kind === "artistContextMenu" && ev.item) {
        openModalFor({ kind: "artist", name: ev.item.name || "" });
      } else if (ev.kind === "albumContextMenu" && ev.item) {
        openModalFor({
          kind: "album",
          title: ev.item.title || "",
          artist: ev.item.artist || ""
        });
      } else if (ev.kind === "contextMenu" && ev.track) {
        openModalFor({
          kind: "track",
          trackId: ev.track.id,
          title: ev.track.title || "",
          artist: ev.track.artist || "",
          geniusId: trackBindings[ev.track.id] ? trackBindings[ev.track.id].id : null
        });
      } else if (ev.kind === "trackBadge" && ev.id) {
        var b = trackBindings[ev.id];
        if (b) {
          openModalFor({
            kind: "track",
            trackId: ev.id,
            title: b.title,
            artist: b.artist,
            geniusId: b.id
          });
        }
      }
    });

    genesis.on("message", async function (ev) {
      var msg = ev && ev.payload;
      if (!msg || !msg.type) return;

      if (msg.type === "oauth_start") {
        await startOAuth();
      } else if (msg.type === "oauth_logout") {
        await logout();
        genesis.messaging.send({ type: "auth_state", authenticated: false, user: null });
      } else if (msg.type === "open_url" && msg.url) {
        await genesis.system.openUrl(msg.url);
      } else if (msg.type === "search_ym" && msg.query) {
        await genesis.ui.navigate({ view: "search", query: String(msg.query) });
      } else if (msg.type === "open_track_modal" && msg.data) {
        openModalFor(msg.data);
      } else if (msg.type === "manual_search" && msg.query) {
        try {
          var hits = [];
          var seenKeys = {};
          if (accessToken) {
            var sdata = await apiGet("/search", { q: msg.query });
            var rawHits = (sdata && sdata.response && sdata.response.hits) || [];
            rawHits.forEach(function (h) {
              var r = h && h.result;
              if (!r || !r.id) return;
              var skey = "track:" + r.id;
              if (!seenKeys[skey]) {
                seenKeys[skey] = true;
                hits.push({
                  id: r.id,
                  kind: "track",
                  title: r.title || "",
                  subtitle: r.artist_names || (r.primary_artist && r.primary_artist.name) || "",
                  imageUrl: r.song_art_image_thumbnail_url || r.header_image_thumbnail_url || null
                });
              }
              if (r.primary_artist && r.primary_artist.id && !isGeniusMetaAccount(r.primary_artist.name)) {
                var akey = "artist:" + r.primary_artist.id;
                if (!seenKeys[akey]) {
                  seenKeys[akey] = true;
                  hits.push({
                    id: r.primary_artist.id,
                    kind: "artist",
                    title: r.primary_artist.name || "",
                    subtitle: "Исполнитель",
                    imageUrl: r.primary_artist.image_url || null
                  });
                }
              }
              if (r.album && r.album.id) {
                var alkey = "album:" + r.album.id;
                if (!seenKeys[alkey]) {
                  seenKeys[alkey] = true;
                  hits.push({
                    id: r.album.id,
                    kind: "album",
                    title: r.album.name || "",
                    subtitle: (r.album.artist && r.album.artist.name) || (r.primary_artist && r.primary_artist.name) || "Альбом",
                    imageUrl: r.album.cover_art_url || null
                  });
                }
              }
            });
          }
          genesis.messaging.send({
            type: "manual_search_results",
            hits: hits.slice(0, 12)
          });
        } catch (_) {
          genesis.messaging.send({ type: "manual_search_results", hits: [] });
        }
      } else if (msg.type === "load_current_lyrics") {
        try {
          if (!accessToken) throw new Error("AUTH_REQUIRED");
          var tr = msg.track;
          if (!tr || !tr.id || tr.id === "idle") {
            var st = await genesis.player.getState();
            tr = st && (st.track || st.summary);
          }
          if (!tr || !tr.id || tr.id === "idle") {
            genesis.messaging.send({
              type: "lyrics_error",
              requestId: msg.requestId,
              error: "Сейчас ничего не играет"
            });
            return;
          }
          var songId = trackBindings[tr.id] ? trackBindings[tr.id].id : null;
          if (!songId) {
            songId = await resolveTrackSongId(tr.title, tr.artist);
          }
          if (!songId) {
            throw new Error("Трек не найден на Genius");
          }
          var details = await fetchSongDetails(songId, true, tr);
          await saveBinding(tr.id, details);
          genesis.messaging.send({
            type: "lyrics_loaded",
            requestId: msg.requestId,
            trackId: tr.id,
            data: details
          });
        } catch (err) {
          genesis.messaging.send({
            type: "lyrics_error",
            requestId: msg.requestId,
            error: String(err && err.message ? err.message : err)
          });
        }
      } else if (msg.type === "load_entity") {
        try {
          if (!accessToken) throw new Error("AUTH_REQUIRED");
          var result = null;
          if (msg.kind === "artist") {
            var aid = msg.geniusId || (await resolveArtistId(msg.name || ""));
            if (!aid) throw new Error("Исполнитель не найден на Genius");
            result = await fetchArtistDetails(aid);
          } else if (msg.kind === "album") {
            var albumHint = null;
            var alid = msg.geniusId || null;
            if (!alid) {
              var resolved = await resolveAlbumId(msg.title || "", msg.artist || "");
              if (resolved) {
                alid = resolved.id;
                albumHint = resolved.album;
              }
            }
            if (!alid) throw new Error("Альбом не найден на Genius");
            result = await fetchAlbumDetails(alid, albumHint);
          } else {
            var sid = msg.geniusId || (await resolveTrackSongId(msg.title, msg.artist));
            if (!sid) throw new Error("Трек не найден на Genius");
            result = await fetchSongDetails(sid, false, null);
            if (msg.trackId) await saveBinding(msg.trackId, result);
          }
          genesis.messaging.send({
            type: "entity_loaded",
            requestId: msg.requestId,
            kind: msg.kind,
            data: result
          });
        } catch (err) {
          genesis.messaging.send({
            type: "entity_error",
            requestId: msg.requestId,
            error: String(err && err.message ? err.message : err)
          });
        }
      }
    });
  }

  void init();
})();
