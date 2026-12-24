/* global genesis */
(function () {
  "use strict";

  // Зарегистрируйте приложение на https://genius.com/api-clients/new
  // с Redirect URI: https://genesis.ikuza.space/auth/genius/callback
  // и вставьте Client ID ниже.
  var GENIUS_CLIENT_ID = "YOUR_GENIUS_CLIENT_ID";
  var GENIUS_REDIRECT_URI = "https://genesis.ikuza.space/auth/genius/callback";

  var STORAGE_TOKEN_KEY = "genius_access_token";
  var STORAGE_USER_KEY = "genius_user";
  var STORAGE_STATE_KEY = "genius_oauth_state";
  var STORAGE_BINDINGS_KEY = "genius_track_bindings";

  var accessToken = "";
  var currentUser = null;
  var trackBindings = {};

  function randomState() {
    var chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    var out = "";
    for (var i = 0; i < 24; i++) {
      out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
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
    var res = await genesis.net.fetch("https://api.genius.com" + path + qs, {
      method: "GET",
      headers: {
        Authorization: "Bearer " + accessToken,
        Accept: "application/json"
      }
    });
    if (res.status === 401 || res.status === 403) {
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
    var res = await genesis.net.fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" }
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
    if (typeof desc.plain === "string" && desc.plain.trim() && desc.plain.trim() !== "?") {
      return desc.plain.trim();
    }
    if (desc.dom) {
      return flattenDom(desc.dom).replace(/\n{3,}/g, "\n\n").trim();
    }
    return "";
  }

  async function startOAuth() {
    if (!GENIUS_CLIENT_ID || GENIUS_CLIENT_ID === "YOUR_GENIUS_CLIENT_ID") {
      genesis.ui.toast(
        "В Genius-GENIUS/main.js не задан GENIUS_CLIENT_ID. Зарегистрируйте приложение на genius.com/api-clients/new.",
        "error"
      );
      return;
    }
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
    genesis.ui.toast("Подтвердите вход в Genius в открывшемся браузере.", "info");
  }

  async function logout() {
    accessToken = "";
    currentUser = null;
    await genesis.storage.remove(STORAGE_TOKEN_KEY);
    await genesis.storage.remove(STORAGE_USER_KEY);
    await genesis.ui.clearTrackBadge();
    genesis.ui.toast("Аккаунт Genius отвязан.", "info");
  }

  async function handleDeepLink(payload) {
    if (!payload || !payload.path) return;
    if (payload.path.indexOf("oauth") < 0) return;
    var params = payload.params || {};
    if (params.error) {
      genesis.ui.toast("Авторизация Genius отменена.", "error");
      return;
    }
    var token = params.access_token || "";
    var gotState = params.state || "";
    var expectedState = (await genesis.storage.get(STORAGE_STATE_KEY)) || "";
    await genesis.storage.remove(STORAGE_STATE_KEY);
    if (!token) {
      genesis.ui.toast("Genius не вернул токен доступа.", "error");
      return;
    }
    if (expectedState && gotState && expectedState !== gotState) {
      genesis.ui.toast("Ошибка проверки state при входе в Genius.", "error");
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
      genesis.ui.toast(
        "Аккаунт Genius подключён" + (currentUser ? ": " + currentUser.name : ""),
        "success"
      );
    } catch (err) {
      genesis.ui.toast("Ошибка проверки токена Genius: " + String(err), "error");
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

  async function fetchSongDetails(songId) {
    var data = await apiGet("/songs/" + songId, { text_format: "plain,dom" });
    var s = data && data.response && data.response.song;
    if (!s) throw new Error("Song not found");

    var includeAnnotations = true;
    try {
      var settings = await genesis.settings.getAll();
      if (settings && settings.includeAnnotations === false) includeAnnotations = false;
    } catch (_) {}

    var referents = [];
    if (includeAnnotations) {
      try {
        var rdata = await apiGet("/referents", {
          song_id: songId,
          text_format: "plain,dom",
          per_page: 40
        });
        var rawRefs = (rdata && rdata.response && rdata.response.referents) || [];
        rawRefs.forEach(function (item) {
          var ann = item.annotations && item.annotations[0];
          if (!item.fragment || !ann) return;
          var body = getPlainDescription(ann.body);
          if (!body) return;
          referents.push({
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
                isVerifiedArtist: String(u.role_for_display || "").toLowerCase() === "verified_artist"
              };
            })
          });
        });
      } catch (_) {}
    }

    return {
      id: s.id,
      title: s.title || "",
      artist: s.artist_names || (s.primary_artist && s.primary_artist.name) || "",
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
      annotations: referents
    };
  }

  async function fetchArtistDetails(artistId) {
    var data = await apiGet("/artists/" + artistId, { text_format: "plain,dom" });
    var a = data && data.response && data.response.artist;
    if (!a) throw new Error("Artist not found");
    var topSongs = [];
    try {
      var sdata = await apiGet("/artists/" + artistId + "/songs", {
        sort: "popularity",
        per_page: 10
      });
      topSongs = ((sdata && sdata.response && sdata.response.songs) || []).map(function (s) {
        return {
          id: s.id,
          title: s.title || "",
          releaseDate: s.release_date_for_display || null,
          pageviews: (s.stats && s.stats.pageviews) || null,
          url: s.url || ""
        };
      });
    } catch (_) {}
    return {
      id: a.id,
      name: a.name || "",
      alternateNames: a.alternate_names || [],
      description: getPlainDescription(a.description),
      imageUrl: a.image_url || null,
      url: a.url || "",
      iq: a.iq || null,
      followersCount: a.followers_count || null,
      isVerified: Boolean(a.is_verified),
      instagramName: a.instagram_name || null,
      twitterName: a.twitter_name || null,
      topSongs: topSongs
    };
  }

  async function fetchAlbumDetails(albumId) {
    var data = await publicJsonGet("https://genius.com/api/albums/" + albumId + "?text_format=plain,dom");
    var al = data && data.response && data.response.album;
    if (!al) throw new Error("Album not found");
    var tracks = [];
    try {
      var tdata = await publicJsonGet("https://genius.com/api/albums/" + albumId + "/tracks?per_page=50");
      tracks = ((tdata && tdata.response && tdata.response.tracks) || [])
        .filter(function (t) { return t && t.song; })
        .map(function (t) {
          return {
            number: t.number || null,
            id: t.song.id,
            title: t.song.title || "",
            artist: t.song.artist_names || (t.song.primary_artist && t.song.primary_artist.name) || "",
            pageviews: (t.song.stats && t.song.stats.pageviews) || null,
            url: t.song.url || ""
          };
        });
    } catch (_) {}
    return {
      id: al.id,
      name: al.name || "",
      artist: (al.artist && al.artist.name) || "",
      artistId: (al.artist && al.artist.id) || null,
      releaseDate: al.release_date_for_display || al.release_date || null,
      coverUrl: al.cover_art_url || null,
      url: al.url || "",
      description: getPlainDescription(al.description_preview || al.description),
      songPageviews: al.song_pageviews || null,
      tracks: tracks
    };
  }

  async function provideLyrics(track) {
    if (!accessToken) {
      genesis.ui.toast("Войдите в Genius через настройки аддона, чтобы загружать тексты.", "info");
      return null;
    }
    var binding = trackBindings[track.id];
    var songId = binding && binding.id;
    if (!songId) {
      var hits = await searchSongs(((track.artist || "") + " " + (track.title || "")).trim());
      if (!hits.length) return null;
      hits.sort(function (a, b) {
        return (
          scoreMatch(track.title, track.artist, b.title, b.subtitle) -
          scoreMatch(track.title, track.artist, a.title, a.subtitle)
        );
      });
      songId = hits[0].id;
    }
    var details = await fetchSongDetails(songId);
    await saveBinding(track.id, details);
    var pageRes = await genesis.net.fetch(details.url, {
      method: "GET",
      headers: { Accept: "text/html,application/xhtml+xml" }
    });
    if (!pageRes.ok) return null;
    var plain = extractLyricsFromHtml(pageRes.body);
    if (!plain) return null;
    var lines = plain.split(/\r?\n/).map(function (line) {
      return { timeSec: 0, text: line, words: [] };
    });
    return {
      trackId: track.id,
      hasSync: false,
      hasWordSync: false,
      lines: lines,
      plainText: plain,
      writers: details.writers || [],
      source: "Genius",
      providerId: "addon:genius:genius",
      annotations: details.annotations || []
    };
  }

  function openModalFor(payload) {
    genesis.ui.showModal({
      title: "Genius",
      file: "modal.html",
      width: 680,
      height: 580,
      data: Object.assign({}, payload, {
        authenticated: Boolean(accessToken),
        user: currentUser,
        clientConfigured: GENIUS_CLIENT_ID !== "YOUR_GENIUS_CLIENT_ID"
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
    genesis.ui.registerTrackContextMenuItem({
      id: "genius-track",
      label: "Genius",
      icon: "icon.svg"
    });

    genesis.lyrics.registerProvider({
      id: "genius",
      name: "Genius",
      onRequest: provideLyrics
    });

    genesis.events.on("deepLink", function (payload) {
      void handleDeepLink(payload);
    });

    genesis.events.on("settings:action", function (ev) {
      if (ev && ev.key === "loginBtn") void startOAuth();
      if (ev && ev.key === "logoutBtn") void logout();
    });

    genesis.events.on("ui:action", function (ev) {
      if (!ev) return;
      if (ev.kind === "artistContextMenu" && ev.item) {
        openModalFor({ kind: "artist", name: ev.item.name || "" });
      } else if (ev.kind === "albumContextMenu" && ev.item) {
        openModalFor({ kind: "album", title: ev.item.title || "", artist: ev.item.artist || "" });
      } else if (ev.kind === "trackContextMenu" && ev.track) {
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

    genesis.events.on("view:message", async function (msg) {
      if (!msg || !msg.type) return;
      if (msg.type === "oauth_start") {
        await startOAuth();
      } else if (msg.type === "oauth_logout") {
        await logout();
        genesis.messaging.broadcast({ type: "auth_state", authenticated: false, user: null });
      } else if (msg.type === "open_url" && msg.url) {
        await genesis.system.openUrl(msg.url);
      } else if (msg.type === "load_entity") {
        try {
          if (!accessToken) throw new Error("AUTH_REQUIRED");
          var result = null;
          if (msg.kind === "artist") {
            var aid = msg.geniusId;
            if (!aid) {
              var s = await publicJsonGet("https://genius.com/api/search/multi?q=" + encodeURIComponent(msg.name || ""));
              var sections = (s.response && s.response.sections) || [];
              for (var i = 0; i < sections.length; i++) {
                if (sections[i].type === "artist" && sections[i].hits && sections[i].hits[0]) {
                  aid = sections[i].hits[0].result.id;
                  break;
                }
              }
            }
            if (!aid) throw new Error("Исполнитель не найден на Genius");
            result = await fetchArtistDetails(aid);
          } else if (msg.kind === "album") {
            var alid = msg.geniusId;
            if (!alid) {
              var sa = await publicJsonGet(
                "https://genius.com/api/search/multi?q=" +
                  encodeURIComponent(((msg.artist || "") + " " + (msg.title || "")).trim())
              );
              var secs = (sa.response && sa.response.sections) || [];
              for (var j = 0; j < secs.length; j++) {
                if (secs[j].type === "album" && secs[j].hits && secs[j].hits[0]) {
                  alid = secs[j].hits[0].result.id;
                  break;
                }
              }
            }
            if (!alid) throw new Error("Альбом не найден на Genius");
            result = await fetchAlbumDetails(alid);
          } else {
            var sid = msg.geniusId;
            if (!sid) {
              var songs = await searchSongs(((msg.artist || "") + " " + (msg.title || "")).trim());
              if (!songs.length) throw new Error("Трек не найден на Genius");
              songs.sort(function (a, b) {
                return scoreMatch(msg.title, msg.artist, b.title, b.subtitle) - scoreMatch(msg.title, msg.artist, a.title, a.subtitle);
              });
              sid = songs[0].id;
            }
            result = await fetchSongDetails(sid);
            if (msg.trackId) await saveBinding(msg.trackId, result);
          }
          genesis.messaging.broadcast({
            type: "entity_loaded",
            requestId: msg.requestId,
            kind: msg.kind,
            data: result
          });
        } catch (err) {
          genesis.messaging.broadcast({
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
