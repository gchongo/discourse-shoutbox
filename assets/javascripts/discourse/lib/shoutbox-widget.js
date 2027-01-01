// The shoutbox widget: a self-contained vanilla-DOM builder shared by all
// mount points (homepage panel, /shoutbox full page, [data-shoutbox-mount]).
// All user content is rendered through DOM APIs (textContent/createElement) —
// no innerHTML with message data, so the board is XSS-safe by construction.
//
// Data flows through one shared store: the first mount pulls the recent list,
// MessageBus "/shoutbox" pushes live creates/deletes/likes/edits/pins to every
// mounted widget, and a 60s catch-up poll guards against a dropped message.
import { censorFn } from "pretty-text/censored-words";
import FlagModal from "discourse/components/modal/flag";
import { ajax } from "discourse/lib/ajax";
import { relativeAge } from "discourse/lib/formatter";
import { iconHTML } from "discourse/lib/icon-library";
import DiscourseURL from "discourse/lib/url";
import { prefersReducedMotion } from "discourse/lib/utilities";
import Site from "discourse/models/site";
import { i18n } from "discourse-i18n";

const container = () => window.Discourse?.__container__;

// The jtech theme's Quick-look expand icon (same markup as jt-card__peek).
const JT_EXPAND_SVG =
  '<svg class="fa d-icon d-icon-expand svg-icon fa-width-auto svg-string" width="1em" height="1em" aria-hidden="true" xmlns="http://www.w3.org/2000/svg"><use href="#jt-expand"></use></svg>';

// The reply modal's publish arrow: Font Awesome's solid "reply", straight
// from the site's sprite (the un-prefixed symbol). iconHTML("reply") would
// resolve to the theme's outline replacement instead of the filled arrow.
const REPLY_ICON_SVG =
  '<svg class="fa d-icon d-icon-reply svg-icon" fill="currentColor" role="img" aria-hidden="true"><use href="#reply"></use></svg>';

// The play button's triangle of a video card: Font Awesome's solid "play",
// the path itself. iconHTML("play") would resolve to the theme's own rounded
// replacement, which is no triangle to sit in the middle of a circle.
const PLAY_ICON_SVG =
  '<svg class="fa d-icon d-icon-play svg-inline--fa svg-icon" fill="currentColor" role="img" aria-hidden="true" viewBox="0 0 448 512"><path d="M424.4 214.7L72.4 6.6C43.8-10.3 0 6.1 0 47.9V464c0 37.5 40.7 60.1 72.4 41.3l352-208c31.4-18.5 31.5-64.1 0-82.6z"></path></svg>';

// The search glass. The jtech theme's sprite carries none of core's `search`
// symbol — only its own `jt-search` — and the theme registered no swap for
// the name (it did for the other icons this board asks for), so on such a
// site iconHTML("search") draws nothing. The sprite itself says which it has.
function searchIconHTML() {
  const name = document.querySelector("svg symbol#jt-search")
    ? "jt-search"
    : "search";
  return iconHTML(name);
}

// A link inside this app (profiles, tags, permalinks): the router picks its
// clicks up like any other internal link.
const makeLink = (href, cls) => {
  const a = document.createElement("a");
  a.href = href;
  a.className = cls;
  return a;
};

// Discourse's own surfaces for outcomes, instead of the browser's blocking
// popups: the dialog service for errors and confirmations, toasts for "done"
// notices.
const dialog = () => container()?.lookup("service:dialog");
const toasts = () => container()?.lookup("service:toasts");

// The one error reporter for every request below: the server's message when
// it sent one, the rate-limit notice on 429, otherwise the fallback text.
function reportError(err, fallbackKey) {
  const message =
    err?.jqXHR?.responseJSON?.errors?.[0] ||
    (err?.jqXHR?.status === 429
      ? i18n("shoutbox.rate_limited")
      : i18n(fallbackKey || "shoutbox.send_failed"));
  dialog()?.alert(message);
}

// The admin's Censored list, as core applies it to a topic's title
// (lib/topic-fancy-title.js): the site preloads the regexps, and
// pretty-text's own rule does the masking. Built once per page load; a
// pass-through while the list is empty.
let maskCensoredWords = null;
const censored = (text) => {
  if (!maskCensoredWords) {
    maskCensoredWords = censorFn(Site.currentProp("censored_regexp"), "■");
  }
  return maskCensoredWords(text);
};

// smooth scrolling only when the visitor has not asked for less motion
const scrollBehavior = () => (prefersReducedMotion() ? "auto" : "smooth");

// ── shared store ─────────────────────────────────────────────────────────────

const widgets = new Set();
const messages = new Map(); // id → serialized message (ascending iteration)
let viewer = null;
let loaded = false;
let loading = false;
let lastSeenId = 0;
let pollTimer = null;
let permalinkHandled = false;
// What the page shows (switchView): "feed" — the newest moments, all of them
// or one tag's (tagFilter) — or "popular", the ranking as the main list.
// While a search is on (searchQuery) the list shows the search's results
// over either of them.
let viewKind = "feed";
let tagFilter = null;
// bumped by switchView every time the page shows another view: a request
// that was already out belongs to the view that asked for it
let viewSeq = 0;
let busStarted = false;
let editing = null; // { id } while a message is being edited
let emojiMap = null;
let emojiPromise = null;
let tagListPromise = null;
// The site's own tags behind the # suggestions — the list the topic
// composer's # searches too (/tags/filter/search), most used first, pulled
// once per session. The board's tags are the site's: once the site refused
// the search (tagging switched off) it suggests its own list again.
let siteTags = [];
let siteTagsPromise = null;
let siteTagsAt = 0;
let siteTagsRefused = false;
// The site tag behind a /shoutbox?tag= view, as the feed payload names it:
// null until the feed answers, and for a #word the site has no tag for
let siteTagInfo = null;
// The tags of the message on the render stack (renderRichText): a #word is
// a link only when the server accepted it as one of them
let renderTags = new Set();
// The site topics the message on the render stack links to, as the server
// resolved them for the viewer: the address as it stands in the text => its
// card. An address with a card leaves the text — the card stands for it
let renderLinkCards = new Map();
// The search box's words — the sidebar's box (wide screens; the narrow ones
// have none). While set, the list shows what the server finds for them, over
// the whole board.
let searchQuery = "";
let searchTimer = null;
let searchTotal = 0;
// What the view still has to show under the page on screen: whether another
// page follows (the server says with every page), the cursor to ask for it,
// and whether it is on its way. The page variant's list ends in a sentinel
// (buildSentinel) that asks as it comes near the viewport.
let moreAvailable = false;
let pageCursor = null;
let pageLoading = false;
const LOAD_MORE_ROOT_MARGIN = "0px 0px 600px 0px";
const LOAD_MORE_PX = 600;
// the popular view's main list, in the server's rank order
let popularIds = [];
const POPULAR_PAGE = 20;
// the bookmarks view's main list, in the order the moments were kept (newest
// first) — a reply can be kept as well as a moment, so replies are in it too
let bookmarkOrder = [];
// whose moments the following view lists: the people the viewer follows,
// the viewer's own id among them (X's Following timeline shows own posts too)
let followingIds = new Set();
// how many people the viewer follows — none, and the view says how to start
let followingCount = 0;
// one user's page (/shoutbox/u/:username): whose, as the address spells it
// in lower case; who they are and how many moments they have once the page's
// first page said so; and whether the server knows no such user
let userFilter = null;
let profileUser = null;
let userTotal = 0;
let userMissing = false;
// typing stops, then the server is asked
const SEARCH_DEBOUNCE_MS = 300;
// the sidebar's "Popular" card: the hottest moments, best first, straight
// from /shoutbox/popular.json — fetched when the first side column renders
// and again when an event changes the scores. POPULAR_STEP rows are on
// screen; each "Show more" adds one step further down the ranking.
const POPULAR_STEP = 5;
let popular = [];
let popularPromise = null;
let popularStarted = false;
let popularLoaded = false;
let popularShown = POPULAR_STEP;
let popularTimer = null;
// discourse-follow state for the sidebar's suggested members (username -> bool)
const followState = new Map();
const followBusy = new Set();
let followStateLoaded = false;
// whose follow state the people to follow (an empty Following view) asked for
const followAsked = new Set();

const maxId = () => {
  let max = lastSeenId;
  for (const id of messages.keys()) {
    if (id > max) {
      max = id;
    }
  }
  return max;
};

const catchUp = () => {
  if (!loaded || widgets.size === 0) {
    return;
  }
  // the feed follows what lands; a search and the server-ordered lists (the
  // ranking, the bookmarks) are the answer to the question they were asked
  if (searchQuery || isServerOrderedList()) {
    return;
  }
  loadMessages(maxId());
};

// The moments the list shows, newest first (pinned ones ahead), as the feed
// and a tag view order them; the popular view's list is the server's ranking
// and the bookmarks view's the order its moments were kept — but a search
// shows its results over any of them (the server-ordered lists know only
// their own ids; the results are the store's, as in the feed).
function listRows() {
  if (!searchQuery && viewKind === "popular") {
    return popularIds.map((id) => messages.get(id)).filter(Boolean);
  }
  if (!searchQuery && viewKind === "bookmarks") {
    return bookmarkOrder.map((id) => messages.get(id)).filter(Boolean);
  }
  const rows = [];
  for (const m of messages.values()) {
    // a tag view lists the moments carrying its tag and a search the moments
    // holding its words, whatever else the live events put in the store
    if (!m.reply_to_id && inView(m)) {
      rows.push(m);
    }
  }
  return rows.sort(
    (a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.id - a.id
  );
}

// ── view counts ──────────────────────────────────────────────────────────────
// A moment counts as seen once its card is on screen — any part of it, and
// not before: the observer has no margin under the viewport, so a card still
// below the fold has not been seen. The server is told in batches, a few
// seconds apart, and each moment once per page load. Whether a report counts
// is settled there, by Discourse's rule for topic views
// (ShoutboxMessage.add_views: once per viewer per
// topic_view_duration_hours, and per day).
const VIEWS_FLUSH_MS = 4000;
const viewsSeen = new Set();
const viewsQueued = new Set();
const rowIds = new WeakMap(); // a card being watched → its moment's id
let viewsTimer = null;
let viewsObserver = null;

function noteView(id) {
  if (!id || viewsSeen.has(id)) {
    return;
  }
  viewsSeen.add(id);
  viewsQueued.add(id);
  viewsTimer ||= setTimeout(flushViews, VIEWS_FLUSH_MS);
}

function flushViews() {
  clearTimeout(viewsTimer);
  viewsTimer = null;
  const ids = [...viewsQueued];
  viewsQueued.clear();
  if (ids.length === 0) {
    return;
  }
  ajax("/shoutbox/messages/view.json", { type: "POST", data: { ids } }).catch(
    () => {
      // a courtesy number: a report that did not land costs a count
    }
  );
}

window.addEventListener("pagehide", flushViews);

// The cards in `scope` report their moment when they come into view — and
// the scope itself, when it is a card (the detail page's moment)
function watchViews(scope) {
  if (typeof IntersectionObserver === "undefined" || !scope) {
    return;
  }
  viewsObserver ||= new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        viewsObserver.unobserve(entry.target);
        noteView(rowIds.get(entry.target));
      }
    });
  });
  const watch = (row) => {
    const id = Number(row.dataset.id);
    if (!id || viewsSeen.has(id) || rowIds.has(row)) {
      return;
    }
    rowIds.set(row, id);
    viewsObserver.observe(row);
  };
  watch(scope);
  scope.querySelectorAll(".shoutbox__item[data-id]").forEach(watch);
}

// ── cached feed ──────────────────────────────────────────────────────────────
// The last full feed payload is kept in localStorage so a repeat visit paints
// at once instead of showing "…" for one network round trip. The request that
// follows is a revalidation: an unchanged payload repaints nothing.
const FEED_CACHE_PREFIX = "shoutbox-feed:v1:";
const FEED_CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

// { raw, ids } while widgets are on screen painted from the cache and the
// revalidation has not answered yet
let paintedCache = null;

const feedCacheKey = () =>
  FEED_CACHE_PREFIX +
  (container()?.lookup("service:current-user")?.username || "anon");

const feedPayloadString = (payload) =>
  JSON.stringify({
    messages: payload.messages || [],
    viewer: payload.viewer || null,
  });

// What the session already knows about the viewer — enough to build the
// composer before the feed's own viewer payload arrives. renderFoot keeps the
// composer when the real payload's signature matches.
function provisionalViewer() {
  const app = container();
  const currentUser = app?.lookup?.("service:current-user");
  return {
    id: currentUser?.id,
    signed_in: !!currentUser,
    can_post: !!currentUser,
    max_length:
      app?.lookup?.("service:site-settings")?.shoutbox_max_length || 200,
    avatar_template: currentUser?.avatar_template,
    username: currentUser?.username,
    staff: currentUser?.staff,
  };
}

function readFeedCache() {
  try {
    const raw = localStorage.getItem(feedCacheKey());
    if (!raw) {
      return null;
    }
    const entry = JSON.parse(raw);
    if (
      !entry?.payload?.messages ||
      !Array.isArray(entry.payload.messages) ||
      Date.now() - entry.t > FEED_CACHE_MAX_AGE
    ) {
      return null;
    }
    return entry.payload;
  } catch {
    return null;
  }
}

function writeFeedCache(payload) {
  try {
    localStorage.setItem(
      feedCacheKey(),
      JSON.stringify({ t: Date.now(), payload })
    );
  } catch {
    // private mode / quota — the cache is an optimisation, never a requirement
  }
}

// Fill an empty store from the cache. True when the caller can paint now; the
// request already in flight then settles whether that paint is still right.
function hydrateFromCache() {
  if (loaded || !isPlainFeed() || messages.size > 0 || paintedCache) {
    return false;
  }
  const cached = readFeedCache();
  if (!cached) {
    return false;
  }
  cached.messages.forEach((m) => messages.set(m.id, m));
  viewer = cached.viewer || viewer;
  paintedCache = {
    raw: feedPayloadString(cached),
    ids: new Set(messages.keys()),
  };
  return true;
}

// A #m-<id> permalink (how the board used to link to a moment) scrolls to its
// row and flashes it, once per page load. A moment that is not on the page —
// a reply, or one older than the feed's window — has its own page.
function handlePermalink() {
  if (permalinkHandled) {
    return;
  }
  permalinkHandled = true;
  const h = window.location.hash.match(/^#m-(\d+)$/);
  if (!h) {
    return;
  }
  setTimeout(() => {
    let found = false;
    let listed = false;
    widgets.forEach((w) => {
      const list = w.els?.list;
      if (!list?.querySelector) {
        return;
      }
      listed = true;
      const row = list.querySelector(`[data-id="${h[1]}"]`);
      if (row) {
        found = true;
        row.scrollIntoView({ block: "center", behavior: scrollBehavior() });
        row.classList.add("shoutbox__item--new");
      }
    });
    if (listed && !found) {
      DiscourseURL.routeTo(`/shoutbox/m/${h[1]}`);
    }
  }, 300);
}

// The page shows one view at a time: the newest moments — all of them, or
// one tag's (/shoutbox?tag=x) — or one of the tabbed views, each asked for
// as ?view=…: the popular ranking, the moments of the people the viewer
// follows, the viewer's bookmarks. A search shows its results over the feed
// and the tag view. A mount for another view than the store holds starts
// that view over — the stored messages are the old view's, and so is any
// request still in flight (every loader drops its answer). Leaving the page
// hands the store back to the plain feed. `force` starts the same view over
// too (a search ended).
const VIEWS = ["feed", "popular", "following", "bookmarks"];

function switchView(kind, tag, { force = false, user = null } = {}) {
  // a user's page (/shoutbox/u/:name) is a view of its own, named by the
  // user rather than by a ?view= word
  kind =
    kind === "user" && user ? "user" : VIEWS.includes(kind) ? kind : "feed";
  tag = kind === "feed" ? tag || null : null;
  if (
    !force &&
    kind === viewKind &&
    tag === tagFilter &&
    (kind !== "user" || user === userFilter)
  ) {
    return;
  }
  viewKind = kind;
  tagFilter = tag;
  userFilter = kind === "user" ? user : null;
  profileUser = null;
  userTotal = 0;
  userMissing = false;
  siteTagInfo = null;
  viewSeq += 1;
  loaded = false;
  loading = false;
  paintedCache = null;
  lastSeenId = 0;
  messages.clear();
  followingIds = new Set();
  followingCount = 0;
  resetSearch();
  resetPage();
}

// The plain feed — the one view the cached payload is a copy of
const isPlainFeed = () => viewKind === "feed" && !tagFilter;

// A list whose order is the server's alone (the ranking, the order moments
// were kept): nothing lands on it live, and it pages through its own loader
const isServerOrderedList = () =>
  viewKind === "popular" || viewKind === "bookmarks";

// A view that is the signed-in viewer's own: shown as a way in to log on
// for everybody else, and never asked for
const isPersonalView = () =>
  viewKind === "following" || viewKind === "bookmarks";

// A search off: its words, its count and the request it may still have out
function resetSearch() {
  clearTimeout(searchTimer);
  searchQuery = "";
  searchTotal = 0;
}

// No page under the one on screen, none on its way
function resetPage() {
  moreAvailable = false;
  pageCursor = null;
  pageLoading = false;
  popularIds = [];
  bookmarkOrder = [];
}

// Whether a stored moment belongs to what the list shows: a search lists the
// moments whose text holds its words (the server matched the same way), a
// tag view the moments carrying the tag, the following view the moments of
// the people the viewer follows, a user's page that user's (a live event can
// be judged by those too), the plain feed every moment
const inView = (m) => {
  // a user's page holds that user's moments alone — under a search too
  if (viewKind === "user" && m.user?.username?.toLowerCase() !== userFilter) {
    return false;
  }
  if (searchQuery) {
    return (m.message || "").toLowerCase().includes(searchQuery.toLowerCase());
  }
  if (viewKind === "following") {
    return followingIds.has(m.user?.id);
  }
  return !tagFilter || (m.tags || []).includes(tagFilter);
};

// The list endpoint's query for the feed-shaped view on screen, with the
// cursor asked for: a tag view adds its tag, the following view its feed,
// a user's page its user
function listQuery({ after = 0, before = 0 } = {}) {
  const params = new URLSearchParams();
  if (after > 0) {
    params.set("after_id", after);
  }
  if (before > 0) {
    params.set("before_id", before);
  }
  if (viewKind === "following") {
    params.set("feed", "following");
  }
  if (viewKind === "user") {
    params.set("username", userFilter);
  }
  if (tagFilter) {
    params.set("tag", tagFilter);
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function loadMessages(afterId = 0) {
  // a search and the server-ordered lists load their own first page
  // (loadFirstPage)
  if (searchQuery || isServerOrderedList()) {
    return Promise.resolve();
  }
  // the view this request belongs to (switchView): an answer that comes
  // back after the view changed answered the old one, and is dropped
  const seq = viewSeq;
  const qs = listQuery({ after: afterId });
  const fullLoad = afterId === 0 && isPlainFeed();
  return ajax(`/shoutbox/messages.json${qs}`)
    .then((payload) => {
      if (seq !== viewSeq) {
        return;
      }
      viewer = payload.viewer || viewer;
      // whose moments the following view lists — its first page says (the
      // catch-up polls bring moments only)
      if (afterId === 0 && viewKind === "following") {
        followingIds = new Set(payload.following_ids || []);
        followingCount = payload.following_count || 0;
      }
      // who a user's page is for, and how many moments they have — its first
      // page says (the catch-up polls bring moments only)
      if (afterId === 0 && viewKind === "user") {
        profileUser = payload.profile_user || null;
        userTotal = payload.total || 0;
      }
      const fresh = payload.messages || [];
      // A catch-up poll with nothing to catch up on repaints nothing: the old
      // full rebuild re-created every image and jumped the page every minute
      if (afterId > 0 && fresh.length === 0) {
        return;
      }
      loaded = true;
      let painted = null;
      if (fullLoad) {
        writeFeedCache(payload);
        painted = paintedCache;
        paintedCache = null;
        if (
          painted &&
          painted.raw === feedPayloadString(payload) &&
          painted.ids.size === messages.size
        ) {
          // exactly the feed already on screen: the rows stay. What they do
          // not carry is brought up to date — the paint from the cache knew
          // nothing of whether an older page follows, and the list's end
          // asks for that page
          moreAvailable = payload.more === true;
          pageCursor = payload.before ?? null;
          widgets.forEach((w) => {
            w.pageState = "more";
            updateSentinel(w);
          });
          widgets.forEach(maybeLoadMore);
          handlePermalink();
          return;
        }
      }
      // a copy painted from the cache that the server no longer returns —
      // deleted elsewhere since — goes
      if (painted) {
        const freshIds = new Set(fresh.map((m) => m.id));
        painted.ids.forEach((id) => {
          if (!freshIds.has(id)) {
            messages.delete(id);
          }
        });
      }
      fresh.forEach((m) => {
        // A full load carries the truth for every message it returns, so a
        // stored copy (one painted from the cache may be stale) is replaced;
        // a catch-up poll only brings what is new
        if (afterId === 0 || !messages.has(m.id)) {
          messages.set(m.id, m);
        }
      });
      if (afterId === 0) {
        // whether an older page follows, and how to ask for it (the
        // catch-up polls bring moments only) — set before the rows are
        // built: the list's sentinel reads them as it is placed
        moreAvailable = payload.more === true;
        pageCursor = payload.before ?? null;
      }
      widgets.forEach((w) =>
        w.refresh({ animateFromId: afterId > 0 ? afterId : null })
      );
      if (afterId === 0) {
        // a tag view learns which site tag it is showing (the catch-up
        // polls bring moments only, and never touch the tag's card), a
        // user's page who it is for
        siteTagInfo = tagFilter ? payload.tag || null : null;
        widgets.forEach(fillTagView);
        widgets.forEach(fillUserHead);
        handlePermalink();
      }
    })
    .catch((e) => {
      if (seq !== viewSeq) {
        return;
      }
      // allow a later mount/poll to retry
      loading = false;
      // a feed painted from the cache stays on screen — stale beats "failed"
      if (e?.jqXHR?.status !== 403 && !paintedCache) {
        if (viewKind === "user" && e?.jqXHR?.status === 404) {
          // no such user: said in the list, where the page would be
          userMissing = true;
          loaded = true;
          widgets.forEach((w) => w.refresh());
        } else {
          widgets.forEach((w) => w.showError());
        }
      }
    });
}

// The first page of whatever the page shows. A personal view of a visitor
// who is not signed in asks for nothing: the list says how to log on
function loadFirstPage() {
  if (isPersonalView() && viewer && !viewer.signed_in) {
    loading = false;
    loaded = true;
    widgets.forEach((w) => w.refresh());
    return;
  }
  loading = true;
  if (searchQuery) {
    runSearch();
  } else if (viewKind === "popular") {
    loadPopularPage();
  } else if (viewKind === "bookmarks") {
    loadBookmarksPage();
  } else {
    loadMessages();
  }
}

// The first page of the bookmarks view's list: the viewer's own, in the
// order they were kept. The rows go into the shared store like any others
// (edits and deletions reach them the way they reach a feed row); the list
// itself is bookmarkOrder, the server's `order`.
function loadBookmarksPage() {
  const seq = viewSeq;
  return ajax("/shoutbox/messages.json?feed=bookmarks")
    .then((payload) => {
      if (seq !== viewSeq) {
        return;
      }
      loading = false;
      loaded = true;
      viewer = payload.viewer || viewer;
      (payload.messages || []).forEach((m) => messages.set(m.id, m));
      bookmarkOrder = payload.order || [];
      moreAvailable = payload.more === true;
      pageCursor = payload.before ?? null;
      lastSeenId = Math.max(lastSeenId, maxId());
      widgets.forEach((w) => w.refresh());
    })
    .catch(() => {
      if (seq !== viewSeq) {
        return;
      }
      loading = false;
      widgets.forEach((w) => w.showError());
    });
}

// The first page of the popular view's list: the ranking, best first. The
// rows go into the shared store like any others (likes, edits and deletions
// reach them the way they reach a feed row); the list itself is popularIds.
function loadPopularPage() {
  const seq = viewSeq;
  return ajax(`/shoutbox/popular.json?offset=0&limit=${POPULAR_PAGE}`)
    .then((payload) => {
      if (seq !== viewSeq) {
        return;
      }
      loading = false;
      loaded = true;
      const fresh = payload.messages || [];
      fresh.forEach((m) => messages.set(m.id, m));
      popularIds = fresh.filter((m) => !m.reply_to_id).map((m) => m.id);
      moreAvailable = payload.more === true;
      pageCursor = payload.next ?? null;
      lastSeenId = Math.max(lastSeenId, maxId());
      widgets.forEach((w) => w.refresh());
    })
    .catch(() => {
      if (seq !== viewSeq) {
        return;
      }
      loading = false;
      widgets.forEach((w) => w.showError());
    });
}

// The search endpoint's address for the words on screen. On a user's page the
// search stays within that user's moments, the way a search on an X profile
// does; every other view searches the whole board.
function searchUrl(suffix) {
  const user =
    viewKind === "user" ? `&username=${encodeURIComponent(userFilter)}` : "";
  return `/shoutbox/search.json?q=${encodeURIComponent(searchQuery)}${user}${suffix}`;
}

// The first page of a search. The store becomes the results' — a search
// starts its own view over, the way another tag does — so it is asked with
// no cursor, and paged after that by loadOlder.
function runSearch() {
  const q = searchQuery;
  if (!q) {
    return Promise.resolve();
  }
  viewSeq += 1;
  const seq = viewSeq;
  loaded = false;
  paintedCache = null;
  lastSeenId = 0;
  messages.clear();
  resetPage();
  loading = true;
  return ajax(searchUrl(""))
    .then((payload) => {
      if (seq !== viewSeq) {
        return;
      }
      loading = false;
      loaded = true;
      viewer = payload.viewer || viewer;
      searchTotal = payload.total || 0;
      (payload.messages || []).forEach((m) => messages.set(m.id, m));
      moreAvailable = payload.more === true;
      pageCursor = payload.before ?? null;
      lastSeenId = Math.max(lastSeenId, maxId());
      // from the top, whatever the feed was scrolled to
      widgets.forEach((w) => w.resetScroll?.());
      widgets.forEach((w) => w.refresh());
    })
    .catch(() => {
      if (seq !== viewSeq) {
        return;
      }
      loading = false;
      widgets.forEach((w) => w.showError());
    });
}

// The page under the one on screen, whichever view is showing — the
// sentinel asks for it as it comes near the viewport (buildSentinel). Rows
// already in the store (a live event put them there) keep their stored copy.
function loadOlder() {
  if (pageLoading || !moreAvailable || !loaded || pageCursor == null) {
    return Promise.resolve();
  }
  const seq = viewSeq;
  pageLoading = true;
  widgets.forEach((w) => w.setPageState?.("loading"));
  const request = searchQuery
    ? ajax(searchUrl(`&before_id=${pageCursor}`))
    : viewKind === "popular"
      ? ajax(
          `/shoutbox/popular.json?offset=${pageCursor}&limit=${POPULAR_PAGE}`
        )
      : viewKind === "bookmarks"
        ? ajax(`/shoutbox/messages.json?feed=bookmarks&before_id=${pageCursor}`)
        : ajax(`/shoutbox/messages.json${listQuery({ before: pageCursor })}`);
  return request
    .then((payload) => {
      if (seq !== viewSeq) {
        return;
      }
      pageLoading = false;
      (payload.messages || []).forEach((m) => {
        if (!messages.has(m.id)) {
          messages.set(m.id, m);
        }
      });
      const fresh = (payload.messages || []).filter((m) => !m.reply_to_id);
      if (viewKind === "popular") {
        popularIds = popularIds.concat(fresh.map((m) => m.id));
      }
      if (viewKind === "bookmarks") {
        bookmarkOrder = bookmarkOrder.concat(payload.order || []);
      }
      moreAvailable = payload.more === true;
      pageCursor =
        viewKind === "popular"
          ? (payload.next ?? null)
          : (payload.before ?? null);
      lastSeenId = Math.max(lastSeenId, maxId());
      // under the rows on screen: the ranking and the bookmarks in their
      // own order (the server's `order` — a kept reply is a row of its own
      // here), the rest newest first (the pages come oldest first)
      widgets.forEach((w) =>
        w.appendPage?.(
          viewKind === "bookmarks"
            ? (payload.order || [])
                .map((id) => messages.get(id))
                .filter(Boolean)
            : viewKind === "popular"
              ? fresh
              : [...fresh].reverse()
        )
      );
    })
    .catch(() => {
      if (seq !== viewSeq) {
        return;
      }
      pageLoading = false;
      widgets.forEach((w) => w.setPageState?.("error"));
    });
}

// The search box's words changed: every box of the page shows them
// (widget.syncSearch), and once the typing stops the list becomes the
// search's results. Emptied, the page goes back to the view it was showing —
// fetched again, the store having been the search's.
function setSearch(q) {
  q = String(q || "").trim();
  if (q === searchQuery) {
    return;
  }
  clearTimeout(searchTimer);
  searchQuery = q;
  searchTotal = 0;
  widgets.forEach((w) => w.syncSearch?.());
  if (!q) {
    // a user's page names its user again: without it the view would be read
    // as the plain feed
    switchView(viewKind, tagFilter, { force: true, user: userFilter });
    widgets.forEach((w) => w.showLoading?.());
    widgets.forEach((w) => w.resetScroll?.());
    startShared();
    return;
  }
  widgets.forEach((w) => w.setPageState?.("loading"));
  searchTimer = setTimeout(runSearch, SEARCH_DEBOUNCE_MS);
}

// Pull the feed before anything mounts (the initializer calls this while the
// app is still booting on /shoutbox), so the round trip overlaps the boot
// instead of following it. Must never be able to take the page down. The
// plain feed's alone: a tag view and the tabbed views (?view=…) load when
// the board mounts — a personal one has to know the visitor first — and a
// user's page (/shoutbox/u/…) is never the feed.
export function preloadShoutbox(appContainer) {
  try {
    const params = new URLSearchParams(window.location.search);
    if (
      params.has("tag") ||
      params.has("view") ||
      /\/shoutbox\/u\//.test(window.location.pathname)
    ) {
      return;
    }
    startShared({ appContainer });
    loadEmojis();
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("shoutbox: preload skipped", e);
  }
}

// POST-response path of the Discourse pattern: the creator's own client
// applies the new reply IMMEDIATELY from the response (zero delay); the
// MessageBus echo later finds the id already known and no-ops — no double
// counts, no double rows.
function applyNewReply(m) {
  if (!m) {
    return;
  }
  if (messages.has(m.id)) {
    // the live echo outran this answer (the server publishes before it
    // renders): the count and the rows are in already — what only the
    // answer knows is that this is the viewer's own post, so the page
    // makes sure it is on screen
    widgets.forEach((w) => w.insertReplyRow?.(m, { own: true }));
    return;
  }
  if (m.reply_to_id && messages.has(m.reply_to_id)) {
    const pm = messages.get(m.reply_to_id);
    if (pm) {
      pm.reply_count = (pm.reply_count || 0) + 1;
      widgets.forEach((w) => {
        const btn = w.els?.list?.querySelector?.(
          `[data-id="${m.reply_to_id}"] .shoutbox__comment-btn`
        );
        // the first reply of a message gives its comment button a number
        let label = btn?.querySelector(".number");
        if (btn && !label) {
          label = el("span", "number");
          btn.appendChild(label);
        }
        if (label) {
          label.textContent = String(pm.reply_count);
        }
      });
    }
  }
  messages.set(m.id, m);
  lastSeenId = Math.max(lastSeenId, m.id);
  widgets.forEach((w) => w.insertReplyRow?.(m, { own: true }));
}

// A message as the live channel hands it out was serialized for whoever
// acted on it — its author, on a create as on an edit — and so carries THAT
// user's likes, bookmarks and rights (can_edit, can_delete). The viewer's
// board keeps the viewer's own: what the store already knew of the moment
// and, for one just arrived, neither a like nor a bookmark, plus the rights
// a viewer has over somebody else's moment. (Without this, another person's
// edit lit their heart and bookmark on every board that showed the moment.)
function settleForViewer(m) {
  if (!m || (m.user?.id != null && m.user?.id === viewer?.id)) {
    return m;
  }
  const known = messages.get(m.id);
  return {
    ...m,
    liked: known ? !!known.liked : false,
    bookmarked: known ? !!known.bookmarked : false,
    can_edit: false,
    can_delete: !!(viewer && viewer.staff),
  };
}

// The shared store's engine: the "/shoutbox" MessageBus subscription and the
// 60s catch-up poll, plus (unless `load` is off) the first pull of the feed
// list. A surface that fetches its own data — the detail page — passes
// `load: false`: it still needs the live events, which is what makes it
// update without a reload.
const startShared = ({ load = true, appContainer = null } = {}) => {
  if (!busStarted) {
    const messageBus =
      (appContainer || container())?.lookup("service:message-bus") ||
      window.MessageBus;
    if (messageBus) {
      // flagged only once the subscription is real — a call before the
      // container exists must not lock the mount's own call out
      busStarted = true;
      messageBus.subscribe("/shoutbox", (data) => {
        if (data?.type === "created" && data.message) {
          const m = settleForViewer(data.message);
          // whatever lands moves the ranking — own posts too, whose echo is
          // the only event the creator's page sees
          popularStaleSoon();
          rememberSiteTags(m);
          // dedupe FIRST: the creator's own client already applied this
          // message from the POST response (applyNewReply) — a second count
          // bump or row here would double everything
          if (!messages.has(m.id)) {
            if (m.reply_to_id && messages.has(m.reply_to_id)) {
              const pm = messages.get(m.reply_to_id);
              if (pm) {
                pm.reply_count = (pm.reply_count || 0) + 1;
                widgets.forEach((w) => {
                  const btn = w.els.list?.querySelector?.(
                    `[data-id="${m.reply_to_id}"] .shoutbox__comment-btn`
                  );
                  if (btn) {
                    let label = btn.querySelector(".number");
                    if (!label) {
                      label = el("span", "number");
                      btn.appendChild(label);
                    }
                    label.textContent = String(pm.reply_count);
                  }
                });
              }
            }
            messages.set(m.id, m);
            lastSeenId = Math.max(lastSeenId, m.id);
            // a user's page counts what it lists: their moment landing live
            // is one more (the count is the first page's, and stays its own
            // until the page asks again)
            if (
              viewKind === "user" &&
              !m.reply_to_id &&
              m.user?.username?.toLowerCase() === userFilter
            ) {
              userTotal += 1;
              widgets.forEach(fillUserHead);
            }
            widgets.forEach((w) => {
              w.insertReplyRow?.(m);
              if (!m.reply_to_id) {
                w.appendRow(m, { isNew: true });
              }
            });
          }
        } else if (data?.type === "updated" && data.message) {
          const m = settleForViewer(data.message);
          if (!messages.has(m.id)) {
            return;
          }
          rememberSiteTags(m);
          messages.set(m.id, m);
          widgets.forEach((w) => w.updateRow(m));
        } else if (data?.type === "link_preview") {
          // the first link's card, made apart from the posting: it joins the
          // moment every surface already holds, and only its row is drawn
          // again — never while its words are being edited (those are the
          // user's in progress; the card is there when they are done)
          const m = messages.get(data.id);
          if (!m) {
            return;
          }
          m.link_preview = data.link_preview || null;
          if (editing && editing.id === m.id) {
            return;
          }
          widgets.forEach((w) => w.updateRow(m));
        } else if (data?.type === "liked") {
          popularStaleSoon();
          const m = messages.get(data.id);
          // the count is everybody's; the lit heart is the liker's alone —
          // the channel is public, and every subscriber hears every like
          const own = data.user_id != null && data.user_id === viewer?.id;
          if (m) {
            m.like_count = data.like_count;
            if (own) {
              m.liked = data.liked;
            }
          }
          widgets.forEach((w) => {
            const btn = w.els.list?.querySelector?.(
              `[data-id="${data.id}"] .shoutbox__like`
            );
            if (btn) {
              renderLikeBtn(
                btn,
                m || { like_count: data.like_count, liked: own && data.liked }
              );
            }
            // the detail parent card's read-only like count sits outside the
            // list — widgets that care re-render it themselves
            w.onBusLike?.({ ...data, own });
          });
        } else if (data?.type === "pinned") {
          const m = messages.get(data.id);
          if (m) {
            m.pinned = data.pinned;
          }
          // pinned ordering changes — the view's first page again
          loading = false;
          loaded = false;
          resetPage();
          loadFirstPage();
        } else if (data?.type === "deleted") {
          // a deletion moves the ranking even when the message is not on
          // this page (a hot one older than the feed's window)
          popularStaleSoon();
          if (!messages.has(data.id)) {
            return;
          }
          const dead = messages.get(data.id);
          messages.delete(data.id);
          // settle the parent's count ONCE, before any row goes: several
          // widgets may be mounted (the detail page registers two), and
          // they all repaint their counters from this one shared number
          const pm = dead?.reply_to_id ? messages.get(dead.reply_to_id) : null;
          if (pm && pm.reply_count > 0) {
            pm.reply_count -= 1;
          }
          // ... and theirs going is one fewer
          if (
            viewKind === "user" &&
            dead &&
            !dead.reply_to_id &&
            dead.user?.username?.toLowerCase() === userFilter
          ) {
            userTotal = Math.max(0, userTotal - 1);
            widgets.forEach(fillUserHead);
          }
          widgets.forEach((w) => {
            if (pm) {
              const btn = w.els.list?.querySelector?.(
                `[data-id="${dead.reply_to_id}"] .shoutbox__comment-btn`
              );
              const label = btn?.querySelector(".number");
              if (label) {
                if (pm.reply_count > 0) {
                  label.textContent = String(pm.reply_count);
                } else {
                  label.remove();
                }
              }
            }
            w.removeRow(data.id);
          });
        }
      });
    }

    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (document.visibilityState === "visible") {
          catchUp();
        }
      }, 60000);
    }

    // the site's tags are what # suggests: have them in before the first #
    if (viewer?.can_post) {
      loadSiteTags();
    }
  }

  if (load && !loading && !loaded) {
    loadFirstPage();
  }
};

// ── rich text rendering ──────────────────────────────────────────────────────

function loadEmojis() {
  emojiPromise ||= ajax("/emojis.json")
    .then((groups) => {
      const map = new Map();
      Object.values(groups || {}).forEach((group) =>
        (group || []).forEach((e) => {
          if (e?.name && e.url) {
            map.set(e.name, e.url);
          }
        })
      );
      emojiMap = map;
      return map;
    })
    .catch(() => {
      emojiMap = emojiMap || new Map();
      return emojiMap;
    });
  return emojiPromise;
}

const EMOJI_SPLIT = /(:[a-zA-Z0-9_+-]+:)/g;
// non-global twin of the splitter (a /g regex keeps state across .test calls)
const EMOJI_SHORTCODE_RE = /:[a-zA-Z0-9_+-]+:/;
// an @name, with the character it follows: a name is not named inside an
// address or a mail one ("me@example.com" names nobody) — the character
// before the @ must not be a word character or a dot
const MENTION_SPLIT =
  /(^|[^\w.])@[a-zA-Z0-9_](?:[a-zA-Z0-9_.-]*[a-zA-Z0-9_])?/g;
const TAG_SPLIT = /(#[a-zA-Z0-9_-]+)/g;
// a name a hashtag can spell — what the server counts as a tag
const TAG_NAME_RE = /^[a-zA-Z0-9_-]{1,40}$/;
const QUOTE_SPLIT = /(\[quote(?:="([^"]*)")?\]([\s\S]*?)\[\/quote\])/g;
const MD_SPLIT = /(\*\*[^*]+\*\*|`[^`\n]+`|\*[^*\n]+\*)/g;

const appendTextWithMentions = (parent, text) => {
  let at = 0;
  for (const m of text.matchAll(MENTION_SPLIT)) {
    const name = m[0].slice(m[1].length);
    appendTextWithTag(parent, text.slice(at, m.index + m[1].length));
    const a = makeLink(
      `/u/${name.slice(1).toLowerCase()}`,
      "shoutbox__mention"
    );
    a.textContent = name;
    parent.appendChild(a);
    at = m.index + m[0].length;
  }
  appendTextWithTag(parent, text.slice(at));
};

// A #word is a link only when the server accepted it as one of the
// message's tags — the site's tags (ShoutboxMessage.resolve_tags). The text
// keeps any other #word as plain text.
function appendTextWithTag(parent, text) {
  text.split(TAG_SPLIT).forEach((part) => {
    if (!part) {
      return;
    }
    const m = part.match(/^#([a-zA-Z0-9_-]+)$/);
    const name = m && m[1].toLowerCase();
    if (name && renderTags.has(name)) {
      const a = makeLink(
        `/shoutbox?tag=${encodeURIComponent(name)}`,
        "shoutbox__tag"
      );
      a.textContent = part;
      parent.appendChild(a);
    } else {
      // the last stop of the chain: the words themselves, censored ones masked
      parent.appendChild(document.createTextNode(censored(part)));
    }
  });
}

// An address in the text is a link, as on every short feed — and it is one
// whole: nothing inside it is an emoji, a mention or a #tag (the chain below
// runs on the text BETWEEN addresses). One that leaves this site opens in its
// own tab and is not vouched for; one inside it goes through the router like
// any other internal link.
const URL_SPLIT = /((?:https?:\/\/|www\.)[^\s<>"'`]+)/gi;
// the sentence's punctuation rides along at the end of a pasted address
const URL_TAIL_RE = /[.,!?;:、。，！？；：…]+$/;
const URL_PAIRS = [
  [")", "("],
  ["]", "["],
  ["）", "（"],
];

const splitUrl = (raw) => {
  const cut = URL_TAIL_RE.exec(raw);
  let url = cut ? raw.slice(0, cut.index) : raw;
  let tail = cut ? cut[0] : "";
  // a closing bracket the address never opened belongs to the sentence
  for (const [close, open] of URL_PAIRS) {
    while (
      url.endsWith(close) &&
      url.split(close).length > url.split(open).length
    ) {
      url = url.slice(0, -1);
      tail = close + tail;
    }
  }
  return { url, tail };
};

const isOwnAddress = (href) => {
  try {
    return (
      new URL(href, window.location.origin).origin === window.location.origin
    );
  } catch {
    return false;
  }
};

function appendTextWithLinks(parent, text) {
  text.split(URL_SPLIT).forEach((part) => {
    if (!part) {
      return;
    }
    if (!/^(?:https?:\/\/|www\.)/i.test(part)) {
      appendTextWithEmoji(parent, part);
      return;
    }
    const { url, tail } = splitUrl(part);
    // a topic's card (appendLinkCards) stands for its address: the address
    // leaves the text, and only what was not part of it stays
    if (renderLinkCards.has(url)) {
      if (tail) {
        parent.appendChild(document.createTextNode(tail));
      }
      return;
    }
    const a = makeLink(
      /^www\./i.test(url) ? `https://${url}` : url,
      "shoutbox__link"
    );
    if (!isOwnAddress(a.href)) {
      a.target = "_blank";
      a.rel = "noopener nofollow ugc";
    }
    a.textContent = url;
    parent.appendChild(a);
    if (tail) {
      parent.appendChild(document.createTextNode(tail));
    }
  });
}

const appendTextWithEmoji = (parent, text) => {
  text.split(EMOJI_SPLIT).forEach((part) => {
    if (!part) {
      return;
    }
    const m = part.match(/^:([a-zA-Z0-9_+-]+):$/);
    const src = m && emojiMap?.get(m[1]);
    if (src) {
      const img = document.createElement("img");
      img.className = "shoutbox__emoji";
      img.src = src;
      img.alt = part;
      img.title = part;
      img.loading = "lazy";
      parent.appendChild(img);
    } else {
      appendTextWithMentions(parent, part);
    }
  });
};

// Quote blocks first, then line-level markdown, then the inline chain.
// `media` (the serializer's upload:// short url → { url, width, height })
// reserves each image's box before the file decodes. `tags` are the
// message's own (the serializer's): they decide which #words are links.
// `linkCards` (the serializer's topic_links) are the site topics the text
// addresses: those addresses leave the text for the cards drawn after it
// (appendLinkCards). Rendering is synchronous, so the sets ride in module
// variables down the chain (appendTextWithTag, appendTextWithLinks) instead
// of a parameter on six functions.
function renderRichText(
  parent,
  text,
  media = null,
  tags = [],
  linkCards = null
) {
  const outer = renderTags;
  const outerCards = renderLinkCards;
  renderTags = new Set(tags || []);
  renderLinkCards = new Map(Object.entries(linkCards || {}));
  try {
    text.split(QUOTE_SPLIT).forEach((part) => {
      if (!part) {
        return;
      }
      const q =
        part.match(/^\[quote="([^"]*)"\]([\s\S]*)\[\/quote\]$/) ||
        part.match(/^\[quote\]([\s\S]*)\[\/quote\]$/);
      if (q) {
        const bq = el("blockquote", "shoutbox__quote");
        if (q[1]) {
          bq.appendChild(el("div", "shoutbox__quote-author", `@${q[1]}`));
        }
        const body = el("div", "shoutbox__quote-body");
        renderRichText(body, q[2].trim(), media, tags, linkCards);
        bq.appendChild(body);
        parent.appendChild(bq);
        return;
      }
      renderLines(parent, part, media);
    });
  } finally {
    renderTags = outer;
    renderLinkCards = outerCards;
  }
}

// ── topic link cards ─────────────────────────────────────────────────────────
// A moment that addresses a topic of this forum carries a card for it after
// the text and pictures, the way X previews a link: the category, the title,
// the first post's excerpt and the counts, the whole card one link to the
// topic. The server names the addresses that have a card, and only for
// topics the viewer may see — any other address stays the link it was.
function buildLinkCard(card) {
  const a = makeLink(card.url, "shoutbox__linkcard");
  if (card.category) {
    a.appendChild(el("span", "shoutbox__linkcard-site", card.category));
  }
  const title = el("span", "shoutbox__linkcard-title", card.title);
  a.appendChild(title);
  if (card.excerpt) {
    // the stored excerpt is escaped text with entities (&hellip;) and line
    // breaks — core's topic lists render it as HTML; here it stays text, so
    // the entities are decoded into the characters they name, and the lines
    // fold into one (the card clamps to two)
    a.appendChild(
      el("span", "shoutbox__linkcard-excerpt", decodeEntities(card.excerpt))
    );
  }
  const meta = el("span", "shoutbox__linkcard-meta");
  if (card.replies > 0) {
    meta.appendChild(
      linkCardStat(
        "far-comment",
        card.replies,
        i18n("shoutbox.side_replies", { n: card.replies })
      )
    );
  }
  if (card.likes > 0) {
    meta.appendChild(
      linkCardStat(
        "far-heart",
        card.likes,
        i18n("shoutbox.side_likes", { n: card.likes })
      )
    );
  }
  // a topic with nothing counted yet shows no empty row of counts
  if (meta.childNodes.length > 0) {
    a.appendChild(meta);
  }
  return a;
}

// a card's count: an icon and its number, the sidebar's excerpt stats' way,
// the count spelled out for the pointer and assistive tech
function linkCardStat(icon, n, title) {
  const stat = el("span", "shoutbox__linkcard-stat");
  stat.title = title;
  stat.innerHTML = iconHTML(icon);
  stat.appendChild(el("span", "number", String(n)));
  return stat;
}

// The moment's cards in one row, after the text and pictures: a card per
// topic its words address (up to the server's limit), then the card of its
// first link (the builders under "the first link's card" below). Nothing
// when the moment has neither.
function appendLinkCards(parent, m) {
  const cards = Object.values(m.topic_links || {});
  const preview = m.link_preview?.title ? m.link_preview : null;
  if (cards.length === 0 && !preview) {
    return;
  }
  const wrap = el("div", "shoutbox__linkcards");
  cards.forEach((card) => wrap.appendChild(buildLinkCard(card)));
  if (preview) {
    wrap.appendChild(
      preview.embed ? buildVideoCard(preview) : buildPageCard(preview)
    );
  }
  parent.appendChild(wrap);
}

// The addresses a card stands for — the topics' and the first link's — as
// one map for renderRichText: an address with a card leaves the text, and
// only what was not part of it stays.
function coveredAddresses(m) {
  const covered = { ...(m.topic_links || {}) };
  if (m.link_preview?.url) {
    covered[m.link_preview.url] = null;
  }
  return covered;
}

// ── the first link's card (a preview of what it leads to) ────────────────────
// The first link in a moment's words gets one card, the way X previews a
// link. A page: its site, title, description and picture, the whole card one
// link. A YouTube or Bilibili video: its cover with a play button over it —
// the video plays where the card is — and, under it, the site, the title (a
// link to the video's page) and the channel. The server makes the card
// apart from the posting (a job), so it can arrive after the moment: the
// "link_preview" event brings it to the boards that are open. Every word of
// it comes from another site: it goes in as text, never as markup. It joins
// the row of topic cards (appendLinkCards).

// A video: the cover in the video's own 16:9 frame, a play button over it;
// under it the site, the title and the channel. The card itself is not a
// link — a click on it that is neither the button nor the title opens the
// moment, as a click anywhere on its row does.
function buildVideoCard(preview) {
  const card = el("div", "shoutbox__linkcard shoutbox__linkcard--video");
  const media = el("div", "shoutbox__linkcard-media");

  // the cover fills the frame (the stylesheet does it); it sits outside the
  // button — a button is no containing block for a percentage height — and
  // the button lies over it, transparent but for the play sign
  const cover = previewImg(preview.image, "shoutbox__linkcard-cover");
  if (cover) {
    cover.addEventListener("error", () => media.classList.add("is-broken"), {
      once: true,
    });
    media.appendChild(cover);
  } else {
    media.classList.add("is-broken");
  }

  const play = document.createElement("button");
  play.type = "button";
  play.className = "shoutbox__linkcard-play";
  play.title = i18n("shoutbox.preview_play");
  play.setAttribute("aria-label", i18n("shoutbox.preview_play"));
  const badge = el("span", "shoutbox__linkcard-badge");
  badge.innerHTML = PLAY_ICON_SVG;
  play.appendChild(badge);
  play.addEventListener("click", (event) => {
    event.stopPropagation();
    playVideo(media, preview.embed);
  });

  media.appendChild(play);
  card.appendChild(media);
  card.appendChild(buildPreviewText(preview, "shoutbox__linkcard-text"));
  return card;
}

// A page: its site, title and description on the left, a square cut of its
// picture on the right — the whole card one link to the page. A page with
// no picture, or whose picture does not load, keeps the words alone.
function buildPageCard(preview) {
  const a = makeLink(
    previewHref(preview),
    "shoutbox__linkcard shoutbox__linkcard--page"
  );
  a.target = "_blank";
  a.rel = "noopener nofollow ugc";
  const body = el("span", "shoutbox__linkcard-body");
  body.appendChild(el("span", "shoutbox__linkcard-site", preview.site));
  body.appendChild(el("span", "shoutbox__linkcard-title", preview.title));
  if (preview.text) {
    body.appendChild(el("span", "shoutbox__linkcard-excerpt", preview.text));
  }
  a.appendChild(body);

  const img = previewImg(preview.image, "shoutbox__linkcard-thumb-img");
  if (img) {
    const thumb = el("span", "shoutbox__linkcard-thumb");
    img.addEventListener("error", () => thumb.remove(), { once: true });
    thumb.appendChild(img);
    a.appendChild(thumb);
  }
  return a;
}

function buildPreviewText(preview, cls) {
  const text = makeLink(previewHref(preview), cls);
  text.target = "_blank";
  text.rel = "noopener nofollow ugc";
  text.appendChild(el("span", "shoutbox__linkcard-site", preview.site));
  text.appendChild(el("span", "shoutbox__linkcard-title", preview.title));
  if (preview.text) {
    text.appendChild(el("span", "shoutbox__linkcard-by", preview.text));
  }
  return text;
}

// Where a card leads: the page's own address as the server resolved it, or
// (a card without one) the link as it stands in the text
function previewHref(preview) {
  if (preview.link) {
    return preview.link;
  }
  return /^www\./i.test(preview.url || "")
    ? `https://${preview.url}`
    : preview.url;
}

// A card's picture, out of the server's card: this site's own copy (a path
// here) or the page's own address. Anything else draws nothing, and the
// card stays words. `alt` stays empty — the title beside it says what it is.
function previewImg(src, cls) {
  const url = typeof src === "string" ? src.trim() : "";
  const ok =
    /^https?:\/\//i.test(url) || (url.startsWith("/") && !url.startsWith("//"));
  if (!ok) {
    return null;
  }
  const img = document.createElement("img");
  img.className = cls;
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.src = url;
  return img;
}

// Only the two players the server names, and only over https: the address
// is the server's, but a card is data from other sites all the same.
const EMBED_SRC_RE =
  /^https:\/\/(?:www\.youtube\.com\/embed\/|player\.bilibili\.com\/player\.html\?)/;

// The cover gives way to the video's own player, in the cover's place. Once:
// after that, a click there is the player's.
function playVideo(media, src) {
  if (media.querySelector("iframe") || !EMBED_SRC_RE.test(src || "")) {
    return;
  }
  const frame = document.createElement("iframe");
  frame.className = "shoutbox__linkcard-frame";
  frame.src = src;
  frame.allow =
    "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen";
  frame.setAttribute("allowfullscreen", "");
  frame.referrerPolicy = "strict-origin-when-cross-origin";
  frame.title = i18n("shoutbox.preview_player");
  media.replaceChildren(frame);
  media.classList.add("is-playing");
}

// A moment that was nothing but the address — or addresses — its cards now
// stand for has no words left: its text block goes (the stylesheet's
// .is-empty), so the cards follow the name row with no blank line between.
// Nothing may be in it but empty lines — a picture, an emoji or a quote
// keeps the block, whatever its words. Called BEFORE the cards join (a
// block that holds them is never empty).
function collapseEmptyText(block) {
  const bare = [...block.querySelectorAll("*")].every(
    (n) => n.classList.contains("shoutbox__line") && !n.childNodes.length
  );
  if (bare && !block.textContent.trim()) {
    block.classList.add("is-empty");
  }
}

// &hellip; → …, &amp; → & — the one-way decode of escaped excerpt text
// (textarea: entities become characters; nothing is parsed as markup)
function decodeEntities(text) {
  const ta = document.createElement("textarea");
  ta.innerHTML = text;
  return ta.value.replace(/\s+/g, " ").trim();
}

// Resolve an image markdown URL to a safe src: Discourse upload:// short
// URLs become /uploads/short-url/… (redirects to the stored file); only
// http(s) and same-origin relative URLs are allowed — anything else (e.g.
// javascript:) returns null and the markdown renders as plain text.
function imageSrcFor(raw) {
  const url = String(raw || "");
  if (url.startsWith("upload://")) {
    return "/uploads/short-url/" + url.slice("upload://".length);
  }
  if (/^https?:\/\//i.test(url) || url.startsWith("/")) {
    return url;
  }
  return null;
}

// image markdown, global form — the composer counter, edit parsing and
// submit assembly all strip/extract with this same pattern
const IMAGE_MD_RE_G = /!\[[^\]\n]*\]\([^)\s]+(?:\s[^)]*)?\)/g;

const fmtBytes = (n) => {
  if (n >= 1024 * 1024) {
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(n / 1024).toFixed(1)} KB`;
};

// The feed composer's pending-image previews — the shared renderer (see
// renderPendingAttachments). The list is always edited in place: the toolbar
// holds this very array, and a reassigned copy would leave it pushing new
// uploads into an orphaned list.
function renderAttachments(widget, onChange) {
  if (!widget.els.attWrap) {
    return;
  }
  renderPendingAttachments(widget.els.attWrap, widget.els.pending, onChange);
  // redraws also follow an upload finishing or failing — re-check what can be sent
  onChange?.();
}

// Every carousel re-measures when the window resizes. One shared listener
// serves them all, and drops the carousels that have left the document — one
// listener per carousel used to stay behind for good.
const carousels = new Map(); // media block → its refresh function
const carouselObservers = new WeakMap(); // media block → its track's observer
let carouselListenersBound = false;

// A rebuilt or unmounted row has left the document: forget it, and stop
// watching its track
function forgetCarouselsLeft() {
  carousels.forEach((_, el) => {
    if (!el.isConnected) {
      carouselObservers.get(el)?.disconnect();
      carousels.delete(el);
    }
  });
}

function trackCarousel(wrap, refresh) {
  // rows are rebuilt rather than patched: forget the carousels that left
  forgetCarouselsLeft();
  carousels.set(wrap, refresh);
  if (carouselListenersBound) {
    return;
  }
  carouselListenersBound = true;
  const run = () => {
    forgetCarouselsLeft();
    carousels.forEach((fn) => fn());
  };
  window.addEventListener("resize", run, { passive: true });
}

// Build the message's media container: all images of one message join a
// single block (X-style). Every image sits in a slot of one height — the
// stylesheet's — scaled to it at its own aspect ratio, never cropped. The
// slot is as tall as the block's WIDEST picture allows, so that one fills
// it from edge to edge instead of floating in it with blank bands. 1 image
// is a lone slot; 2+ form a scroll-snap carousel (X's media carousel): the
// first slide rests at the text's left edge, the last at its right edge, the
// ones between centred in the card, and a slide travelling out is cut at the
// card's edge. Arrow buttons move between those resting places. Every image
// opens the lightbox (click, or Enter / Space from the keyboard).
function buildMediaBlock(items) {
  const wrap = el("div", "shoutbox__media");
  const open = (idx) =>
    openLightbox(
      items.map((x) => ({ src: x.src, alt: x.alt })),
      idx
    );
  const images = [];
  // The block's widest picture (width ÷ height), for the stylesheet's slot
  // height; square and taller count as 1 — they never need more width than
  // the slot is tall.
  const applyAlbumShape = () => {
    let widest = 1;
    images.forEach((im) => {
      const ar = parseFloat(im.style.getPropertyValue("--shoutbox-ar"));
      if (ar > widest) {
        widest = ar;
      }
    });
    wrap.style.setProperty("--shoutbox-media-ar", String(widest));
  };
  const img = (x, i) => {
    const im = el("img", "shoutbox__image");
    images.push(im);
    im.src = x.src;
    im.alt = x.alt;
    im.loading = "lazy";
    // A known pixel size lets the browser reserve the box BEFORE the image
    // decodes. Without it every paint (first load, re-entry, any rebuild)
    // rendered the row at height 0 and then popped it open — the cards
    // below jumped by the image height each time.
    if (x.width > 0 && x.height > 0) {
      im.setAttribute("width", x.width);
      im.setAttribute("height", x.height);
    }
    // The picture's shape for the stylesheet: its width in the slot is the
    // slot's height times this (see .shoutbox__image). The stored pixel size
    // is known up front; the decoded file is the truth once it arrives.
    const applyShape = () => {
      const w = im.naturalWidth || x.width;
      const h = im.naturalHeight || x.height;
      if (w > 0 && h > 0) {
        im.style.setProperty("--shoutbox-ar", String(w / h));
      }
    };
    applyShape();
    im.addEventListener("load", () => {
      im.classList.add("is-loaded");
      applyShape();
      applyAlbumShape();
    });
    // keyboard-reachable: the image is the lightbox's button. Its name says
    // what pressing does and where in the album it is; the alt text is the
    // upload's file name, which tells a screen reader nothing
    im.setAttribute("role", "button");
    im.tabIndex = 0;
    im.setAttribute(
      "aria-label",
      items.length > 1
        ? i18n("shoutbox.open_image_at", { n: i + 1, total: items.length })
        : i18n("shoutbox.open_image")
    );
    im.addEventListener("click", () => open(i));
    im.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        open(i);
      }
    });
    return im;
  };
  // note: the carousel deletes .loading on its own slides (eager)

  // every picture sits in a slot (the stylesheet's fixed height)
  const slot = (im) => {
    const slide = el("div", "shoutbox__media-slide");
    slide.appendChild(im);
    return slide;
  };

  if (items.length === 1) {
    wrap.classList.add("shoutbox__media--single");
    wrap.appendChild(slot(img(items[0], 0)));
    applyAlbumShape();
    return wrap;
  }

  // carousel (2+)
  wrap.classList.add("shoutbox__media--carousel");
  const track = el("div", "shoutbox__media-track");

  // A slide's left edge along the track, laid out — the scroll taken back
  // out, and in exact px: the slides are fractions wide (each is its
  // picture's shape), which offsetLeft would round away.
  const layoutLeft = (slide) =>
    slide.getBoundingClientRect().left -
    track.getBoundingClientRect().left +
    track.scrollLeft;

  // X behavior: the prev arrow hides on the first slide, the next arrow on
  // the last — no dead ends. The last counts as reached once it is wholly in
  // view: two slides that only just overflow the card need no arrow for the
  // few pixels left. Re-run whenever the widths can change: image loads (ones
  // without a stored size start at width 0) and resizes.
  const updateArrows = () => {
    const last = track.lastElementChild;
    const lastRight = layoutLeft(last) + last.getBoundingClientRect().width;
    const scrollLeft = track.scrollLeft;
    const atEnd =
      scrollLeft >= track.scrollWidth - track.clientWidth - 1 ||
      lastRight <= scrollLeft + track.clientWidth + 1;
    wrap.classList.toggle("is-start", scrollLeft <= 1);
    wrap.classList.toggle("is-end", atEnd);
  };

  items.forEach((x, i) => {
    const im = img(x, i);
    delete im.loading; // eager: lazy slides starve the arrow-state widths
    im.addEventListener("load", updateArrows);
    track.appendChild(slot(im));
  });
  applyAlbumShape();
  wrap.appendChild(track);
  trackCarousel(wrap, updateArrows);

  // Whether the arrows show is read off the track's widths — and those are 0
  // for as long as the block has no layout: built inside a collapsed panel,
  // shown again after its images have loaded. No scroll, resize or load
  // event marks the moment it gets a layout, so the track's own size is
  // watched and any width change re-runs the check (a hidden → shown one, a
  // sidebar opening). The check changes no size, so the observer cannot
  // react to itself.
  let seenWidth = 0;
  const observer = new ResizeObserver(() => {
    const width = track.clientWidth;
    if (width !== seenWidth) {
      seenWidth = width;
      updateArrows();
    }
  });
  observer.observe(track);
  carouselObservers.set(wrap, observer);

  // Where the track rests on a slide — the stylesheet's snap positions,
  // spelled out: the first slide sits at the text's left edge (the track's
  // own start padding, so scroll 0), the last at the text's right edge (its
  // end padding), the ones between centred in the whole card. Every slide
  // is as tall as the next but hardly ever as wide (each is its picture's
  // shape), so this — not a fixed step — is what the arrows move by.
  const restLeft = (slide) => {
    if (slide === track.firstElementChild) {
      return 0;
    }
    if (slide === track.lastElementChild) {
      return track.scrollWidth - track.clientWidth;
    }
    return (
      layoutLeft(slide) -
      (track.clientWidth - slide.getBoundingClientRect().width) / 2
    );
  };

  // The places the track can actually rest at, in order: each slide's rest
  // position clamped to the scroll range, repeats dropped. A slide whose own
  // position lies beyond the range (narrow slides in a wide card) is reached
  // together with a neighbour — which is how the browser's snapping treats
  // it too. `ofSlide` maps every slide to its place.
  const restingPlaces = () => {
    const max = Math.max(0, track.scrollWidth - track.clientWidth);
    const places = [];
    const ofSlide = new Map();
    for (const slide of track.children) {
      const left = Math.min(max, Math.max(0, restLeft(slide)));
      let place = places.length - 1;
      if (place < 0 || Math.abs(places[place].left - left) > 1) {
        places.push({ left });
        place = places.length - 1;
      }
      ofSlide.set(slide, place);
    }
    return { places, ofSlide };
  };

  // one resting place along, from the one the track is on (or nearest to)
  const step = (d) => {
    const { places } = restingPlaces();
    let index = 0;
    let distance = Infinity;
    places.forEach((place, i) => {
      const gap = Math.abs(place.left - track.scrollLeft);
      if (gap < distance) {
        distance = gap;
        index = i;
      }
    });
    const target = places[Math.min(places.length - 1, Math.max(0, index + d))];
    if (target) {
      track.scrollTo({ left: target.left, behavior: scrollBehavior() });
    }
  };

  const nav = (modifier, icon, labelKey, fn) => {
    const button = el(
      "button",
      `shoutbox__media-nav shoutbox__media-nav--${modifier}`
    );
    button.type = "button";
    button.setAttribute("aria-label", i18n(labelKey));
    button.innerHTML = iconHTML(icon);
    button.addEventListener("click", fn);
    wrap.appendChild(button);
    return button;
  };
  nav("prev", "chevron-left", "shoutbox.lightbox_prev", () => step(-1));
  nav("next", "chevron-right", "shoutbox.lightbox_next", () => step(1));

  track.addEventListener("scroll", updateArrows, { passive: true });
  requestAnimationFrame(updateArrows);

  // a click on a slide the track is not resting on brings its resting place
  // into view; the image's own listener has already opened the lightbox for
  // it either way
  track.addEventListener("click", (event) => {
    const slide = event.target.closest(".shoutbox__media-slide");
    if (!slide) {
      return;
    }
    const { places, ofSlide } = restingPlaces();
    const target = places[ofSlide.get(slide)];
    if (target && Math.abs(target.left - track.scrollLeft) > 1) {
      track.scrollTo({ left: target.left, behavior: scrollBehavior() });
    }
  });

  return wrap;
}

// Line-level markdown: headings (# ## ###), bullet lists (- ), paragraphs.
function renderLines(parent, text, media = null) {
  const lines = text.split("\n");
  // all images of the message join one media block, rendered at the first
  // image's position (X-style aggregation — no vertical photo tower)
  const mediaItems = [];
  for (const line of lines) {
    const m = line.match(/^!\[([^\]\n]*)\]\(([^)\s]+)[^)]*\)$/);
    const src = m && imageSrcFor(m[2]);
    if (m && src) {
      mediaItems.push({ src, alt: m[1], ...(media?.[m[2]] || {}) });
    }
  }
  let mediaDone = false;
  let list = null;
  const flushList = () => {
    if (list) {
      parent.appendChild(list);
      list = null;
    }
  };
  lines.forEach((line) => {
    const h = line.match(/^(#{1,3})\s+(.+)$/);
    const li = line.match(/^[-*]\s+(.+)$/);
    const img = line.match(/^!\[([^\]\n]*)\]\(([^)\s]+)[^)]*\)$/);
    if (h) {
      flushList();
      const hd = el(
        "div",
        `shoutbox__heading shoutbox__heading--${Math.min(h[1].length + 1, 4)}`
      );
      renderInline(hd, h[2]);
      parent.appendChild(hd);
    } else if (li) {
      if (!list) {
        list = el("div", "shoutbox__list-block");
      }
      const item = el("div", "shoutbox__list-item");
      item.appendChild(document.createTextNode("\u2022 "));
      renderInline(item, li[1]);
      list.appendChild(item);
    } else if (img && imageSrcFor(img[2])) {
      flushList();
      if (!mediaDone) {
        parent.appendChild(buildMediaBlock(mediaItems));
        mediaDone = true;
      }
      // later image lines are consumed by the media container
    } else {
      flushList();
      const p = el("div", "shoutbox__line");
      if (line) {
        renderInline(p, line);
      }
      parent.appendChild(p);
    }
  });
  flushList();
}

// Inline markdown: bold / italic / inline code. The rest of the line splits
// into addresses and plain text (appendTextWithLinks), and the plain parts go
// on through emoji, mentions and #tags. The marked-up words are written here
// directly, so they are censored here too.
function renderInline(parent, text) {
  text.split(MD_SPLIT).forEach((part) => {
    if (!part) {
      return;
    }
    if (/^\*\*[^*]+\*\*$/.test(part)) {
      parent.appendChild(el("strong", null, censored(part.slice(2, -2))));
    } else if (/^`[^`\n]+`$/.test(part)) {
      parent.appendChild(
        el("code", "shoutbox__code", censored(part.slice(1, -1)))
      );
    } else if (/^\*[^*\n]+\*$/.test(part)) {
      parent.appendChild(el("em", null, censored(part.slice(1, -1))));
    } else {
      appendTextWithLinks(parent, part);
    }
  });
}

// ── widget ───────────────────────────────────────────────────────────────────

// `tag` is the tag view to show (the page component hands over the route's
// ?tag=); left out, a page reads it from the address itself. `view` is the
// tabbed view's name for ?view=…: "popular" (the ranking), "following" (the
// moments of the people the viewer follows), "bookmarks" (what the viewer
// kept); anything else is the plain feed. `user` is a username (lower case):
// one user's page (/shoutbox/u/:username), which is neither.
export function mountShoutbox(
  rootEl,
  { variant = "panel", tag, view, user } = {}
) {
  const widget = { rootEl, variant, els: {}, destroyed: false };

  // Page variant: the host becomes a two-column grid (memos-style) holding
  // the timeline and a sticky side column of info cards. Panel stays a single
  // card.
  let mount;
  if (variant === "page") {
    switchView(
      user ? "user" : VIEWS.includes(view) ? view : "feed",
      tag === undefined
        ? new URLSearchParams(window.location.search).get("tag") || null
        : tag || null,
      { user: user || null }
    );
    tagListPromise = null;
    rootEl.classList.add("shoutbox-page-grid");
    mount = el("div", "shoutbox shoutbox--page");
    rootEl.appendChild(mount);
    widget.els.side = el("aside", "shoutbox-side");
    rootEl.appendChild(widget.els.side);

    // a tag view (…?tag=x) opens its timeline with the tag's own card
    if (tagFilter) {
      widget.els.tagView = buildTagView();
    }

    const tagsCard = el("div", "shoutbox-side__card shoutbox-side__card--tags");
    tagsCard.hidden = true;
    tagsCard.appendChild(
      el("div", "shoutbox-side__title", i18n("shoutbox.side_tags"))
    );
    widget.els.tagsList = el("div", "shoutbox-side__tag-list");
    tagsCard.appendChild(widget.els.tagsList);
    widget.els.tagsCard = tagsCard;
    widget.els.side.appendChild(tagsCard);
  } else {
    rootEl.classList.add("shoutbox", "shoutbox--panel");
    mount = rootEl;
  }
  widget.mountEl = mount;

  // X's own header, on every width: the Latest / Popular / Following /
  // Bookmarks tabs (until here only the narrow screens had them, so on the
  // wider ones no view but the feed could be reached). The two personal ones
  // are hidden again where there is nothing to show (syncTabs). A user's
  // page has no tabs: its header is the user (buildUserHead).
  if (variant === "page" && viewKind === "user") {
    widget.els.userHead = buildUserHead(widget);
  } else if (variant === "page") {
    const tabs = el("nav", "shoutbox__tabs");
    tabs.setAttribute("aria-label", i18n("shoutbox.tabs_label"));
    tabs.appendChild(
      buildTab("shoutbox.tab_latest", "/shoutbox", viewKind === "feed")
    );
    tabs.appendChild(
      buildTab(
        "shoutbox.tab_popular",
        "/shoutbox?view=popular",
        viewKind === "popular"
      )
    );
    widget.els.tabFollowing = tabs.appendChild(
      buildTab(
        "shoutbox.tab_following",
        "/shoutbox?view=following",
        viewKind === "following"
      )
    );
    tabs.appendChild(
      buildTab(
        "shoutbox.tab_bookmarks",
        "/shoutbox?view=bookmarks",
        viewKind === "bookmarks"
      )
    );
    widget.els.tabs = tabs;
    // X's header: gone while the page scrolls on down, back on the way up
    widget.stopTabScroll = watchTabScroll(widget);
  }
  // head (panel only — the page itself has no title bar; the sidebar's
  // About card names the board there)
  if (variant === "panel") {
    const head = el("div", "shoutbox__head");
    const title = el("span", "shoutbox__title");
    // the community-section link's icon, so the panel and the navigation agree
    title.innerHTML = iconHTML("compass");
    title.appendChild(document.createTextNode(i18n("shoutbox.title")));
    head.appendChild(title);
    // Full page: the jtech theme's Quick-look expand icon (jt sprite).
    const open = el(
      "button",
      "btn btn-flat no-text jt-card__peek shoutbox__open"
    );
    open.type = "button";
    open.title = i18n("shoutbox.open");
    open.setAttribute("aria-label", i18n("shoutbox.open"));
    open.innerHTML = JT_EXPAND_SVG;
    open.addEventListener("click", () => DiscourseURL.routeTo("/shoutbox"));
    head.appendChild(open);
    mount.appendChild(head);
  }

  // list — core's spinner until the feed lands. A feed of articles to
  // assistive tech (each card is marked as one in buildRow)
  const list = el("ul", "shoutbox__list");
  list.setAttribute("role", "feed");
  list.setAttribute("aria-label", i18n("shoutbox.title"));
  list.appendChild(messageRow());
  widget.els.list = list;
  // the page variant's list ends in a sentinel that asks for the next page
  if (variant === "page") {
    list.appendChild(buildSentinel(widget));
  }

  // composer / login area — filled once the viewer payload arrives
  const foot = el("div", "shoutbox__foot");
  widget.els.foot = foot;

  const popovers = buildPopovers();

  if (variant === "page") {
    // X-style timeline: composer on top, feed below. The zero-height popovers
    // wrap sits right after the composer so the emoji/mention popovers anchor
    // just underneath it. A tag view's card is the timeline's first block.
    // The tabs sit above the composer — a user's page has the user's header
    // in their place, and no composer.
    mount.appendChild(widget.els.tabs || widget.els.userHead);
    mount.appendChild(foot);
    mount.appendChild(popovers);
    if (widget.els.tagView) {
      mount.appendChild(widget.els.tagView);
    }
    mount.appendChild(list);
  } else {
    mount.appendChild(list);
    mount.appendChild(foot);
    mount.appendChild(popovers);
  }

  widget.refresh = ({ animateFromId = null } = {}) => {
    // initial load (null) never animates; catch-up animates what's new
    const cutoff = animateFromId === null ? Infinity : animateFromId;
    // memos-style feed: only top-level messages render here — replies live
    // behind the comment count, in the /shoutbox/m/:id detail page
    const rows = listRows().map((m) => ({
      m,
      animate: m.id > cutoff,
    }));
    const parts = [];
    if (searchQuery && loaded) {
      parts.push(buildSearchNote());
    }
    if (rows.length === 0 && !loaded) {
      // core's spinner until the view lands
      parts.push(messageRow());
    }
    rows.forEach(({ m, animate }) =>
      parts.push(buildRow(widget, m, { animate }))
    );
    if (widget.els.sentinel) {
      parts.push(widget.els.sentinel);
    }
    widget.els.list.replaceChildren(...parts);
    if (rows.length === 0 && loaded && !searchQuery) {
      showEmptyState(widget);
    }
    watchViews(widget.els.list);
    // replies count toward lastSeenId too, or every poll would refetch them
    lastSeenId = Math.max(lastSeenId, maxId());
    renderFoot(widget);
    renderSide(widget);
    scrollToTop(widget);
    widget.pageState = "more";
    updateSentinel(widget);
    maybeLoadMore(widget);
  };

  widget.appendRow = (m, { isNew = false, forceScroll = false } = {}) => {
    // replies never render in the feed — the detail page owns them — and
    // the server-ordered lists (the ranking, the bookmarks) keep the order
    // they were asked for: what lands later waits for the next visit
    if (m.reply_to_id || isServerOrderedList() || !inView(m)) {
      return;
    }
    hideEmptyState(widget);
    const animate = isNew && m.id > lastSeenId;
    lastSeenId = Math.max(lastSeenId, m.id);
    // newest-first feed: new top-level rows go above the first card there is
    // (the search's note stays above them), and above the sentinel otherwise
    const first = widget.els.list.querySelector(".shoutbox__item");
    widget.els.list.insertBefore(
      buildRow(widget, m, { animate }),
      first || widget.els.sentinel || null
    );
    watchViews(widget.els.list);
    renderSide(widget);
    if (isNew || forceScroll) {
      scrollToTop(widget);
    }
  };

  // A page of older moments (loadOlder) goes under the rows on screen, in
  // the order it was handed — rows already built stay as they are, pictures
  // and carousels included
  widget.appendPage = (page) => {
    if (widget.destroyed) {
      return;
    }
    const have = new Set(
      [...widget.els.list.querySelectorAll(".shoutbox__item")].map(
        (n) => n.dataset.id
      )
    );
    const frag = document.createDocumentFragment();
    page.forEach((m) => {
      if (!have.has(String(m.id))) {
        frag.appendChild(buildRow(widget, m));
      }
    });
    widget.els.list.insertBefore(frag, widget.els.sentinel || null);
    watchViews(widget.els.list);
    // the page landed: whatever the end of the list said before is over
    widget.pageState = "more";
    updateSentinel(widget);
    maybeLoadMore(widget);
  };

  // what the list's end says: more to come, a page loading, the end, a page
  // that failed (buildSentinel)
  widget.setPageState = (state) => {
    widget.pageState = state;
    updateSentinel(widget);
  };

  // The view is loading again after a search ended: the list goes back to
  // core's spinner
  widget.showLoading = () => {
    widget.els.list.replaceChildren(
      messageRow(),
      ...(widget.els.sentinel ? [widget.els.sentinel] : [])
    );
  };

  // A view that starts over — a search begun or ended — is read from its
  // start: the page goes back to the top (a route change does the same), the
  // panel's list to its own
  widget.resetScroll = () => {
    if (variant === "page") {
      window.scrollTo(0, 0);
    } else {
      scrollToTop(widget);
    }
  };

  // The search box shows the search's words (setSearch)
  widget.syncSearch = () => {
    widget.els.searchInputs?.forEach((input) => {
      if (input.value !== searchQuery) {
        input.value = searchQuery;
      }
    });
  };

  widget.removeRow = (id) => {
    widget.els.list.querySelector(`[data-id="${id}"]`)?.remove();
    showEmptyStateIfNeeded(widget);
    renderSide(widget);
  };

  widget.updateRow = (m) => {
    const old = widget.els.list.querySelector(`[data-id="${m.id}"]`);
    if (!old) {
      return;
    }
    old.replaceWith(buildRow(widget, m, {}));
    watchViews(widget.els.list);
  };

  widget.showError = () => {
    widget.els.list.replaceChildren(
      el("li", "shoutbox__msg", i18n("shoutbox.load_failed"))
    );
  };

  widget.destroy = () => {
    widget.destroyed = true;
    widgets.delete(widget);
    widget.stopComposeGuard?.();
    widget.moreObserver?.disconnect();
    if (widget.moreOnScroll) {
      window.removeEventListener("scroll", widget.moreOnScroll);
    }
    widget.stopTabScroll?.();
    // a reply dialog or lightbox opened from this widget's rows goes with it
    closeLayers();
    if (openMenuState && rootEl.contains(openMenuState.menu)) {
      closeMenu();
    }
    // what the widget built goes with it too: the mount node is left as
    // it was found, so it can be mounted again (a leftover board would fail
    // the auto-mount's "already has a board" check for good)
    if (variant === "page") {
      mount.remove();
      widget.els.side?.remove();
      rootEl.classList.remove("shoutbox-page-grid");
    } else {
      rootEl.replaceChildren();
      rootEl.classList.remove("shoutbox", "shoutbox--panel");
    }
    // their rows are gone now — the carousels among them go with them
    forgetCarouselsLeft();

    // the page took its view with it: what it stored was that view's, and
    // another board (the home panel) must not go on showing or polling it
    if (variant === "page" && (tagFilter || viewKind !== "feed")) {
      switchView("feed", null);
      // a board still on screen elsewhere gets the whole feed back
      if (widgets.size > 0) {
        startShared();
      }
    }
  };

  widgets.add(widget);

  // "Start a new moment" (composeShoutbox): the composer in view and holding
  // the caret. Where there is none yet the ask waits for it (renderFoot); a
  // page without a composer — the bookmarks view, a user's page, a viewer who
  // may not post — keeps it and never acts on it (the asker brings the whole
  // feed for those)
  if (variant === "page") {
    widget.compose = () => {
      const ta = widget.els.composer;
      if (!ta) {
        widget.composePending = true;
        return;
      }
      ta.scrollIntoView({ block: "center" });
      ta.focus();

      // The Create menu that asked (the mobile tab bar) hands focus back to
      // its own trigger as it closes, a beat after the ask: for a moment the
      // composer takes the caret back from that trigger alone — a tap
      // anywhere else is the user's, and keeps
      widget.stopComposeGuard?.();
      const takeBack = (event) => {
        if (
          event.target instanceof Element &&
          event.target.closest(".mobile-tab-bar-create-trigger")
        ) {
          ta.focus();
        }
      };
      document.addEventListener("focusin", takeBack, true);
      const stop = () => {
        window.clearTimeout(timer);
        document.removeEventListener("focusin", takeBack, true);
      };
      const timer = window.setTimeout(stop, COMPOSE_FOCUS_GUARD_MS);
      widget.stopComposeGuard = stop;
    };
    // an ask that came while this page was still on its way in
    widget.composePending = Date.now() - composeAskedAt < COMPOSE_ASK_MS;
  }

  // The page variant puts the composer on top: fill it from what the session
  // already knows, so the feed landing later pushes nothing down (and typing
  // can start while the list is still loading)
  if (variant === "page") {
    viewer ||= provisionalViewer();
    renderFoot(widget);
  }

  startShared();

  if (widget.variant === "page") {
    fillTagsCard(widget);
  }

  // A repeat visit paints the cached feed at once; the request already in
  // flight revalidates it. Otherwise the list keeps its "…" until the feed
  // lands.
  if (loaded || hydrateFromCache()) {
    widget.refresh();
  }

  // The emoji map loads on its own schedule: rows painted before it landed
  // show :shortcodes: as text — once it is there, only those rows (and the
  // sidebar's excerpts) are rebuilt
  if (!emojiMap) {
    ensureEmojiRepaint(widget);
  }

  return widget;
}

function ensureEmojiRepaint(widget) {
  loadEmojis().then(() => {
    if (!widget.destroyed) {
      repaintEmojiRows(widget);
    }
  });
}

function repaintEmojiRows(widget) {
  widget.els.list?.querySelectorAll(".shoutbox__item").forEach((li) => {
    const m = messages.get(parseInt(li.dataset.id, 10));
    // never under the user's hands: a row open in the in-place editor stays
    if (m && editing?.id !== m.id && EMOJI_SHORTCODE_RE.test(m.message || "")) {
      widget.updateRow(m);
    }
  });
  renderSide(widget);
}

export function unmountShoutbox(widget) {
  widget?.destroy();
}

// "Start a new moment" from anywhere — the mobile tab bar's Create menu
// ("New moment", the moments-tab plugin) asks for it through the
// "shoutbox:compose" app event, which the initializer listens for. Every board
// page on the document brings its composer into view; on another page, or on
// a view without a composer, nothing happens here — the ask is remembered for
// COMPOSE_ASK_MS, and the page the asker then brings takes it over as it
// mounts (the page change may not be settled when the ask arrives)
const COMPOSE_ASK_MS = 5000;
// how long after an ask the composer takes its caret back from the Create
// menu's trigger (measured live: the menu gives focus back ~50 ms after the
// ask; its close animation on a phone may take a little longer)
const COMPOSE_FOCUS_GUARD_MS = 1000;
let composeAskedAt = 0;

export function composeShoutbox() {
  composeAskedAt = Date.now();
  widgets.forEach((w) => w.compose?.());
}

// The list's placeholder row (core's spinner), also its empty / failed row.
// An <li> only inside the feed's list — the detail page uses the same block
// as a <div>.
function messageRow(text, tag = "li") {
  const row = el(tag, "shoutbox__msg");
  if (text) {
    row.textContent = text;
  } else {
    row.appendChild(el("div", "spinner"));
  }
  return row;
}

// ── pieces ───────────────────────────────────────────────────────────────────

const esc = (s) => String(s ?? "");
const userHref = (m) => `/u/${esc(m.user?.username).toLowerCase()}`;
const avatarSrc = (m, size = 48) =>
  esc(m.user?.avatar_template || "").replace("{size}", String(size));

const insertAtCursor = (textarea, text) => {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  textarea.value =
    textarea.value.slice(0, start) + text + textarea.value.slice(end);
  const pos = start + text.length;
  textarea.setSelectionRange(pos, pos);
  textarea.focus();
};

// wrap the selected text with markers (bold / italic / code); empty selection
// inserts the markers and puts the cursor between them
const wrapSelection = (textarea, before, after = before) => {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  const sel = textarea.value.slice(start, end);
  textarea.value =
    textarea.value.slice(0, start) +
    before +
    sel +
    after +
    textarea.value.slice(end);
  const selStart = start + before.length;
  const selEnd = selStart + sel.length;
  textarea.setSelectionRange(selStart, selEnd);
  textarea.focus();
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
};

// prefix each selected line (headings "# ", bullets "- ")
const prefixLine = (textarea, prefix) => {
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? textarea.value.length;
  const lineStart = textarea.value.lastIndexOf("\n", start - 1) + 1;
  const lines = textarea.value.slice(lineStart, end).split("\n");
  const replaced = lines
    .map((l) => (l.startsWith(prefix) ? l : prefix + l))
    .join("\n");
  textarea.value =
    textarea.value.slice(0, lineStart) + replaced + textarea.value.slice(end);
  const selEnd = lineStart + replaced.length;
  textarea.setSelectionRange(lineStart, selEnd);
  textarea.focus();
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
};

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) {
    node.className = cls;
  }
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
};

// `tag` is "li" in the feed's list and "article" on the detail page, where the
// cards share their container with the "Show replies" buttons
function buildRow(widget, m, { animate = false, tag = "li" } = {}) {
  const li = el(tag, "shoutbox__item jt-card");
  li.dataset.id = m.id;
  if (tag === "li") {
    // the feed's list is a feed to assistive tech: its cards are the articles
    li.setAttribute("role", "article");
  }
  if (m.pinned) {
    li.classList.add("shoutbox__item--pinned");
  }
  if (animate) {
    li.classList.add("shoutbox__item--new");
  }

  // X-style anatomy: the avatar is its own left column and the name row +
  // content align beside it; the stats strip stays full-width below.
  const main = el("div", "shoutbox__card-main");
  // An author who is gone (the account was deleted before the board removed
  // its moments with it): a silhouette stands in for the picture — the
  // column must hold, or the card folds into it — and the name row below
  // says so, with nothing to link to
  const gone = !m.user?.username;
  if (gone || !m.user.avatar_template) {
    main.appendChild(goneAvatar("shoutbox__author-avatar"));
  } else {
    const av = el("img", "shoutbox__author-avatar");
    av.src = avatarSrc(m, 48);
    av.alt = "";
    av.loading = "lazy";
    av.setAttribute("data-user-card", m.user.username);
    main.appendChild(av);
  }
  const col = el("div", "shoutbox__card-main-col");

  // meta: dual name, pinned flag + row menu right
  const meta = el("div", "jt-card__meta");
  const author = el("span", "shoutbox__author");
  const name = gone
    ? el("span", "shoutbox__name")
    : makeLink(userHref(m), "shoutbox__name");
  name.textContent = gone
    ? i18n("shoutbox.deleted_user")
    : esc(m.user.name || m.user.username);
  author.appendChild(name);
  if (!gone) {
    const handle = makeLink(userHref(m), "shoutbox__handle");
    handle.textContent = `@${esc(m.user.username)}`;
    author.appendChild(handle);
  }
  meta.appendChild(author);
  const flags = el("span", "jt-card__flags");
  if (m.pinned) {
    flags.appendChild(flagPill("thumbtack", "shoutbox.pinned_label"));
  }
  if (m.edited) {
    flags.appendChild(editedPill(m));
  }
  const menuBtn = el("button", "jt-card__peek btn btn-flat no-text");
  menuBtn.type = "button";
  menuBtn.innerHTML = iconHTML("ellipsis-vertical");
  menuBtn.title = i18n("shoutbox.menu");
  menuBtn.setAttribute("aria-label", i18n("shoutbox.menu"));
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.setAttribute("aria-expanded", "false");
  menuBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    openRowMenu(m, menuBtn, {
      permalink: `${window.location.origin}/shoutbox/m/${m.id}`,
    });
  });
  flags.appendChild(menuBtn);
  meta.appendChild(flags);
  col.appendChild(meta);

  // body: content
  const body = el("div", "shoutbox__body");
  const text = el("div", "shoutbox__text");
  if (m.color) {
    text.style.color = m.color;
  }
  // The home panel is a preview of the board (three lines of each moment):
  // its links stay links, and the cards are for the board itself
  const linkCards = widget.variant === "panel" ? null : coveredAddresses(m);
  renderRichText(text, esc(m.message), m.media, m.tags, linkCards);
  // no folding: 200 chars max ≈ a handful of lines — always show the full text
  body.appendChild(text);
  // the cards of the topics the text addresses, after the text and pictures
  if (linkCards) {
    appendLinkCards(body, m);
    collapseEmptyText(text);
  }
  // a reply listed as a card of its own (the bookmarks view keeps replies
  // too) says whom it answers, the way a deep reply does on the detail page
  if (tag === "li" && m.reply_to_id && m.reply_to_username) {
    body.appendChild(
      el(
        "div",
        "shoutbox__reply-to",
        i18n("shoutbox.replying_to", { username: m.reply_to_username })
      )
    );
  }
  // clicking ANYWHERE on the card opens the per-message detail page — the
  // card already advertises this with cursor: pointer (memos/X affordance)
  li.addEventListener("click", (event) => onCardClick(event, li, m));

  col.appendChild(body);
  main.appendChild(col);
  li.appendChild(main);

  // foot: stats (comment / like / bookmark / views / time)
  const foot = el("div", "shoutbox__foot jt-card__foot");

  const commentBtn = el(
    "button",
    "shoutbox__stat-btn jt-card__stat shoutbox__comment-btn"
  );
  commentBtn.type = "button";
  commentBtn.appendChild(statIcon("far-comment"));
  if (m.reply_count > 0) {
    commentBtn.appendChild(el("span", "number", String(m.reply_count)));
  }
  commentBtn.title = i18n("shoutbox.comment");
  commentBtn.setAttribute("aria-label", i18n("shoutbox.comment"));
  commentBtn.addEventListener("click", () => openReplyModal(widget, m));
  foot.appendChild(commentBtn);

  const likeBtn = el(
    "button",
    "shoutbox__stat-btn jt-card__stat shoutbox__like"
  );
  likeBtn.type = "button";
  renderLikeBtn(likeBtn, m);
  likeBtn.addEventListener("click", () => toggleLike(widget, m, likeBtn));
  foot.appendChild(likeBtn);

  // where the strip has the room for it (the stylesheet hides the slot on
  // the narrow cards, whose menu has "Bookmark" all the same)
  const bookmarkBtn = el(
    "button",
    "shoutbox__stat-btn jt-card__stat shoutbox__bookmark"
  );
  bookmarkBtn.type = "button";
  renderBookmarkBtn(bookmarkBtn, m);
  bookmarkBtn.addEventListener("click", () => toggleBookmark(m, bookmarkBtn));
  foot.appendChild(bookmarkBtn);

  const views = el("span", "shoutbox__stat-btn jt-card__stat shoutbox__views");
  views.title = i18n("shoutbox.views", { n: m.views || 0 });
  views.innerHTML =
    iconHTML("far-eye") + '<span class="number">' + (m.views || 0) + "</span>";
  foot.appendChild(views);

  const date = new Date(m.created_at);
  if (!isNaN(date.getTime())) {
    // the timestamp is the permalink to the message's page (X) — the card's
    // keyboard route in, and what a modifier click opens
    const permalink = makeLink(
      `/shoutbox/m/${m.id}`,
      "shoutbox__stat-btn jt-card__stat --activity shoutbox__permalink"
    );
    // a <time> element, so assistive tech gets the moment itself. data-time
    // (epoch ms) is what Discourse's 60s updateRelativeAge pass re-reads —
    // without it the refresher renders "Invalid date"
    const time = el("time", "relative-date");
    time.dateTime = date.toISOString();
    time.dataset.time = date.getTime();
    time.textContent = relativeAge(date, { format: "tiny" });
    time.title = date.toLocaleString();
    permalink.appendChild(time);
    foot.appendChild(permalink);
  }

  // X-style media breakout: the block leaves the content column for the card
  // level, so the track spans the whole card — a picture at rest lines up
  // with the text, a slide travelling out runs on to the card's edge
  const media = li.querySelector(":scope .shoutbox__media");
  if (media) {
    // append (not insertBefore foot — foot is not a child yet, that throws);
    // foot is appended right after, so the order stays main > media > foot
    li.appendChild(media);
  }

  li.appendChild(foot);

  // in-place editor: the row being edited renders as an editor everywhere
  if (editing && editing.id === m.id) {
    applyRowEditor(widget, li, m);
  }

  return li;
}

// A flag pill (Pinned, Edited): the theme's pill with an icon and its word.
// The word sits in a span of its own — phones keep the icon alone
// (stylesheet) — and is the pill's name to assistive tech either way.
function flagPill(icon, labelKey, className = "") {
  const pill = el("span", `jt-pill ${className}`.trim());
  pill.innerHTML = iconHTML(icon);
  pill.appendChild(el("span", "shoutbox__pill-label", i18n(labelKey)));
  pill.setAttribute("role", "img");
  pill.setAttribute("aria-label", i18n(labelKey));
  return pill;
}

// "Edited" on a moment that was changed after it was posted, the time of the
// change on hover. It sits by the Pinned flag: the stats strip's slots are
// one fixed width each, for the columns to line up across cards
function editedPill(m) {
  const pill = flagPill("pencil", "shoutbox.edited_label", "shoutbox__edited");
  const date = new Date(m.edited_at);
  pill.title = isNaN(date.getTime())
    ? i18n("shoutbox.edited_label")
    : i18n("shoutbox.edited_title", { date: date.toLocaleString() });
  return pill;
}

// The avatar slot of an author who is gone: a silhouette in the picture's
// place (the caller passes the picture's own class, so it takes that size).
// The slot must be filled — a card without a first grid item folds into the
// avatar's column — and it is decoration, not content
function goneAvatar(className) {
  const ph = el("span", `${className} shoutbox__avatar-gone`);
  ph.setAttribute("aria-hidden", "true");
  ph.innerHTML = iconHTML("user");
  return ph;
}

// A message card opens its detail page from anywhere on the card. Links,
// buttons, the avatar (core's user card), the media and the stats strip keep
// their own behaviour, and the in-place editor suppresses navigation
// entirely — as does a text selection. Modifier clicks open the permalink
// instead (new tab / new window), like the theme's topic cards.
// The avatar (core's user card, via data-user-card) must never navigate:
// core positions that card on the clicked element once the profile has
// loaded, and a navigation has torn this row — and with it the avatar — down
// by then, dropping the card into the viewport's corner.
function onCardClick(event, li, m) {
  if (
    event.target.closest(
      "a, button, [data-user-card], .shoutbox__media, .shoutbox__foot"
    ) ||
    li.classList.contains("shoutbox__item--editing") ||
    String(window.getSelection()).length > 0
  ) {
    return;
  }
  if (event.metaKey || event.ctrlKey || event.shiftKey) {
    event.preventDefault();
    li.querySelector(".shoutbox__permalink")?.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: window,
        metaKey: event.metaKey,
        ctrlKey: event.ctrlKey,
        shiftKey: event.shiftKey,
      })
    );
    return;
  }
  DiscourseURL.routeTo(`/shoutbox/m/${m.id}`);
}

// An interactive stat's icon sits in a span of its own: the hover / press
// tint is painted behind the icon alone (see .shoutbox__stat-icon), while
// the button keeps its whole slot as the hit area
function statIcon(name) {
  const wrap = el("span", "shoutbox__stat-icon");
  wrap.innerHTML = iconHTML(name);
  return wrap;
}

// Solid heart once liked — Discourse's own like-state icon — and the button
// reads as a toggle to assistive tech.
function renderLikeBtn(btn, m) {
  const liked = !!m.liked;
  btn.replaceChildren(statIcon(liked ? "heart" : "far-heart"));
  if (m.like_count > 0) {
    btn.appendChild(el("span", "number", String(m.like_count)));
  }
  btn.classList.toggle("is-liked", liked);
  btn.title = i18n(liked ? "shoutbox.unlike" : "shoutbox.like");
  btn.setAttribute("aria-label", btn.title);
  btn.setAttribute("aria-pressed", String(liked));
}

function toggleLike(widget, m, btn) {
  if (!viewer?.signed_in) {
    DiscourseURL.routeTo("/login");
    return;
  }
  const wasLiked = btn.classList.contains("is-liked");
  btn.disabled = true;
  ajax(`/shoutbox/messages/${m.id}/like`, { type: "POST" })
    .then((payload) => {
      const msg = messages.get(m.id);
      if (msg) {
        msg.like_count = payload.like_count;
        msg.liked = payload.liked;
      }
      renderLikeBtn(btn, msg || Object.assign({}, m, payload));
      // the heart of a like just given bumps, like Discourse's own
      if (!wasLiked && payload.liked) {
        btn.classList.remove("is-bump");
        void btn.offsetWidth; // restart the animation
        btn.classList.add("is-bump");
        btn.addEventListener(
          "animationend",
          () => btn.classList.remove("is-bump"),
          {
            once: true,
          }
        );
      }
    })
    .catch((err) => reportError(err))
    .finally(() => {
      btn.disabled = false;
    });
}

// Solid bookmark once kept — Discourse's own pair for the state (its
// models/bookmark.js: "bookmark" kept, "far-bookmark" not) — and the button
// reads as a toggle to assistive tech.
function renderBookmarkBtn(btn, m) {
  const kept = !!m.bookmarked;
  btn.replaceChildren(statIcon(kept ? "bookmark" : "far-bookmark"));
  btn.classList.toggle("is-bookmarked", kept);
  btn.title = i18n(kept ? "shoutbox.unbookmark" : "shoutbox.bookmark");
  btn.setAttribute("aria-label", btn.title);
  btn.setAttribute("aria-pressed", String(kept));
}

// Keeps the moment for the viewer or lets it go (toggleLike's shape). From a
// button, that button is redrawn; from the menu — no button — the rows
// showing the moment are. In the bookmarks view a moment let go leaves the
// list at once.
function toggleBookmark(m, btn) {
  if (!viewer?.signed_in) {
    DiscourseURL.routeTo("/login");
    return;
  }
  if (btn) {
    btn.disabled = true;
  }
  return ajax(`/shoutbox/messages/${m.id}/bookmark`, { type: "POST" })
    .then((payload) => {
      const kept = payload.bookmarked === true;
      const msg = messages.get(m.id);
      if (msg) {
        msg.bookmarked = kept;
      }
      const settled = msg || { ...m, bookmarked: kept };
      // every surface's own copy of the moment learns the state (the detail
      // page keeps one outside the store)
      widgets.forEach((w) => w.onBookmark?.(settled));
      if (btn?.isConnected) {
        renderBookmarkBtn(btn, settled);
      } else {
        widgets.forEach((w) => {
          if (msg) {
            w.updateRow?.(msg);
          } else {
            w.repaintBookmark?.(settled);
          }
        });
      }
      if (!kept && viewKind === "bookmarks") {
        bookmarkOrder = bookmarkOrder.filter((id) => id !== m.id);
        widgets.forEach((w) => w.removeRow?.(m.id));
      }
    })
    .catch((err) => reportError(err))
    .finally(() => {
      if (btn) {
        btn.disabled = false;
      }
    });
}

// Delete behind Discourse's own confirmation; the live "deleted" event then
// removes the row on every mounted surface.
function deleteMessage(m, { onDone } = {}) {
  dialog()?.deleteConfirm({
    message: i18n("shoutbox.confirm_delete"),
    didConfirm: () =>
      ajax(`/shoutbox/messages/${m.id}.json`, { type: "DELETE" })
        .then(() => onDone?.())
        .catch((err) => reportError(err)),
  });
}

// staff: float a message to the top (the "pinned" event re-sorts the feed)
function togglePin(m, { onDone } = {}) {
  return ajax(`/shoutbox/messages/${m.id}/pin`, { type: "POST" })
    .then((payload) => onDone?.(payload))
    .catch((err) => reportError(err));
}

// "done" notices are toasts, like everywhere else in Discourse (core's own
// "copied" toast: short, success theme, the message in `data`); a clipboard
// that refuses gets the link shown instead of copied
function copyMessageLink(url) {
  const copied = () =>
    toasts()?.success({
      duration: "short",
      data: { message: i18n("shoutbox.copied") },
    });
  const fallback = () => dialog()?.alert(url);
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(url).then(copied, fallback);
  } else {
    fallback();
  }
}

// ── the system share sheet ───────────────────────────────────────────────────
// The system's own share sheet (the Web Share API), wherever the browser has
// one: phones and tablets, and the desktop browsers that hand a share to the
// system as well. Core asks the operating system and otherwise falls back to
// a share modal bound to a topic; a moment is no topic, so the board asks the
// browser itself — and falls back to "Copy link".
const hasShareSheet = () => typeof navigator.share === "function";

// The sheet's title: the moment's own words, one line, the first 60
// characters — the page's own title (ShoutboxMessage#page_title). What is
// quoted in the moment is somebody else's words, so it is not the title.
function shareTitle(m) {
  const own = (m.message || "").replace(
    /\[quote(?:="[^"]*")?\][\s\S]*?\[\/quote\]/g,
    ""
  );
  return plainExcerpt(own).slice(0, 60) || i18n("shoutbox.title");
}

// A sheet the visitor dismisses asks for nothing. A share that fails any
// other way (a policy that forbids it, a target that errors) still leaves the
// link in the clipboard, where "Copy link" would have put it.
function shareMoment(m, permalink) {
  const data = { title: shareTitle(m), url: permalink };
  const handle = m.user?.username;
  if (handle) {
    data.text = `@${handle}`;
  }
  return navigator.share(data).catch((err) => {
    if (err?.name === "AbortError") {
      return;
    }
    copyMessageLink(permalink);
  });
}

// ── reporting a moment ───────────────────────────────────────────────────────
// "Report" opens core's own flag dialog — the one a post gets — the way the
// chat plugin opens it for a chat message: the dialog asks for the reason
// and hands it to a target object (this one), which sends the report to the
// plugin's endpoint; the report then waits in core's review queue (/review).
// The reasons are the system flags that fit a moment — the same names as
// DiscourseShoutbox::FLAG_REASON_NAMES on the server — plus any flag an
// admin aimed at moments.
const FLAG_REASONS = new Set([
  "inappropriate",
  "spam",
  "illegal",
  "notify_moderators",
]);

class MomentFlag {
  constructor(message) {
    this.message = message;
  }

  title() {
    return "shoutbox.flag_title";
  }

  customSubmitLabel() {
    return "flagging.notify_action";
  }

  submitLabel() {
    return "shoutbox.flag_submit";
  }

  targetsTopic() {
    return false;
  }

  editable() {
    return false;
  }

  // The dialog shows a reason's own description as HTML: ours are plain
  // sentences about a moment, not the post-worded ones
  flagsAvailable(flagModal) {
    return flagModal.site.flagTypes
      .filter(
        (flag) =>
          FLAG_REASONS.has(flag.name_key) ||
          (flag.applies_to || []).includes("ShoutboxMessage")
      )
      .map((flag) => {
        flag.set(
          "description",
          i18n(`shoutbox.flag_reasons.${flag.name_key}`, {
            defaultValue: flag.description,
          })
        );
        return flag;
      });
  }

  async create(flagModal, opts) {
    flagModal.args.closeModal();
    try {
      await ajax(`/shoutbox/messages/${this.message.id}/flag.json`, {
        type: "POST",
        data: {
          flag_type_id: flagModal.selected.id,
          message: opts.message,
          take_action: opts.takeAction,
        },
      });
      toasts()?.success({
        duration: "short",
        data: { message: i18n("shoutbox.flag_done") },
      });
      return true;
    } catch (err) {
      reportError(err, "shoutbox.flag_failed");
      return false;
    }
  }
}

// Who is offered "Report": a signed-in member, on somebody else's moment.
// The server has the last word (a silenced member, a staff member's moment).
const canReport = (m) =>
  !!viewer?.signed_in && !!m.user?.id && m.user.id !== viewer.id;

function reportMoment(m) {
  const modal = container()?.lookup("service:modal");
  if (!modal) {
    return;
  }
  modal.show(FlagModal, {
    model: {
      flagTarget: new MomentFlag(m),
      flagModel: { username: m.user?.username, user_id: m.user?.id },
      // the dialog's staff shortcuts hide the thing they acted on; a moment
      // is removed by the server instead (its "deleted" event reaches the board)
      setHidden() {},
    },
  });
}

// The items of a message's menu. The feed and the detail page share it; a
// surface that needs its own follow-up (the detail page re-renders its
// message in place instead of relying on the live events) passes hooks.
function rowMenuItems(m, { permalink, onEdit, onDelete, onPin } = {}) {
  const items = [];
  if (m.can_edit) {
    items.push({
      label: i18n("shoutbox.edit"),
      onPick: () => (onEdit ? onEdit() : startEdit(m)),
    });
  }
  if (m.can_delete) {
    items.push({
      label: i18n("shoutbox.delete"),
      danger: true,
      onPick: () => (onDelete ? onDelete() : deleteMessage(m)),
    });
  }
  if (viewer?.staff) {
    items.push({
      label: i18n(m.pinned ? "shoutbox.unpin" : "shoutbox.pin"),
      onPick: () => (onPin ? onPin() : togglePin(m)),
    });
  }
  items.push({
    label: i18n(m.bookmarked ? "shoutbox.unbookmark" : "shoutbox.bookmark"),
    onPick: () => toggleBookmark(m),
  });
  // the system's share sheet where there is one; the link itself everywhere
  if (hasShareSheet()) {
    items.push({
      label: i18n("shoutbox.share"),
      onPick: () => shareMoment(m, permalink),
    });
  }
  items.push({
    label: i18n("shoutbox.copy_link"),
    onPick: () => copyMessageLink(permalink),
  });
  // last, as a post's own flag is
  if (canReport(m)) {
    items.push({ label: i18n("shoutbox.flag"), onPick: () => reportMoment(m) });
  }
  return items;
}

// One menu is open at a time.
let openMenuState = null;

function closeMenu({ restoreFocus = false } = {}) {
  const state = openMenuState;
  if (!state) {
    return;
  }
  openMenuState = null;
  document.removeEventListener("click", state.onOutside, true);
  document.removeEventListener("keydown", state.onKeydown, true);
  document.removeEventListener("focusin", state.onFocus);
  state.trigger.setAttribute("aria-expanded", "false");
  if (restoreFocus) {
    state.trigger.focus();
  }
  // core's menu exit: dissolves upward, then it is gone
  const { menu } = state;
  const done = () => menu.remove();
  menu.classList.add("is-closing");
  menu.addEventListener("animationend", done, { once: true });
  setTimeout(done, 200);
}

// A menu under its trigger, the way core's own menus behave: it drops in,
// focus moves to its first item (the ring only shows for keyboard use), ↑ / ↓
// walk the items, Esc closes and hands focus back to the trigger, and a
// click outside, Tab or focus leaving closes it as well.
function openMenu(trigger, items, { anchor = trigger.parentElement } = {}) {
  if (!items.length) {
    return;
  }
  const toggle = openMenuState?.trigger === trigger;
  closeMenu();
  if (toggle) {
    return;
  }

  const menu = el("div", "shoutbox__menu");
  menu.setAttribute("role", "menu");
  const buttons = items.map((item) => {
    const b = el(
      "button",
      "shoutbox__menu-item" + (item.danger ? " is-danger" : "")
    );
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.tabIndex = -1;
    b.textContent = item.label;
    b.addEventListener("click", () => {
      closeMenu({ restoreFocus: true });
      item.onPick?.();
    });
    menu.appendChild(b);
    return b;
  });
  anchor.appendChild(menu);
  trigger.setAttribute("aria-expanded", "true");
  // a pointer landing on an item moves the focus with it, so the highlight
  // never splits between a hovered row and the focused one
  menu.addEventListener("mouseover", (event) => {
    const item = event.target.closest('[role="menuitem"]');
    if (item && item !== document.activeElement) {
      item.focus({ preventScroll: true });
    }
  });

  const state = {
    trigger,
    menu,
    onOutside: (event) => {
      if (!menu.contains(event.target) && !trigger.contains(event.target)) {
        closeMenu();
      }
    },
    onKeydown: (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMenu({ restoreFocus: true });
      } else if (event.key === "Tab") {
        // focus is moving on — the menu goes with it
        closeMenu();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const i = buttons.indexOf(document.activeElement);
        const step = event.key === "ArrowDown" ? 1 : buttons.length - 1;
        buttons[(i + step) % buttons.length].focus();
      }
    },
    onFocus: (event) => {
      if (!menu.contains(event.target)) {
        closeMenu();
      }
    },
  };
  openMenuState = state;
  // armed once the opening click has finished propagating
  setTimeout(() => {
    if (openMenuState === state) {
      document.addEventListener("click", state.onOutside, true);
      document.addEventListener("keydown", state.onKeydown, true);
      document.addEventListener("focusin", state.onFocus);
    }
  }, 0);
  buttons[0].focus();
}

function openRowMenu(m, trigger, hooks) {
  openMenu(trigger, rowMenuItems(m, hooks), {
    // the meta row / the name row is the positioned ancestor
    anchor: trigger.closest(".jt-card__meta, .shoutbox-detail__who"),
  });
}

// X-style in-place editing: the row itself turns into an editor (textarea +
// removable image previews + Cancel/Save). editing = { id, text, pending } —
// state lives on the module so a background refresh can rebuild the editor
// without losing typed content.
function startEdit(m) {
  if (editing) {
    return;
  }
  const images = [...m.message.matchAll(/!\[([^\]\n]*)\]\(([^)\s]+)[^)]*\)/g)];
  editing = {
    id: m.id,
    text: m.message
      .replace(IMAGE_MD_RE_G, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    pending: images.map((g, i) => ({
      id: `edit-${g[1] || i}`,
      name: g[1] || "image",
      status: "done",
      short_url: g[2],
    })),
  };
  // re-render the row (in every mounted widget) as the editor
  widgets.forEach((w) => w.updateRow(m));
}

// pending uploads join a message as image markdown lines, one per upload
function attachmentMarkdown(list) {
  return (list || [])
    .filter((p) => p.status === "done" && p.short_url)
    .map(
      (p) =>
        `\n![${p.name.replace(/\.[^.]+$/, "").slice(0, 60) || "image"}](${p.short_url})`
    )
    .join("");
}

// A text button that waits on a request: disabled and "Posting…" while it
// runs, back to its own label after.
function setBusy(button, busy, busyLabel) {
  if (!button) {
    return;
  }
  button.dataset.idleLabel ||= button.textContent;
  button.disabled = busy;
  button.textContent = busy ? busyLabel : button.dataset.idleLabel;
}

// The editor's body: textarea, image tiles, toolbar, Cancel + Save. Shared by
// the feed's in-place row editor and the detail page. Returns the Save
// button — the caller binds the request that fits its surface. The textarea
// mirrors into `editing.text` as it is typed.
function buildEditorBody(host, { onCancel }) {
  const ta = el("textarea", "shoutbox__edit-input");
  ta.value = editing.text;
  ta.maxLength = viewer?.max_length || 200;
  ta.rows = 3;
  ta.setAttribute("aria-label", i18n("shoutbox.editing"));
  ta.addEventListener("input", () => {
    editing.text = ta.value;
  });
  makeAutoGrow(ta);
  host.appendChild(ta);

  // image tiles — rebuilt from editing.pending so uploads can land mid-edit
  const grid = el("div", "shoutbox__attachments");
  const renderGrid = () =>
    renderPendingAttachments(grid, editing.pending, null);
  renderGrid();
  host.appendChild(grid);

  const bar = el("div", "shoutbox__edit-bar");
  bar.appendChild(
    buildComposerToolbar(ta, host, {
      pending: editing.pending,
      onUpload: renderGrid,
    })
  );

  const actions = el("div", "shoutbox__composer-actions");
  const cancelBtn = el("button", "btn btn-default shoutbox__edit-cancel");
  cancelBtn.type = "button";
  cancelBtn.textContent = i18n("shoutbox.cancel");
  cancelBtn.addEventListener("click", onCancel);
  actions.appendChild(cancelBtn);

  const saveBtn = el(
    "button",
    "btn btn-primary shoutbox__send shoutbox__edit-save"
  );
  saveBtn.type = "button";
  saveBtn.textContent = i18n("shoutbox.save");
  actions.appendChild(saveBtn);
  bar.appendChild(actions);
  host.appendChild(bar);

  ta.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      saveBtn.click();
    }
  });

  // Focus once the editor is in the document: the feed builds a row before it
  // replaces the old one, and a detached textarea cannot take focus (the focus
  // would fall to <body> when the old row — and the button that opened the
  // editor — goes away).
  const focusEditor = () => {
    if (ta.isConnected) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  };
  if (ta.isConnected) {
    focusEditor();
  } else {
    requestAnimationFrame(focusEditor);
  }
  return saveBtn;
}

// Replace a row's body with the editor; called from buildRow when the row
// belongs to the message being edited. Layout follows memos: borderless
// textarea, image tiles, then a bottom bar with the toolbar on the left and
// Cancel / Save on the right.
function applyRowEditor(widget, li, m) {
  li.classList.add("shoutbox__item--editing");
  // the hoisted media block (card-level since the breakout) would duplicate
  // the editor's pending previews — remove it; buildRow restores on save
  li.querySelector(":scope > .shoutbox__media")?.remove();
  const body = li.querySelector(".shoutbox__body");
  if (!body) {
    return;
  }
  // wipe the rendered text first — the body must hold ONLY the editor, or
  // the original content stays visible above the textarea (duplicated)
  body.replaceChildren();
  body.classList.add("shoutbox__body--editing");

  const saveBtn = buildEditorBody(body, { onCancel: () => cancelRowEdit(m) });
  saveBtn.addEventListener("click", () => saveRowEdit(saveBtn));
}

function cancelRowEdit(m) {
  editing = null;
  const current = messages.get(m.id) || m;
  widgets.forEach((w) => w.updateRow(current));
}

// PUT the edited text (plus its image markdown) on every surface that shows
// the message: each mounted widget re-renders it from the response.
function saveRowEdit(saveBtn) {
  if (!editing) {
    return;
  }
  const id = editing.id;
  const text = (
    editing.text.trim() + attachmentMarkdown(editing.pending)
  ).trim();
  if (!text) {
    return;
  }
  setBusy(saveBtn, true, i18n("shoutbox.posting"));
  ajax(`/shoutbox/messages/${id}.json`, {
    type: "PUT",
    data: { message: text },
  })
    .then((payload) => {
      if (payload?.message) {
        messages.set(payload.message.id, payload.message);
        editing = null;
        widgets.forEach((w) => w.updateRow(payload.message));
      }
    })
    .catch((err) => {
      setBusy(saveBtn, false);
      reportError(err);
    });
}

// ── modal layers ─────────────────────────────────────────────────────────────
// A modal layer — the reply dialog, the lightbox — behaves like a core modal:
// focus moves in and stays in, Esc and a tap on the dimmer close it, and
// focus returns to whatever opened it. The dimmer's exit animation ends the
// layer; under prefers-reduced-motion the theme collapses it to nothing, and
// a timer follows in case no animation ever reports.
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const openLayers = new Set();

// No layer outlives the surface that opened it: a widget's teardown and
// every route change call this.
export function closeLayers() {
  openLayers.forEach((layer) => layer.close());
}

// the popovers that hang off a layer itself (they anchor to its frame, the
// overlay's only child)
const LAYER_POPOVER_OPEN =
  ".shoutbox__reply > :is(.shoutbox__reply-emoji, .shoutbox__tag-pop):not([hidden])";

function openLayer(layer, { label, initialFocus, onClose, onKey }) {
  const trigger = document.activeElement;
  let phase = "open"; // open → exiting → done
  let exitTimer = null;

  layer.tabIndex = -1;
  layer.setAttribute("role", "dialog");
  layer.setAttribute("aria-modal", "true");
  if (label) {
    layer.setAttribute("aria-label", label);
  }
  document.body.appendChild(layer);

  const finish = () => {
    if (phase === "done") {
      return;
    }
    phase = "done";
    clearTimeout(exitTimer);
    layer.remove();
    layer.removeEventListener("animationend", onDimmerEnd);
    document.removeEventListener("keydown", onKeydown, true);
    openLayers.delete(api);
    // the page may scroll again once no layer is left over it
    document.documentElement.classList.toggle(
      "shoutbox-layer-open",
      openLayers.size > 0
    );
    // back to whatever opened the layer, if it is still on screen
    if (trigger && trigger !== document.body && trigger.isConnected) {
      trigger.focus?.();
    }
    onClose?.();
  };

  // the dimmer is the layer's ::before — its exit animation is the one to
  // wait for (the content's reports on itself, the dimmer's on the layer)
  const onDimmerEnd = (event) => {
    if (event.pseudoElement) {
      finish();
    }
  };

  const close = () => {
    if (phase !== "open") {
      return;
    }
    phase = "exiting";
    layer.classList.add("is-exiting");
    layer.addEventListener("animationend", onDimmerEnd);
    exitTimer = setTimeout(finish, 400);
  };

  const onKeydown = (event) => {
    if (phase !== "open") {
      return;
    }
    if (event.key === "Escape") {
      // a popover of the layer's own (the emoji picker, the # suggestions)
      // is open: it takes this Escape — it closes, the layer stays
      if (layer.querySelector(LAYER_POPOVER_OPEN)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== "Tab") {
      onKey?.(event);
      return;
    }
    // Tab cycles inside the layer
    const focusable = [...layer.querySelectorAll(FOCUSABLE)].filter(
      (node) => node.getClientRects().length > 0
    );
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (!first) {
      event.preventDefault();
      layer.focus();
    } else if (
      event.shiftKey &&
      (active === first || active === layer || !layer.contains(active))
    ) {
      event.preventDefault();
      last.focus();
    } else if (
      !event.shiftKey &&
      (active === last || active === layer || !layer.contains(active))
    ) {
      event.preventDefault();
      first.focus();
    }
  };

  // a tap on the dimmer targets the layer itself
  layer.addEventListener("click", (event) => {
    if (event.target === layer) {
      close();
    }
  });
  document.addEventListener("keydown", onKeydown, true);

  const api = {
    layer,
    close,
    get closed() {
      return phase !== "open";
    },
  };
  openLayers.add(api);
  // the page behind does not scroll while a layer is open (core's modals lock
  // it the same way); on a phone that also keeps the keyboard from scrolling
  // the page out from under a sheet — see the stylesheet
  document.documentElement.classList.add("shoutbox-layer-open");

  (initialFocus || layer).focus({ preventScroll: true });
  return api;
}

// X-style reply dialog, opened from the comment stat: the parent message on
// top, viewer avatar + input + toolbar with the publish arrow at the toolbar
// row's right end; the corner × closes. Submitting closes it — the MessageBus
// "created" event bumps the parent's count on every mounted feed.
function openReplyModal(widget, m, opts = {}) {
  if (!viewer?.signed_in) {
    DiscourseURL.routeTo("/login");
    return;
  }
  const parent = messages.get(m.id) || m;

  const overlay = el("div", "shoutbox__reply-overlay");
  const frame = el("div", "shoutbox__reply");

  // close (×) pinned to the dialog's top-right corner — the only way to
  // dismiss from inside the card (Esc and a tap on the dimmer still work)
  const closeBtn = el("button", "btn btn-flat no-text shoutbox__reply-close");
  closeBtn.type = "button";
  closeBtn.title = i18n("shoutbox.close");
  closeBtn.setAttribute("aria-label", i18n("shoutbox.close"));
  closeBtn.innerHTML = iconHTML("xmark");
  frame.appendChild(closeBtn);

  // X reply-thread: the parent author's avatar and mine share one vertical
  // rail, joined by a thin lineage line; the right column stacks the parent
  // message over the reply composer.
  const thread = el("div", "shoutbox__reply-thread");
  const rail = el("div", "shoutbox__reply-rail");
  // an author who is gone: a silhouette in the picture's place
  const gone = !parent.user?.username;
  if (gone || !parent.user.avatar_template) {
    rail.appendChild(goneAvatar("shoutbox__reply-avatar"));
  } else {
    const img = el("img", "shoutbox__reply-avatar");
    img.src = parent.user.avatar_template.replace("{size}", "96");
    img.alt = "";
    img.setAttribute("data-user-card", parent.user.username);
    rail.appendChild(img);
  }
  rail.appendChild(el("span", "shoutbox__reply-line"));
  thread.appendChild(rail);

  const main = el("div", "shoutbox__reply-main");
  const card = el("div", "shoutbox__reply-card");
  const who = el("div", "shoutbox__reply-who");
  const name = gone
    ? el("span", "shoutbox__reply-name", i18n("shoutbox.deleted_user"))
    : makeLink(userHref(parent), "shoutbox__reply-name");
  if (!gone) {
    name.textContent = parent.user.name || parent.user.username;
  }
  who.appendChild(name);
  if (!gone) {
    who.appendChild(
      el("span", "shoutbox__reply-handle", `@${parent.user.username}`)
    );
  }
  const date = new Date(parent.created_at);
  if (!isNaN(date.getTime())) {
    const time = el("time", "shoutbox__reply-time");
    time.dateTime = date.toISOString();
    time.textContent = relativeAge(date, { format: "tiny" });
    time.title = date.toLocaleString();
    who.appendChild(time);
  }
  if (parent.edited) {
    who.appendChild(editedPill(parent));
  }
  card.appendChild(who);

  const content = el("div", "shoutbox__reply-content");
  renderRichText(
    content,
    parent.message || "",
    parent.media,
    parent.tags,
    coveredAddresses(parent)
  );
  collapseEmptyText(content);
  appendLinkCards(content, parent);
  card.appendChild(content);

  if (!gone) {
    card.appendChild(
      el(
        "div",
        "shoutbox__replying-to",
        i18n("shoutbox.replying_to", { username: parent.user.username })
      )
    );
  }
  main.appendChild(card);

  // reply composer: my avatar sits directly in front of the input (X), the
  // lineage line above runs down the same axis to meet it. Last block in the
  // thread on purpose — CSS sticks it to the thread's bottom edge while the
  // parent message scrolls
  const compose = el("div", "shoutbox__reply-compose");
  if (viewer.avatar_template) {
    const my = el("img", "shoutbox__reply-my-avatar");
    my.src = viewer.avatar_template.replace("{size}", "48");
    my.alt = "";
    compose.appendChild(my);
  }
  const col = el("div", "shoutbox__reply-col");

  const ta = el("textarea", "shoutbox__reply-input");
  ta.rows = 1;
  ta.maxLength = viewer?.max_length || 200;
  ta.placeholder = i18n("shoutbox.reply_placeholder");
  ta.setAttribute("aria-label", i18n("shoutbox.reply_placeholder"));
  col.appendChild(ta);

  // pending image previews — the same tiles as the main composer
  const pending = [];
  const attWrap = el("div", "shoutbox__attachments");
  attWrap.hidden = true;
  col.appendChild(attWrap);

  const update = () => {
    if (!publish.classList.contains("is-posting")) {
      publish.disabled =
        ta.value.trim().length === 0 &&
        !pending.some((p) => p.status === "done");
    }
  };
  // a reply started and set aside is kept — here, and on the moment's page
  const draftSurface = `reply:${m.id}`;
  const keepDraft = () =>
    queueDraft(draftSurface, () => ({ text: ta.value, pending }));
  // redraws also follow an upload finishing or failing — re-check the button
  const renderPreviews = () => {
    renderPendingAttachments(attWrap, pending, update);
    update();
    keepDraft();
  };
  restoreDraft(draftSurface, ta, pending, renderPreviews);

  const bar = el("div", "shoutbox__reply-bar");
  // popovers anchor to the dialog: anchored to the composer they would sit
  // inside the scrolling thread, which clips them when it is the shorter one
  bar.appendChild(
    buildComposerToolbar(ta, frame, { pending, onUpload: renderPreviews })
  );

  // the publish arrow closes the toolbar row from the right (X-style)
  const publish = el("button", "btn btn-flat no-text shoutbox__reply-send");
  publish.type = "button";
  publish.title = i18n("shoutbox.reply_send");
  publish.setAttribute("aria-label", i18n("shoutbox.reply_send"));
  publish.innerHTML = REPLY_ICON_SVG;
  publish.disabled = true;
  bar.appendChild(publish);

  col.appendChild(bar);
  compose.appendChild(col);
  // the thread's second grid row, under both columns: the avatar lands on
  // the rail's axis, and the rail (the parent's row) ends above the composer
  thread.appendChild(main);
  thread.appendChild(compose);
  frame.appendChild(thread);
  overlay.appendChild(frame);

  // Esc, a tap on the dimmer and the corner × close; focus moves in, stays
  // in, and comes back to the comment button that opened the dialog
  const layer = openLayer(overlay, {
    label: gone
      ? i18n("shoutbox.reply_placeholder")
      : i18n("shoutbox.replying_to", { username: parent.user.username }),
    initialFocus: ta,
  });
  closeBtn.addEventListener("click", () => layer.close());

  makeAutoGrow(ta);
  ta.addEventListener("input", () => {
    update();
    keepDraft();
  });

  const send = () => {
    const text = (ta.value.trim() + attachmentMarkdown(pending)).trim();
    if (!text || publish.disabled) {
      return;
    }
    publish.disabled = true;
    publish.classList.add("is-posting");
    ajax("/shoutbox/messages.json", {
      type: "POST",
      data: { message: text, reply_to_id: m.id },
    })
      .then((payload) => {
        clearDraft(draftSurface);
        layer.close();
        // Discourse pattern: the creator's own client applies the new reply
        // from the POST response immediately; the MessageBus echo finds the
        // id already known and no-ops
        applyNewReply(payload?.message);
        opts.onPosted?.();
      })
      .catch((err) => {
        publish.classList.remove("is-posting");
        // back to whatever the input allows
        update();
        reportError(err);
      });
  };

  publish.addEventListener("click", send);
  ta.addEventListener("keydown", (event) => {
    // a # suggestion handled this Enter (it is picked, not posted)
    if (event.defaultPrevented) {
      return;
    }
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey || !event.shiftKey)
    ) {
      event.preventDefault();
      send();
    }
  });
}

// ── lightbox ──────────────────────────────────────────────────────────────────
// Full-page viewer for message images: the current image centred on a dimmed
// page, ‹ › album arrows, ← → to step, Esc / a tap on the dimmer / the × to
// close. Self-contained on purpose — core's lightbox binds to post content
// we don't render through.
let lightbox = null;

function closeLightbox() {
  lightbox?.close();
}

function openLightbox(list, idx = 0) {
  closeLightbox();
  const overlay = el("div", "shoutbox__lightbox");
  const img = el("img", "shoutbox__lightbox-img");
  const counter = el("span", "shoutbox__lightbox-count");
  overlay.appendChild(img);
  overlay.appendChild(counter);

  const control = (cls, icon, labelKey) => {
    const button = el("button", cls);
    button.type = "button";
    button.setAttribute("aria-label", i18n(labelKey));
    button.innerHTML = iconHTML(icon);
    overlay.appendChild(button);
    return button;
  };
  const prev = control(
    "shoutbox__lightbox-nav shoutbox__lightbox-nav--prev",
    "chevron-left",
    "shoutbox.lightbox_prev"
  );
  const next = control(
    "shoutbox__lightbox-nav shoutbox__lightbox-nav--next",
    "chevron-right",
    "shoutbox.lightbox_next"
  );
  const close = control("shoutbox__lightbox-close", "xmark", "shoutbox.close");

  const show = (i) => {
    idx = (i + list.length) % list.length;
    const item = list[idx];
    img.src = item.src;
    img.alt = item.alt || "";
    counter.textContent = list.length > 1 ? `${idx + 1} / ${list.length}` : "";
    prev.hidden = next.hidden = list.length < 2;
  };
  prev.addEventListener("click", () => show(idx - 1));
  next.addEventListener("click", () => show(idx + 1));
  close.addEventListener("click", () => lightbox?.close());

  // the arrows step; Esc and Tab are the layer's own
  lightbox = openLayer(overlay, {
    label: i18n("shoutbox.open_image"),
    initialFocus: list.length > 1 ? next : close,
    onKey: (event) => {
      if (list.length > 1 && event.key === "ArrowLeft") {
        show(idx - 1);
      } else if (list.length > 1 && event.key === "ArrowRight") {
        show(idx + 1);
      }
    },
  });
  show(idx);
}

function scrollToTop(widget) {
  const list = widget.els.list;
  requestAnimationFrame(() => {
    list.scrollTop = 0;
  });
}

// ── side column (page variant) ───────────────────────────────────────────────
// Follow / Following toggle for the suggested-members card (discourse-follow
// plugin: PUT/DELETE /follow/:username). The state flips only once the server
// answered, so a failed request leaves it as it was.
function buildFollowButton(user) {
  const btn = el("button", "shoutbox-side__follow btn btn-primary");
  btn.type = "button";
  const render = () => {
    const following = followState.get(user.username) === true;
    btn.textContent = i18n(
      following ? "shoutbox.following" : "shoutbox.follow"
    );
    // primary (solid) while not following, default (outlined) once followed
    btn.classList.toggle("btn-primary", !following);
    btn.classList.toggle("btn-default", following);
    btn.classList.toggle("is-following", following);
    btn.setAttribute("aria-pressed", String(following));
    btn.disabled = followBusy.has(user.username);
  };
  render();
  btn.addEventListener("click", () => {
    if (!viewer?.signed_in) {
      DiscourseURL.routeTo("/login");
      return;
    }
    if (followBusy.has(user.username)) {
      return;
    }
    const next = followState.get(user.username) !== true;
    followBusy.add(user.username);
    btn.disabled = true;
    ajax(`/follow/${encodeURIComponent(user.username)}.json`, {
      type: next ? "PUT" : "DELETE",
    })
      .then(() => {
        followState.set(user.username, next);
      })
      .catch((err) => reportError(err, "shoutbox.follow_failed"))
      .finally(() => {
        followBusy.delete(user.username);
        repaintFollowSurfaces();
      });
  });
  return btn;
}

// Every place with follow buttons shows the state the server last confirmed:
// the side column's cards, and the people to follow of an empty Following
// view (that list is the list's own empty state, drawn again whole)
function repaintFollowSurfaces() {
  widgets.forEach((w) => {
    renderSide(w);
    if (w.els.list?.querySelector(".shoutbox__msg--state .shoutbox__people")) {
      hideEmptyState(w);
      showEmptyState(w);
    }
  });
}

// Renders the X-style pending-image grid, shared by every compose surface
// (the composer, the reply dialog, the in-place editor and the detail page's
// composer). `list` is edited in place; `onChange` fires whenever it changed
// so the host can update its send-button state.
function renderPendingAttachments(wrap, list, onChange) {
  wrap.replaceChildren();
  wrap.hidden = list.length === 0;
  wrap.dataset.count = String(list.length);
  list.forEach((item) => {
    const cell = el("div", "shoutbox__att-preview");
    const done = item.status === "done" && item.short_url;
    cell.title =
      item.status === "done"
        ? `${item.name}${item.meta ? ` — ${item.meta}` : ""}`
        : "";

    if (done) {
      const img = el("img", "shoutbox__att-img");
      img.src = imageSrcFor(item.short_url);
      img.alt = item.name;
      cell.appendChild(img);
    } else {
      // uploading: core's spinner; failed: the error line
      const ph = el("span", "shoutbox__att-ph");
      if (item.status === "failed") {
        ph.classList.add("shoutbox__att-ph--error");
        ph.textContent = i18n("shoutbox.upload_failed");
      } else {
        ph.appendChild(el("div", "spinner"));
      }
      cell.appendChild(ph);
    }

    const remove = el("button", "shoutbox__att-remove");
    remove.type = "button";
    remove.title = i18n("shoutbox.attach_remove");
    remove.setAttribute("aria-label", i18n("shoutbox.attach_remove"));
    remove.innerHTML = iconHTML("xmark");
    remove.addEventListener("click", () => {
      list.splice(list.indexOf(item), 1);
      renderPendingAttachments(wrap, list, onChange);
      onChange?.();
    });
    cell.appendChild(remove);

    // a finished upload opens the lightbox (album = all finished uploads
    // here) — by click or from the keyboard
    if (done) {
      cell.classList.add("is-viewable");
      cell.setAttribute("role", "button");
      cell.tabIndex = 0;
      const open = () => {
        const finished = list.filter((p) => p.status === "done" && p.short_url);
        openLightbox(
          finished.map((p) => ({ src: imageSrcFor(p.short_url), alt: p.name })),
          Math.max(0, finished.indexOf(item))
        );
      };
      cell.addEventListener("click", (event) => {
        if (!event.target.closest(".shoutbox__att-remove")) {
          open();
        }
      });
      cell.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          open();
        }
      });
    }

    wrap.appendChild(cell);
  });
}

// X-style auto-grow: the textarea follows its content line by line. The
// CSS max-height is the cap — past it the (thin) scrollbar takes over and
// overflow-y flips from hidden to auto.
function makeAutoGrow(ta) {
  const grow = () => {
    ta.style.height = "auto";
    const max = parseFloat(getComputedStyle(ta).maxHeight) || 0;
    // +1px: fractional line heights can leave a 1px overflow, which would
    // summon the scrollbar while growing
    ta.style.height = `${Math.min(ta.scrollHeight + 1, max || ta.scrollHeight + 1)}px`;
    ta.style.overflowY = max && ta.scrollHeight > max ? "auto" : "hidden";
  };
  ta.addEventListener("input", grow);
  // measure only after the textarea has landed in the document — a detached
  // node reports scrollHeight 0 and the box would collapse to min-height
  requestAnimationFrame(grow);
  return grow;
}

// ── drafts ───────────────────────────────────────────────────────────────────
// Unsent text and finished pictures survive leaving the page. A draft is
// kept under the viewer's name and the surface it belongs to — the composer,
// or a reply to one moment, which the reply dialog and the detail page
// share — put back when that surface is built again, and forgotten once the
// moment is posted or the text emptied. A courtesy, never a requirement:
// storage that refuses costs a draft, nothing more.

const DRAFT_PREFIX = "shoutbox-draft:v1:";
const DRAFT_SAVE_DELAY = 400;
const draftTimers = new Map(); // surface → the save waiting to run
const draftKey = (surface) =>
  `${DRAFT_PREFIX}${viewer?.username || "anon"}:${surface}`;

function readDraft(surface) {
  try {
    const draft = JSON.parse(localStorage.getItem(draftKey(surface)));
    return typeof draft?.text === "string" ? draft : null;
  } catch {
    return null;
  }
}

// `read` is asked when the save runs, not when it was queued: text that was
// typed and then posted inside the delay is no draft
function queueDraft(surface, read) {
  clearTimeout(draftTimers.get(surface));
  draftTimers.set(
    surface,
    setTimeout(() => {
      draftTimers.delete(surface);
      const { text, pending } = read();
      const uploads = (pending || [])
        .filter((p) => p.status === "done" && p.short_url)
        .map((p) => ({ name: p.name, short_url: p.short_url }));
      try {
        if (text.trim() || uploads.length) {
          localStorage.setItem(
            draftKey(surface),
            JSON.stringify({ text, uploads })
          );
        } else {
          localStorage.removeItem(draftKey(surface));
        }
      } catch {
        // full or refused: the draft is lost, the posting is not
      }
    }, DRAFT_SAVE_DELAY)
  );
}

function clearDraft(surface) {
  clearTimeout(draftTimers.get(surface));
  draftTimers.delete(surface);
  try {
    localStorage.removeItem(draftKey(surface));
  } catch {
    // nothing to forget
  }
}

// The draft of a surface, back in its input and its pending pictures.
// Returns whether there was one. A composer that is rebuilt around a pending
// list which already holds the draft's pictures (the feed's survives a
// rebuild) does not get them twice.
function restoreDraft(surface, ta, pending, onChanged) {
  const draft = readDraft(surface);
  if (!draft) {
    return false;
  }
  // the limit may have come down since it was typed
  ta.value = ta.maxLength > 0 ? draft.text.slice(0, ta.maxLength) : draft.text;
  (draft.uploads || []).forEach((u) => {
    if (pending.some((p) => p.short_url === u.short_url)) {
      return;
    }
    pending.push({
      name: u.name,
      short_url: u.short_url,
      meta: "",
      status: "done",
    });
  });
  onChanged?.();
  return true;
}

// The full composer toolbar — image / emoji / bold / italic / heading / list
// / tag — shared by every compose surface. Each button is a core .btn icon
// button, so the theme styles its hover, focus ring and press. Uploads land
// in `pending` (the caller renders previews via renderPendingAttachments);
// `onUpload` fires whenever that list changes. Popovers anchor to `host`
// (position: relative).
const MAX_IMAGES = 4; // the server enforces the same number
function buildComposerToolbar(ta, host, { pending, onUpload }) {
  host.classList.add("shoutbox__dropzone");
  const icons = el("div", "shoutbox__reply-icons");

  const toolButton = (icon, labelKey, onClick) => {
    const button = el("button", "btn btn-flat no-text shoutbox__composer-btn");
    button.type = "button";
    button.title = i18n(labelKey);
    button.setAttribute("aria-label", i18n(labelKey));
    button.innerHTML = iconHTML(icon);
    button.addEventListener("click", onClick);
    icons.appendChild(button);
    return button;
  };

  // image upload — Discourse's own Upload pipeline, MAX_IMAGES per message.
  // The pictures arrive three ways, through this one path: picked with the
  // button, pasted into the text, dropped on the composer.
  const fileInput = el("input", "shoutbox__file-input");
  fileInput.type = "file";
  fileInput.accept = "image/*";
  fileInput.multiple = true;
  fileInput.hidden = true;
  fileInput.tabIndex = -1;
  icons.appendChild(fileInput);

  const imageBtn = toolButton("far-image", "shoutbox.image", () =>
    fileInput.click()
  );

  const uploadImages = (list) => {
    const files = [...(list || [])].filter((file) =>
      /^image\//.test(file.type)
    );
    if (files.length === 0 || imageBtn.disabled) {
      return;
    }
    imageBtn.disabled = true;
    imageBtn.classList.add("is-busy");
    const room =
      MAX_IMAGES - pending.filter((p) => p.status !== "failed").length;
    const batch = files.slice(0, Math.max(0, room));
    if (batch.length === 0) {
      imageBtn.disabled = false;
      imageBtn.classList.remove("is-busy");
      return;
    }
    let settled = 0;
    batch.forEach((file) => {
      const item = {
        name: file.name || "image",
        meta: `${(file.type.split("/")[1] || "image").toUpperCase()} \u00b7 ${fmtBytes(file.size)}`,
        status: "uploading",
      };
      pending.push(item);
      onUpload?.();
      const fd = new FormData();
      fd.append("file", file, file.name || "image.png");
      ajax("/shoutbox/uploads.json", {
        type: "POST",
        data: fd,
        processData: false,
        contentType: false,
      })
        .then((data) => {
          item.short_url = data.short_url || data.url;
          item.status = "done";
        })
        .catch(() => {
          item.status = "failed";
        })
        .finally(() => {
          settled++;
          if (settled === batch.length) {
            imageBtn.disabled = false;
            imageBtn.classList.remove("is-busy");
          }
          onUpload?.();
        });
    });
  };

  fileInput.addEventListener("change", () => {
    const files = [...(fileInput.files || [])];
    fileInput.value = "";
    uploadImages(files);
  });

  // A picture pasted into the text uploads as if it had been picked — a
  // screenshot need not be saved first. Text on the same clipboard is what
  // the visitor meant to paste: then the pictures are left alone.
  ta.addEventListener("paste", (event) => {
    const files = [...(event.clipboardData?.files || [])];
    const text = event.clipboardData?.getData("text/plain") || "";
    if (files.length > 0 && !text.trim()) {
      event.preventDefault();
      uploadImages(files);
    }
  });

  // Files dragged over the composer highlight it; dropped, they upload
  host.addEventListener("dragover", (event) => {
    if ([...(event.dataTransfer?.types || [])].includes("Files")) {
      event.preventDefault();
      host.classList.add("is-dragover");
    }
  });
  host.addEventListener("dragleave", (event) => {
    if (!host.contains(event.relatedTarget)) {
      host.classList.remove("is-dragover");
    }
  });
  host.addEventListener("drop", (event) => {
    host.classList.remove("is-dragover");
    const files = [...(event.dataTransfer?.files || [])];
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    uploadImages(files);
  });

  // emoji popover — the shared map, inserted at the cursor as :code: — a
  // dialog of its own: focus moves in, the arrows walk the grid, and the
  // options stay out of the Tab order (there are ~1900 of them)
  const emojiPop = el("div", "shoutbox__reply-emoji");
  emojiPop.hidden = true;
  emojiPop.setAttribute("role", "dialog");
  emojiPop.setAttribute("aria-label", i18n("shoutbox.emoji_picker"));
  host.appendChild(emojiPop);

  // anything else closes it: a click outside, Esc (focus back on the button)
  const hideEmoji = (refocus) => {
    emojiPop.hidden = true;
    emojiBtn.setAttribute("aria-expanded", "false");
    document.removeEventListener("click", onOutsideEmoji, true);
    document.removeEventListener("keydown", onEmojiKey, true);
    if (refocus) {
      emojiBtn.focus();
    }
  };
  const onOutsideEmoji = (event) => {
    if (
      !emojiPop.isConnected ||
      (!emojiPop.contains(event.target) && !emojiBtn.contains(event.target))
    ) {
      hideEmoji();
    }
  };
  const onEmojiKey = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      hideEmoji(true);
    }
  };
  emojiPop.addEventListener("keydown", (event) => {
    const options = [...emojiPop.children];
    const at = options.indexOf(document.activeElement);
    const cols =
      getComputedStyle(emojiPop).gridTemplateColumns.split(" ").length;
    const moves = {
      ArrowLeft: -1,
      ArrowRight: 1,
      ArrowUp: -cols,
      ArrowDown: cols,
    };
    if (event.key in moves) {
      event.preventDefault();
      options[at + moves[event.key]]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      options[event.key === "Home" ? 0 : options.length - 1].focus();
    } else if (event.key === "Tab") {
      // focus is moving on — the picker goes with it
      hideEmoji();
    }
  });

  const emojiBtn = toolButton("face-smile", "shoutbox.emoji_picker", () => {
    if (!emojiPop.hidden) {
      hideEmoji();
      return;
    }
    emojiPop.hidden = false;
    emojiBtn.setAttribute("aria-expanded", "true");
    // armed once the opening click has finished propagating
    setTimeout(() => {
      if (emojiPop.hidden) {
        return;
      }
      document.addEventListener("click", onOutsideEmoji, true);
      document.addEventListener("keydown", onEmojiKey, true);
      emojiPop.firstElementChild?.focus();
    }, 0);
    if (emojiPop.children.length === 0) {
      loadEmojis().then((map) => {
        if (map.size === 0) {
          emojiBtn.hidden = true;
          hideEmoji();
          return;
        }
        map.forEach((url, name) => {
          const option = el(
            "button",
            "btn btn-flat no-text shoutbox__emoji-option"
          );
          option.type = "button";
          option.tabIndex = -1;
          option.setAttribute("aria-label", `:${name}:`);
          const img = el("img");
          img.src = url;
          img.alt = `:${name}:`;
          img.title = `:${name}:`;
          img.loading = "lazy";
          option.appendChild(img);
          option.addEventListener("click", () => {
            insertAtCursor(ta, `:${name}:`);
            hideEmoji();
            ta.dispatchEvent(new Event("input", { bubbles: true }));
          });
          emojiPop.appendChild(option);
        });
        // the list landed after the picker opened
        if (!emojiPop.hidden && !emojiPop.contains(document.activeElement)) {
          emojiPop.firstElementChild?.focus();
        }
      });
    }
  });
  emojiBtn.setAttribute("aria-expanded", "false");

  // markdown formats
  icons.appendChild(
    toolButton("bold", "shoutbox.bold", () => wrapSelection(ta, "**"))
  );
  icons.appendChild(
    toolButton("italic", "shoutbox.italic", () => wrapSelection(ta, "*"))
  );
  icons.appendChild(
    toolButton("heading", "shoutbox.heading", () => prefixLine(ta, "## "))
  );
  icons.appendChild(
    toolButton("list-ul", "shoutbox.list", () => prefixLine(ta, "- "))
  );
  icons.appendChild(buildTagButton(ta, host));

  return icons;
}

// # tag button: inserts "#" at the cursor and suggests tags (tags are #word
// tokens in the message text itself). The suggestions are the site's own
// tags — what the topic composer's # offers too (searchSiteTags).
function buildTagButton(ta, host) {
  const btn = el(
    "button",
    "btn btn-flat no-text shoutbox__composer-btn shoutbox__tag-btn"
  );
  btn.type = "button";
  btn.title = i18n("shoutbox.tag");
  btn.setAttribute("aria-label", i18n("shoutbox.tag"));
  btn.textContent = "#";

  const pop = el("div", "shoutbox__tag-pop");
  pop.hidden = true;
  host.appendChild(pop);

  // Walked the way the @-mention list is: ↑ / ↓ move a highlight over the
  // rows, Enter picks it, and the focus never leaves the text.
  let active = -1;
  const rows = () => [...pop.children];
  const highlight = () =>
    rows().forEach((row, i) => row.classList.toggle("is-active", i === active));
  const hide = () => {
    pop.hidden = true;
    active = -1;
    btn.setAttribute("aria-expanded", "false");
  };
  const pick = (name) => {
    const pos = ta.selectionStart ?? ta.value.length;
    const before = ta.value
      .slice(0, pos)
      .replace(/#[a-zA-Z0-9_-]*$/, `#${name} `);
    ta.value = before + ta.value.slice(pos);
    ta.setSelectionRange(before.length, before.length);
    ta.focus();
    hide();
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  };
  // one ask per term: an answer that lands after the term moved on is dropped
  let asked = 0;
  const show = (query) => {
    const seq = ++asked;
    searchSiteTags(query).then((tags) => {
      if (!pop.isConnected || seq !== asked) {
        return;
      }
      pop.replaceChildren();
      if (tags.length === 0) {
        hide();
        return;
      }
      tags.forEach(({ name, count }) => {
        const row = el("button", "shoutbox__tag-option");
        row.type = "button";
        row.tabIndex = -1;
        row.textContent = `#${name}`;
        // a site tag that nothing on the forum carries yet shows no number
        if (count > 0) {
          row.appendChild(el("span", "shoutbox__tag-count", String(count)));
        }
        row.addEventListener("click", () => pick(name));
        pop.appendChild(row);
      });
      active = 0;
      highlight();
      pop.hidden = false;
      btn.setAttribute("aria-expanded", "true");
    });
  };
  const refresh = () => {
    const pos = ta.selectionStart ?? ta.value.length;
    const m = ta.value.slice(0, pos).match(/#([a-zA-Z0-9_-]*)$/);
    if (m) {
      show(m[1]);
    } else {
      hide();
    }
  };

  btn.addEventListener("click", () => {
    if (!pop.hidden) {
      hide();
      return;
    }
    insertAtCursor(ta, "#");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    refresh();
  });
  ta.addEventListener("input", refresh);
  ta.addEventListener("keydown", (event) => {
    if (pop.hidden) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const count = rows().length;
      if (count) {
        active = (active + (event.key === "ArrowDown" ? 1 : count - 1)) % count;
        highlight();
      }
    } else if (event.key === "Enter") {
      // the suggestion is picked instead of posting; Tab moves the focus on
      // as usual, exactly as with the @-mention list
      event.preventDefault();
      rows()[active]?.click();
    } else if (event.key === "Escape") {
      event.preventDefault();
      hide();
    }
  });
  ta.addEventListener("blur", () => setTimeout(hide, 150));
  return btn;
}

function renderSide(widget) {
  const side = widget.els.side;
  if (!side) {
    return;
  }

  const counts = new Map();
  for (const m of messages.values()) {
    const name = m.user?.username;
    if (!name) {
      continue;
    }
    const entry = counts.get(name) || { user: m.user, count: 0 };
    entry.count += 1;
    counts.set(name, entry);
  }
  const ranked = [...counts.values()].sort((a, b) => b.count - a.count);
  const top = ranked.slice(0, 5);

  // search box — built once per widget; it must survive renderSide rebuilds
  // or typing would wipe focus and text (buildSearchBox)
  if (!widget.els.searchCard && !widget.noSearch) {
    const card = el("div", "shoutbox-side__card shoutbox-side__card--search");
    card.appendChild(buildSearchBox(widget));
    widget.els.searchCard = card;
  }

  // "Popular": the hottest moments as one-line excerpts, best first. The list
  // is the server's ranking (likes and replies, faded by age) — it is fetched
  // on the first render that has a side column and again when scores change
  if (!popularStarted) {
    loadPopular();
  }
  const popularCard = el("div", "shoutbox-side__card");
  popularCard.appendChild(
    el("div", "shoutbox-side__title", i18n("shoutbox.side_popular"))
  );
  const hot = popular.slice(0, popularShown);
  if (hot.length === 0) {
    // the first fetch is still on its way — a quiet line until it lands
    popularCard.appendChild(
      el(
        "div",
        "shoutbox-side__text",
        i18n(popularLoaded ? "shoutbox.empty" : "shoutbox.side_popular_loading")
      )
    );
  } else {
    hot.forEach((m) => {
      // one <button> holding <span>s (laid out as blocks by the stylesheet):
      // a button may not contain divs
      const row = el("button", "shoutbox-side__excerpt-row");
      row.type = "button";
      const main = el("span", "shoutbox-side__excerpt-main");
      const head = el("span", "shoutbox-side__excerpt-head");
      head.appendChild(
        el(
          "span",
          "shoutbox-side__excerpt-meta",
          i18n("shoutbox.side_from", { username: m.user?.username || "?" })
        )
      );
      // why it is on the list: the numbers the ranking reads, the non-zero
      // ones only
      const stats = el("span", "shoutbox-side__excerpt-stats");
      const stat = (icon, n, labelKey) => {
        const s = el("span", "shoutbox-side__excerpt-stat");
        s.innerHTML = `${iconHTML(icon)}<span class="number">${n}</span>`;
        s.title = i18n(labelKey, { n });
        stats.appendChild(s);
      };
      if (m.like_count > 0) {
        stat("far-heart", m.like_count, "shoutbox.side_likes");
      }
      if (m.reply_count > 0) {
        stat("far-comment", m.reply_count, "shoutbox.side_replies");
      }
      if (stats.childElementCount > 0) {
        head.appendChild(stats);
      }
      main.appendChild(head);
      const excerpt = el("span", "shoutbox-side__excerpt");
      appendExcerptContent(
        excerpt,
        excerptFor(m) || i18n("shoutbox.side_photo")
      );
      main.appendChild(excerpt);
      row.appendChild(main);
      // trailing ⁝ appears on hover
      const dots = el("span", "shoutbox-side__excerpt-dots");
      dots.innerHTML = iconHTML("ellipsis-vertical");
      row.appendChild(dots);
      row.addEventListener("click", () => jumpToMessage(widget, m.id));
      popularCard.appendChild(row);
    });
    if (popular.length > POPULAR_STEP) {
      const more = el("button", "shoutbox-side__more");
      more.type = "button";
      // "Show less" once the whole ranking is on screen; otherwise one step
      // further down
      const allShown = popularShown >= popular.length;
      more.textContent = i18n(
        allShown ? "shoutbox.side_show_less" : "shoutbox.side_show_more"
      );
      more.setAttribute("aria-expanded", String(popularShown > POPULAR_STEP));
      more.addEventListener("click", () => {
        popularShown = allShown ? POPULAR_STEP : popularShown + POPULAR_STEP;
        widgets.forEach(renderSide);
      });
      popularCard.appendChild(more);
    }
  }

  // suggested members: most active authors the viewer isn't
  const suggested = el("div", "shoutbox-side__card");
  suggested.appendChild(
    el("div", "shoutbox-side__title", i18n("shoutbox.side_suggested"))
  );
  const recs = ranked
    .filter((e) => e.user?.username && e.user.username !== viewer?.username)
    .slice(0, 5);
  if (recs.length === 0) {
    suggested.appendChild(
      el("div", "shoutbox-side__text", i18n("shoutbox.side_suggested_empty"))
    );
  } else {
    recs.forEach(({ user }) => {
      const rowEl = el("div", "shoutbox-side__row");
      if (user?.avatar_template) {
        const img = el("img");
        img.src = user.avatar_template.replace("{size}", "48");
        img.alt = "";
        img.loading = "lazy";
        rowEl.appendChild(img);
      }
      const a = makeLink(
        `/u/${esc(user?.username).toLowerCase()}`,
        "shoutbox-side__name"
      );
      a.textContent = esc(user?.username);
      rowEl.appendChild(a);
      rowEl.appendChild(buildFollowButton(user));
      suggested.appendChild(rowEl);
    });
    // one batched state fetch per session (user-cards carries is_followed)
    if (viewer?.signed_in && !followStateLoaded) {
      followStateLoaded = true;
      const ids = recs
        .map((r) => r.user?.id)
        .filter(Boolean)
        .join(",");
      if (ids) {
        ajax(`/user-cards.json?user_ids=${ids}`)
          .then((d) => {
            (d.users || []).forEach((u) =>
              followState.set(u.username, !!u.is_followed)
            );
            widgets.forEach(renderSide);
          })
          .catch(() => {});
      }
    }
    const more = makeLink("/u", "shoutbox-side__more");
    more.textContent = i18n("shoutbox.side_show_more");
    suggested.appendChild(more);
  }

  const active = el("div", "shoutbox-side__card");
  active.appendChild(
    el("div", "shoutbox-side__title", i18n("shoutbox.side_active"))
  );
  if (top.length === 0) {
    active.appendChild(
      el("div", "shoutbox-side__text", i18n("shoutbox.empty"))
    );
  } else {
    top.forEach(({ user, count }) => {
      const rowEl = el("div", "shoutbox-side__row");
      if (user?.avatar_template) {
        const img = el("img");
        img.src = user.avatar_template.replace("{size}", "48");
        img.alt = "";
        img.loading = "lazy";
        rowEl.appendChild(img);
      }
      // the name leads to the user's moments, not to the forum profile
      // (the profile links to the moments in its turn)
      const a = makeLink(
        `/shoutbox/u/${esc(user?.username).toLowerCase()}`,
        "shoutbox-side__name"
      );
      a.textContent = esc(user?.username);
      rowEl.appendChild(a);
      rowEl.appendChild(
        el(
          "span",
          "shoutbox-side__count",
          i18n("shoutbox.side_count", { n: count })
        )
      );
      active.appendChild(rowEl);
    });
  }

  const about = el("div", "shoutbox-side__card");
  about.appendChild(el("div", "shoutbox-side__title", i18n("shoutbox.title")));
  about.appendChild(
    el(
      "p",
      "shoutbox-side__text",
      i18n("shoutbox.side_about", { n: messages.size })
    )
  );

  const cards = [
    ...(widget.noSearch ? [] : [widget.els.searchCard]),
    popularCard,
    suggested,
  ];
  if (widget.els.tagsCard) {
    cards.push(widget.els.tagsCard);
  }
  cards.push(active, about);
  side.replaceChildren(...cards);
}

// A moment's words as one line of plain text: the marks drop out, and so do
// the images (a photo-only message shows the "[photo]" label instead). A
// censored word comes out masked, as it does on the board itself.
function plainExcerpt(text) {
  const plain = (text || "")
    .replace(/!\[[^\]\n]*\]\([^)\s]+[^)]*\)/g, "")
    .replace(/^#{1,3}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*\n]+)\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/^[-*]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return censored(plain);
}

// One-line plain-text excerpt for the sidebar "Popular" rows. An address
// that has a topic's card on the board is not words: it leaves the excerpt.
function excerptFor(m) {
  let text = plainExcerpt(m.message);
  const covered = Object.keys(m.topic_links || {});
  if (m.link_preview?.url) {
    covered.push(m.link_preview.url);
  }
  covered.forEach((url) => {
    text = text.split(url).join(" ");
  });
  return text.replace(/\s+/g, " ").trim().slice(0, 80);
}

// Render excerpt text into a node, turning :emoji: shortcodes into tiny
// images via the shared emoji map (unknown codes stay as plain text).
function appendExcerptContent(parent, text) {
  const parts = text.split(/(:[a-zA-Z0-9_+-]+:)/g);
  for (const part of parts) {
    if (!part) {
      continue;
    }
    const code = part.match(/^:([a-zA-Z0-9_+-]+):$/);
    const url = code && emojiMap?.get(code[1]);
    if (url) {
      const img = el("img", "shoutbox-side__emoji");
      img.src = url;
      img.alt = part;
      img.title = part;
      img.loading = "lazy";
      parent.appendChild(img);
    } else {
      parent.appendChild(document.createTextNode(censored(part)));
    }
  }
}

// Scroll a message row into view and flash it (sidebar "Popular" clicks).
function jumpToMessage(widget, id) {
  const row = widget.els.list?.querySelector(`[data-id="${id}"]`);
  if (!row) {
    // no feed rows here (detail-page sidebar) — open the message's page
    DiscourseURL.routeTo(`/shoutbox/m/${id}`);
    return;
  }
  row.scrollIntoView({ block: "center", behavior: scrollBehavior() });
  row.classList.remove("shoutbox__item--new");
  void row.offsetWidth; // restart the animation
  row.classList.add("shoutbox__item--new");
}

// ── search, tabs, the list's end (the page variant) ──────────────────────────

// The search box (the sidebar's card): the theme's field pill and one
// input. The box shows the search's words (widget.syncSearch); Escape leaves
// the search.
function buildSearchBox(widget) {
  const box = el("div", "shoutbox-side__search");
  const icon = el("span", "shoutbox-side__search-icon");
  icon.innerHTML = searchIconHTML();
  const input = el("input", "shoutbox-side__search-input");
  input.type = "search";
  input.placeholder = i18n("shoutbox.side_search");
  input.setAttribute("aria-label", i18n("shoutbox.side_search"));
  input.value = searchQuery;
  input.addEventListener("input", () => setSearch(input.value));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setSearch("");
    }
  });
  box.appendChild(icon);
  box.appendChild(input);
  (widget.els.searchInputs ||= []).push(input);
  return box;
}

// One of the board's tabs: a link to its view, marked as the one shown
function buildTab(labelKey, href, active) {
  const tab = makeLink(href, "shoutbox__tab");
  tab.textContent = i18n(labelKey);
  if (active) {
    tab.classList.add("is-active");
    tab.setAttribute("aria-current", "page");
  }
  return tab;
}

// The Following tab is offered only while people can follow each other
// here: the viewer payload says whether the follow plugin is on
// (follow_enabled), and the tab goes as soon as it says no
function syncTabs() {
  if (viewer?.follow_enabled === false) {
    widgets.forEach((w) => {
      if (w.els.tabFollowing) {
        w.els.tabFollowing.hidden = true;
      }
    });
  }
}

// ── one user's page (/shoutbox/u/:username) ─────────────────────────────────
// X's profile header, small: the way back to the board, the picture, the
// name and the handle, how many moments, and the way to the forum profile.
// The back link is built once; the row is drawn again whole each time it is
// filled — at the mount with what the address knows (the handle), and when
// the page's first page says who the user is.
function fillUserHead(widget) {
  const head = widget.els.userHead;
  if (!head) {
    return;
  }
  const u = profileUser;
  const username = esc(u?.username || userFilter);
  const profileHref = `/u/${username.toLowerCase()}`;
  const row = el("div", "shoutbox__userhead-row");
  if (u?.avatar_template) {
    const img = el("img", "shoutbox__userhead-avatar");
    img.src = u.avatar_template.replace("{size}", "144");
    img.alt = "";
    row.appendChild(img);
  } else {
    // the column must hold, or the header folds into it
    row.appendChild(goneAvatar("shoutbox__userhead-avatar"));
  }
  const who = el("div", "shoutbox__userhead-who");
  if (u?.name) {
    who.appendChild(el("div", "shoutbox__userhead-name", u.name));
  }
  who.appendChild(el("div", "shoutbox__userhead-handle", `@${username}`));
  const meta = el("div", "shoutbox__userhead-meta");
  // the count and the profile link are the first page's to give: until it
  // lands nothing is claimed, and for a name that is nobody's nothing is
  // linked
  if (u && !userMissing) {
    meta.appendChild(
      el(
        "span",
        "shoutbox__userhead-count",
        i18n("shoutbox.user_moments", { count: userTotal })
      )
    );
  }
  if (u) {
    const profile = makeLink(profileHref, "shoutbox__userhead-profile");
    profile.textContent = i18n("shoutbox.view_profile");
    meta.appendChild(profile);
  }
  who.appendChild(meta);
  row.appendChild(who);
  head.querySelector(".shoutbox__userhead-row")?.replaceWith(row);
}

function buildUserHead(widget) {
  const head = el("section", "shoutbox__userhead");
  const back = makeLink("/shoutbox", "shoutbox__userhead-back");
  back.innerHTML = iconHTML("chevron-left");
  back.appendChild(el("span", null, i18n("shoutbox.back_to_moments")));
  back.title = i18n("shoutbox.back_to_moments");
  head.appendChild(back);
  head.appendChild(el("div", "shoutbox__userhead-row"));
  widget.els.userHead = head;
  fillUserHead(widget);
  return head;
}

// How far the page has to move, one way, before the tabs take it as a
// direction: a finger settling or a scroll bounce moves a few pixels both
// ways and must not flip them
const TAB_SCROLL_SLACK = 6;

// X's rule for its header, for the board's tabs (the stylesheet slides them
// up and away while they carry `is-hidden`): scrolling on down the page
// takes them out of the way, any way back up brings them back. Only once
// they are stuck under the site header — at the top of the page they still
// scroll with it, shown. The page is the window's scroll. Returns the way to
// stop watching.
function watchTabScroll(widget) {
  const tabs = widget.els.tabs;
  // where the page was when the movement being measured began
  let anchor = window.scrollY;
  // how far it has moved since, both ways netted out
  let run = 0;

  // the tabs are the board's first row: once that row has reached the
  // sticky line they are pinned under the site header
  const stuck = () => {
    const line = parseFloat(getComputedStyle(tabs).top) || 0;
    return tabs.parentElement.getBoundingClientRect().top <= line + 1;
  };

  // X's tabs are the site header's second row: on the narrow screens the
  // board moves up by the space the page leaves between the header and its
  // first block (the stylesheet spends it there only — the wide layouts
  // keep that space above the tabs). Measured from the board's own host,
  // which is in the page by now — the tabs are not yet. That space is the
  // theme's and differs per screen, so it is read, not assumed
  const lift = () => {
    const outlet = widget.rootEl.closest("#main-outlet");
    if (!outlet) {
      return;
    }
    const gap = parseFloat(getComputedStyle(outlet).paddingTop) || 0;
    widget.rootEl.style.setProperty("--shoutbox-page-lift", `${gap}px`);
  };
  lift();
  window.addEventListener("resize", lift, { passive: true });

  widget.tabsOnScroll = () => {
    // hidden away for good (a board without them): nothing to decide
    if (!tabs.getClientRects().length) {
      return;
    }
    const y = window.scrollY;
    run += y - anchor;
    anchor = y;
    if (Math.abs(run) < TAB_SCROLL_SLACK) {
      return;
    }
    const goingDown = run > 0;
    run = 0;
    const hide = goingDown && stuck();
    if (widget.tabsHidden !== hide) {
      widget.tabsHidden = hide;
      tabs.classList.toggle("is-hidden", hide);
    }
  };
  window.addEventListener("scroll", widget.tabsOnScroll, { passive: true });

  return () => {
    window.removeEventListener("scroll", widget.tabsOnScroll);
    window.removeEventListener("resize", lift);
    widget.rootEl.style.removeProperty("--shoutbox-page-lift");
    widget.tabsOnScroll = null;
  };
}

// Above a search's results: how many moments the board has for the words,
// and the way out of the search
function buildSearchNote() {
  const li = el("li", "shoutbox__search-note");
  li.appendChild(
    el(
      "span",
      "shoutbox__search-note-text",
      i18n("shoutbox.search_results", { count: searchTotal, term: searchQuery })
    )
  );
  const clear = el(
    "button",
    "btn btn-flat no-text shoutbox__search-note-clear"
  );
  clear.type = "button";
  clear.title = i18n("shoutbox.search_clear");
  clear.setAttribute("aria-label", i18n("shoutbox.search_clear"));
  clear.innerHTML = iconHTML("xmark");
  clear.addEventListener("click", () => setSearch(""));
  li.appendChild(clear);
  return li;
}

// The row under the last card of the page variant's list: empty while more
// pages follow — it only has to come near the viewport (600px, the distance
// core's topic lists prefetch at) for the next one to be asked for — and a
// line of text while a page loads, at the end, or when one failed.
function buildSentinel(widget) {
  const li = el("li", "shoutbox__more");
  const text = el("span", "shoutbox__more-text");
  li.appendChild(text);
  li.hidden = true;
  li.addEventListener("click", () => {
    if (widget.pageState === "error") {
      loadOlder();
    }
  });
  widget.els.sentinel = li;
  widget.els.sentinelText = text;
  widget.pageState = "more";
  if (typeof IntersectionObserver !== "undefined") {
    widget.moreObserver = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          loadOlder();
        }
      },
      { rootMargin: LOAD_MORE_ROOT_MARGIN }
    );
    widget.moreObserver.observe(li);
  } else {
    // a browser without IntersectionObserver: the scroll does the watching
    widget.moreOnScroll = () => maybeLoadMore(widget);
    window.addEventListener("scroll", widget.moreOnScroll, { passive: true });
  }
  return li;
}

// What the sentinel says, from the view's paging state. Until the view
// landed it is not there; with more to come and none on its way it is blank.
function updateSentinel(widget) {
  const li = widget.els.sentinel;
  if (!li) {
    return;
  }
  const failed = widget.pageState === "error";
  const loadingPage = pageLoading || widget.pageState === "loading";
  li.hidden = !loaded;
  widget.els.sentinelText.textContent = !loaded
    ? ""
    : loadingPage
      ? i18n("shoutbox.more_loading")
      : failed
        ? i18n("shoutbox.more_retry")
        : moreAvailable
          ? ""
          : // a search that found nothing, or a user's page for nobody, says
            // so in its note already
            (searchQuery && searchTotal === 0) || userMissing
            ? ""
            : i18n("shoutbox.more_end");
  li.classList.toggle("is-error", loaded && failed);
  li.classList.toggle(
    "is-idle",
    loaded && moreAvailable && !loadingPage && !failed
  );
}

// Is the list's end near the viewport (the sentinel's own margin, 600px)? —
// the question asked after a page landed and, without an
// IntersectionObserver, on every scroll
function sentinelNear(widget) {
  const sentinel = widget.els.sentinel;
  if (widget.destroyed || !sentinel?.isConnected || !moreAvailable) {
    return false;
  }
  return sentinel.getBoundingClientRect().top < innerHeight + LOAD_MORE_PX;
}

// A page that did not fill the screen asks for the next one at once: the
// sentinel stays near the viewport then, and will not report intersecting
// again on its own
function maybeLoadMore(widget) {
  if (sentinelNear(widget)) {
    loadOlder();
  }
}

// The list has nothing to show once the view landed: the feed's own
// "nothing yet" (a search's note above the empty list says it found nothing);
// the personal views say more — buildEmptyState.
function showEmptyState(widget) {
  if (!widget.els.list || widget.els.list.querySelector(".shoutbox__msg")) {
    return;
  }
  widget.els.list.insertBefore(buildEmptyState(), widget.els.sentinel || null);
}

// What an empty view says besides the feed's own "nothing yet". A visitor
// who is not signed in gets the way in on a personal view (X's Following tab
// does the same); an empty bookmarks view says how to keep a moment; a
// following view with nobody followed offers three people to start with; a
// user's page without moments — or without the user — says so.
function buildEmptyState() {
  const li = el("li", "shoutbox__msg shoutbox__msg--state");
  const line = (key, vars) =>
    li.appendChild(el("div", "shoutbox__msg-text", i18n(key, vars)));
  if (viewKind === "user") {
    line(userMissing ? "shoutbox.user_not_found" : "shoutbox.empty_user", {
      // the server spells the name (the address may not), when there is a user
      username: profileUser?.username || userFilter,
    });
    return li;
  }
  if (!isPersonalView()) {
    li.appendChild(el("div", "shoutbox__msg-text", i18n("shoutbox.empty")));
    return li;
  }
  if (viewer && !viewer.signed_in) {
    line(
      viewKind === "following"
        ? "shoutbox.signin_following"
        : "shoutbox.signin_bookmarks"
    );
    const login = makeLink("/login", "btn btn-primary shoutbox__msg-action");
    login.textContent = i18n("shoutbox.log_in");
    li.appendChild(login);
    return li;
  }
  if (viewKind === "bookmarks") {
    line("shoutbox.empty_bookmarks");
    return li;
  }
  if (followingCount > 0) {
    line("shoutbox.empty_following");
    return li;
  }
  line("shoutbox.empty_following_none");
  appendPeopleToFollow(li);
  return li;
}

// Three people to start following, taken from what is hot right now — the
// sidebar "Popular" card's data, asked for once more if it has not landed
// (the empty state is drawn again when it has). Each row is the suggested
// members card's: picture, name, the follow button. The way to the members
// directory is there whatever the ranking holds.
function appendPeopleToFollow(li) {
  const list = el("div", "shoutbox__people");
  const seen = new Set([viewer?.username?.toLowerCase()]);
  const people = [];
  for (const m of popular) {
    const user = m.user;
    const name = user?.username?.toLowerCase();
    if (!name || seen.has(name) || user.id === viewer?.id) {
      continue;
    }
    seen.add(name);
    const row = el("div", "shoutbox-side__row");
    if (user.avatar_template) {
      const img = el("img");
      img.src = user.avatar_template.replace("{size}", "48");
      img.alt = "";
      row.appendChild(img);
    }
    const a = makeLink(`/u/${esc(name)}`, "shoutbox-side__name");
    a.textContent = esc(user.name || user.username);
    row.appendChild(a);
    row.appendChild(buildFollowButton(user));
    list.appendChild(row);
    people.push(user);
    if (people.length === 3) {
      break;
    }
  }
  const more = makeLink("/u", "shoutbox-side__more");
  more.textContent = i18n("shoutbox.find_people");
  list.appendChild(more);
  li.appendChild(list);
  if (people.length === 0 && !popularLoaded) {
    loadPopular().then(() => {
      widgets.forEach((w) => {
        if (w.els.list?.querySelector(".shoutbox__msg--state")) {
          hideEmptyState(w);
          showEmptyState(w);
        }
      });
    });
  }
  // whether these are followed already is the server's word (user-cards
  // carries is_followed), asked once per person — the sidebar's own lookup
  // covers its card's people only
  if (!viewer?.signed_in) {
    return;
  }
  const unknown = people.filter(
    (user) => !followState.has(user.username) && !followAsked.has(user.username)
  );
  unknown.forEach((user) => followAsked.add(user.username));
  if (unknown.length === 0) {
    return;
  }
  const ids = unknown
    .map((user) => user.id)
    .filter(Boolean)
    .join(",");
  if (ids) {
    ajax(`/user-cards.json?user_ids=${ids}`)
      .then((data) => {
        (data.users || []).forEach((u) =>
          followState.set(u.username, !!u.is_followed)
        );
        repaintFollowSurfaces();
      })
      .catch(() => {});
  }
}

function showEmptyStateIfNeeded(widget) {
  if (loaded && !searchQuery && listRows().length === 0) {
    showEmptyState(widget);
  }
}

function hideEmptyState(widget) {
  widget.els.list.querySelector(".shoutbox__msg")?.remove();
}

function loadTagList() {
  tagListPromise ||= ajax("/shoutbox/tags.json")
    .then((d) => d.tags || [])
    .catch(() => []);
  return tagListPromise;
}

// ── site tags ────────────────────────────────────────────────────────────────
// The board's #tags are the site's tags. This is the list the topic
// composer's # searches too (/tags/filter/search, empty term): every tag the
// visitor may see, most used first — `count` is how many topics carry it on
// the forum, the number the site shows for a tag. Only names a hashtag can
// spell are kept. The list serves for ten minutes; a request that failed
// (offline) is simply tried again on the next #, while a refusal (tagging
// switched off — any 4xx) ends the asking for the session.
const SITE_TAGS_MAX_AGE = 10 * 60 * 1000;

function loadSiteTags() {
  if (siteTagsRefused) {
    return Promise.resolve(null);
  }
  // a request in flight is waited on, never doubled
  if (siteTagsPromise) {
    return siteTagsPromise;
  }
  if (Date.now() - siteTagsAt <= SITE_TAGS_MAX_AGE) {
    return Promise.resolve(siteTags);
  }
  siteTagsPromise = ajax("/tags/filter/search.json", { data: { q: "" } })
    .then((d) => {
      siteTags = (d.results || [])
        .map((t) => ({
          name: String(t.name || "").toLowerCase(),
          count: t.count || 0,
        }))
        .filter((t) => TAG_NAME_RE.test(t.name));
      siteTagsAt = Date.now();
      return siteTags;
    })
    .catch((e) => {
      // the next # asks again — unless the site has no tag search to give
      if (e?.jqXHR?.status >= 400 && e?.jqXHR?.status < 500) {
        siteTagsRefused = true;
        return null;
      }
      return [];
    })
    .finally(() => {
      siteTagsPromise = null;
    });
  return siteTagsPromise;
}

// What a typed #term may become, most used first and an exact match ahead
// of the rest — the site's own order. Searched anywhere in the name, as the
// site does. The board's own tag list (/shoutbox/tags.json) stands in only
// where the site has none to offer.
function searchSiteTags(term) {
  const q = term.toLowerCase();
  return loadSiteTags().then((tags) => {
    if (tags === null) {
      return loadTagList().then((own) =>
        own.filter((tg) => tg.name.includes(q)).slice(0, 8)
      );
    }
    return tags
      .filter((tg) => tg.name.includes(q))
      .sort((a, b) => Number(b.name === q) - Number(a.name === q))
      .slice(0, 8);
  });
}

// A message that just landed may carry a tag the loaded list predates — the
// visitor's own new one: it is suggested from now on, with nothing to count.
function rememberSiteTags(m) {
  (m?.tags || []).forEach((raw) => {
    const name = String(raw).toLowerCase();
    if (TAG_NAME_RE.test(name) && !siteTags.some((tg) => tg.name === name)) {
      siteTags.push({ name, count: 0 });
    }
  });
}

// ── tag view ─────────────────────────────────────────────────────────────────
// /shoutbox?tag=x for one of the site's tags: the tag, a link to its page on
// the forum and the latest topics carrying it — the first card of the
// timeline, ahead of the moments. For a #word the site has no tag for the
// card never shows: the view is then the plain moment filter it always was.
const TAG_VIEW_TOPICS = 5;

function buildTagView() {
  const card = el("section", "shoutbox__tagview");
  card.hidden = true;
  return card;
}

// Filled from the feed payload's `tag` (the controller's site_tag). The
// topics come from the tag's own page, the way a visitor's tag page lists
// them; an answer that lands after the view moved on is dropped.
function fillTagView(widget) {
  const card = widget.els.tagView;
  if (!card || widget.destroyed) {
    return;
  }
  const info = siteTagInfo;
  if (!info) {
    card.hidden = true;
    return;
  }

  const head = el("div", "shoutbox__tagview-head");
  head.appendChild(el("span", "shoutbox__tagview-name", `#${info.name}`));
  if (info.url && info.topic_count > 0) {
    const link = makeLink(info.url, "shoutbox__tagview-link");
    link.innerHTML = iconHTML("arrow-up-right-from-square");
    link.appendChild(
      el("span", null, i18n("shoutbox.tag_topics", { count: info.topic_count }))
    );
    head.appendChild(link);
  }
  card.replaceChildren(head);
  card.hidden = false;

  if (!info.url || info.topic_count === 0) {
    return;
  }
  const topics = el("div", "shoutbox__tagview-topics");
  card.appendChild(topics);
  ajax(`${info.url}.json`)
    .then((d) => {
      if (widget.destroyed || siteTagInfo !== info) {
        return;
      }
      (d?.topic_list?.topics || [])
        .slice(0, TAG_VIEW_TOPICS)
        .forEach((t) => topics.appendChild(tagTopicRow(t)));
    })
    .catch(() => {
      // the tag's page did not answer — the name and its link still stand
    });
}

// One topic of the tag view: its title, then the replies it has and when it
// last moved (the sidebar's "Popular" row look).
function tagTopicRow(t) {
  const row = makeLink(
    `/t/${esc(t.slug)}/${encodeURIComponent(t.id)}`,
    "shoutbox__tagview-topic"
  );
  row.appendChild(
    el("span", "shoutbox__tagview-topic-title", String(t.title ?? ""))
  );
  const meta = el("span", "shoutbox__tagview-topic-meta");
  const replies = Math.max((t.posts_count || 1) - 1, 0);
  if (replies > 0) {
    const stat = el("span", "shoutbox__tagview-topic-stat");
    stat.title = i18n("shoutbox.tag_replies", { count: replies });
    stat.innerHTML = iconHTML("far-comment");
    stat.appendChild(el("span", "number", String(replies)));
    meta.appendChild(stat);
  }
  const date = new Date(t.last_posted_at || t.created_at);
  if (!isNaN(date.getTime())) {
    const time = el("span", "shoutbox__tagview-topic-time");
    time.textContent = relativeAge(date, { format: "tiny" });
    time.title = date.toLocaleString();
    meta.appendChild(time);
  }
  row.appendChild(meta);
  return row;
}

// The sidebar's "Popular" ranking, as the server computes it. Kept for the
// session; `fresh` asks again (the scores changed). An unanswered request
// leaves the card empty — the next change to the scores asks again, nothing
// here retries on its own.
function loadPopular({ fresh = false } = {}) {
  popularStarted = true;
  if (fresh) {
    popularPromise = null;
  }
  popularPromise ||= ajax("/shoutbox/popular.json")
    .then((payload) => {
      popular = (payload?.messages || []).filter((m) => !m.reply_to_id);
      return popular;
    })
    .catch(() => {
      popularPromise = null;
      return [];
    })
    .finally(() => {
      popularLoaded = true;
      widgets.forEach(renderSide);
    });
  return popularPromise;
}

// A like, a reply or a deletion moved the ranking: ask again once the burst
// is over — one request per burst, not one per click
function popularStaleSoon() {
  if (!popularStarted) {
    return; // no side column has asked for the list yet
  }
  clearTimeout(popularTimer);
  popularTimer = setTimeout(() => loadPopular({ fresh: true }), 2000);
}

function fillTagsCard(widget) {
  const card = widget.els.tagsCard;
  if (!card) {
    return;
  }
  loadTagList().then((tags) => {
    if (widget.destroyed) {
      return;
    }
    card.hidden = tags.length === 0;
    const list = widget.els.tagsList;
    if (!list) {
      return;
    }
    list.replaceChildren();
    tags.forEach(({ name, count }) => {
      const a = makeLink(
        `/shoutbox?tag=${encodeURIComponent(name)}`,
        "shoutbox-side__tag"
      );
      a.textContent = `#${name}`;
      a.appendChild(el("span", "shoutbox-side__count", String(count)));
      list.appendChild(a);
    });
  });
}

// a message is sendable with text, or with at least one finished upload
const canSend = (text, pending) =>
  text.trim().length > 0 || pending.some((p) => p.status === "done");

function renderFoot(widget) {
  const foot = widget.els.foot;
  syncTabs();

  // The bookmarks view and a user's page have no composer — X's bookmarks
  // page and other people's profiles have none: what is kept, or whose it
  // is, is read, not written. (A draft typed elsewhere keeps: it is saved as
  // typed and comes back with the next composer.)
  const noComposer = viewKind === "bookmarks" || viewKind === "user";

  // Rebuilding the composer on every poll would wipe drafts mid-typing — only
  // rebuild when the viewer's capabilities actually change.
  const sig = viewer
    ? `${noComposer}|${viewer.signed_in}|${viewer.can_post}|${viewer.max_length}`
    : "";
  if (widget.els.footSig === sig) {
    return;
  }
  widget.els.footSig = sig;
  foot.replaceChildren();
  foot.classList.toggle("is-empty", noComposer);
  if (noComposer) {
    widget.els.composer = null;
    widget.els.sendBtn = null;
    return;
  }

  if (viewer && !viewer.signed_in) {
    const prompt = el("a", "shoutbox__login");
    prompt.href = "/login";
    prompt.textContent = i18n("shoutbox.login_prompt");
    foot.appendChild(prompt);
    return;
  }
  if (viewer && !viewer.can_post) {
    foot.appendChild(
      el("div", "shoutbox__login", i18n("shoutbox.not_allowed"))
    );
    return;
  }

  const row = el("div", "shoutbox__composer-row");

  if (viewer?.avatar_template) {
    const av = el("img", "shoutbox__composer-avatar");
    av.src = viewer.avatar_template.replace("{size}", "96");
    av.alt = "";
    row.appendChild(av);
  }

  const col = el("div", "shoutbox__composer-col");

  const bar = el("div", "shoutbox__composer-bar");

  const ta = el("textarea", "shoutbox__composer");
  ta.rows = 1;
  ta.maxLength = viewer?.max_length || 200;
  ta.placeholder = i18n("shoutbox.placeholder");
  ta.setAttribute("aria-label", i18n("shoutbox.placeholder"));
  widget.els.composer = ta;
  col.appendChild(ta);
  makeAutoGrow(ta);

  // pending uploads sit between the textarea and the toolbar, and survive
  // composer rebuilds (capability-gated). Edited in place always: the
  // toolbar holds this very array.
  widget.els.pending ||= [];
  const attWrap = el("div", "shoutbox__attachments");
  attWrap.hidden = true;
  widget.els.attWrap = attWrap;
  col.appendChild(attWrap);

  const actions = el("div", "shoutbox__composer-actions");

  const send = el("button", "btn btn-primary shoutbox__send");
  send.type = "button";
  send.textContent = i18n("shoutbox.publish");
  send.disabled = true;
  widget.els.sendBtn = send;
  actions.appendChild(send);

  // pending attachments make Post available with an otherwise-empty text
  const updateCount = () => {
    send.disabled = !canSend(ta.value, widget.els.pending);
  };
  // what was typed here survives leaving the page (drafts). The composer is
  // rebuilt whenever the viewer's capabilities change, and the text with it —
  // so the draft is put back on every build, not only the first
  const keepDraft = () =>
    queueDraft("feed", () => ({
      text: ta.value,
      pending: widget.els.pending,
    }));

  bar.appendChild(
    buildComposerToolbar(ta, col, {
      pending: widget.els.pending,
      onUpload: () => {
        renderAttachments(widget, updateCount);
        keepDraft();
      },
    })
  );
  bar.appendChild(actions);

  col.appendChild(bar);
  row.appendChild(col);
  foot.appendChild(row);
  restoreDraft("feed", ta, widget.els.pending, () =>
    renderAttachments(widget, updateCount)
  );

  const mentionPop = widget.mountEl.querySelector(".shoutbox__mention-pop");
  let mentionSeq = 0;
  let mentionItems = [];
  let mentionIndex = -1;

  const closeMention = () => {
    mentionPop.hidden = true;
    mentionItems = [];
    mentionIndex = -1;
  };
  const highlightMention = () => {
    mentionItems.forEach((item, i) =>
      item.classList.toggle("is-active", i === mentionIndex)
    );
  };

  const applyMention = () => {
    const item = mentionItems[mentionIndex];
    if (!item) {
      return;
    }
    const username = item.dataset.username;
    const pos = ta.selectionStart ?? ta.value.length;
    const before = ta.value
      .slice(0, pos)
      .replace(/@[a-zA-Z0-9_.-]*$/, `@${username} `);
    ta.value = before + ta.value.slice(pos);
    closeMention();
    ta.focus();
  };

  const refreshMentions = () => {
    const pos = ta.selectionStart ?? ta.value.length;
    const term = ta.value.slice(0, pos).match(/@([a-zA-Z0-9_.-]*)$/)?.[1];
    if (term === null || term === undefined) {
      closeMention();
      return;
    }
    const seq = ++mentionSeq;
    ajax(
      `/u/search/users.json?term=${encodeURIComponent(term)}&include_groups=false`
    )
      .then((data) => {
        if (seq !== mentionSeq || widget.destroyed) {
          return;
        }
        mentionItems.forEach((item) => item.remove());
        mentionItems = (data.users || []).slice(0, 6).map((user) => {
          const item = el("button", "shoutbox__mention-option");
          item.type = "button";
          item.tabIndex = -1; // walked with ↑ / ↓ from the text
          item.dataset.username = user.username;

          const img = el("img");
          img.src = (user.avatar_template || "").replace("{size}", "48");
          img.alt = "";
          item.appendChild(img);

          const wrap = el("span");
          wrap.appendChild(el("b", null, user.username));
          if (user.name) {
            wrap.appendChild(el("small", null, user.name));
          }
          item.appendChild(wrap);

          item.addEventListener("click", applyMention);
          mentionPop.appendChild(item);
          return item;
        });
        mentionIndex = mentionItems.length ? 0 : -1;
        highlightMention();
        mentionPop.hidden = mentionItems.length === 0;
      })
      .catch(closeMention);
  };

  ta.addEventListener("input", () => {
    updateCount();
    refreshMentions();
    keepDraft();
  });
  ta.addEventListener("click", closeMention);
  ta.addEventListener("blur", () => setTimeout(closeMention, 150));
  ta.addEventListener("keydown", (event) => {
    // a # suggestion handled this Enter (it is picked, not posted)
    if (event.defaultPrevented) {
      return;
    }
    if (!mentionPop.hidden) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (mentionItems.length) {
          mentionIndex =
            (mentionIndex +
              (event.key === "ArrowDown" ? 1 : mentionItems.length - 1)) %
            mentionItems.length;
          highlightMention();
        }
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        applyMention();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        closeMention();
        return;
      }
    }

    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey || !event.shiftKey)
    ) {
      event.preventDefault();
      submit(widget);
    } else if (event.key === "Escape") {
      ta.blur();
    }
  });

  send.addEventListener("click", () => submit(widget));
}

function submit(widget) {
  const ta = widget.els.composer;
  const send = widget.els.sendBtn;
  const pending = widget.els.pending;
  // attachments join the message as image markdown lines
  const text = (ta.value.trim() + attachmentMarkdown(pending)).trim();
  if (!text || send.disabled) {
    return;
  }
  setBusy(send, true, i18n("shoutbox.posting"));

  ajax("/shoutbox/messages.json", { type: "POST", data: { message: text } })
    .then((payload) => {
      ta.value = "";
      ta.dispatchEvent(new Event("input"));
      // posted: the draft it came from is forgotten
      clearDraft("feed");
      // emptied in place — the toolbar holds this array
      pending.length = 0;
      renderAttachments(widget, () => {
        send.disabled = !canSend(ta.value, pending);
      });
      if (payload?.message) {
        const m = payload.message;
        const isNew = !messages.has(m.id);
        messages.set(m.id, m);
        if (isNew) {
          lastSeenId = Math.max(lastSeenId, m.id);
          widgets.forEach((w) =>
            w.appendRow(m, { isNew: true, forceScroll: true })
          );
        } else {
          widgets.forEach((w) => w.updateRow(m));
        }
      }
    })
    .catch((err) => {
      reportError(err);
    })
    .finally(() => {
      setBusy(send, false);
      send.disabled = !canSend(ta.value, pending);
      ta.focus();
    });

  // an ask to start a new moment that found no composer to focus: here it is
  if (widget.composePending) {
    widget.composePending = false;
    widget.compose();
  }
}

// The @-mention autocomplete's anchor: a zero-height wrap right under the
// composer, so the list opens from the composer's bottom edge.
function buildPopovers() {
  const wrap = el("div", "shoutbox__popovers");
  const mentionPop = el("div", "shoutbox__mention-pop");
  mentionPop.hidden = true;
  wrap.appendChild(mentionPop);
  return wrap;
}

// ── per-message detail page (/shoutbox/m/:id) ────────────────────────────────
// X post-detail layout: back link + heading, the message itself, a compose
// row, then the conversation. Standalone from the feed widgets — data comes
// from the show endpoint — but registered in the shared widget set, so live
// events reach it.

// The route's model and the page's own mount both need the conversation, one
// right after the other: within this window the second ask is answered from
// the first, so opening a moment costs one request, not two.
const DETAIL_REUSE_MS = 5000;
const detailFetches = new Map(); // moment id → { at, promise }

export function fetchShoutboxDetail(id) {
  id = Number(id);
  const now = Date.now();
  const kept = detailFetches.get(id);
  if (kept && now - kept.at < DETAIL_REUSE_MS) {
    return kept.promise;
  }
  // past its window an answer is of no use — it is not held either
  for (const [key, entry] of detailFetches) {
    if (now - entry.at >= DETAIL_REUSE_MS) {
      detailFetches.delete(key);
    }
  }
  const entry = {
    at: now,
    promise: ajax(`/shoutbox/messages/${id}.json`),
  };
  // a failed ask is not kept: the next one asks again
  entry.promise.catch(() => {
    if (detailFetches.get(id) === entry) {
      detailFetches.delete(id);
    }
  });
  detailFetches.set(id, entry);
  return entry.promise;
}

// The page title of a moment: its own words as plain text. A quote it carries
// and its pictures are not what it says, so they are left out; line markers
// (quote, list, heading) and the inline markup (bold, italics, code) are
// reduced to their text; whitespace folds; the rest is cut at TITLE_MAX.
const TITLE_MAX = 60;
export function shoutboxTitle(message) {
  const plain = String(message?.message || "")
    .replace(/\[quote[^\]]*\][\s\S]*?\[\/quote\]/gi, "")
    .replace(IMAGE_MD_RE_G, "")
    .replace(/^\s*(?:>|[-*+]|\d+[.)]|#{1,6})\s+/gm, "")
    .replace(/(\*\*|`|\*)([^*\n`]+)\1/g, "$2")
    .replace(/\s+/g, " ")
    .trim();
  // the page's own title (ShoutboxMessage#page_title): censored words masked
  const masked = censored(plain);
  return masked.length > TITLE_MAX
    ? `${masked.slice(0, TITLE_MAX - 1)}…`
    : masked;
}

export function mountShoutboxDetail(rootEl, { id }) {
  const state = { destroyed: false };
  id = Number(id);

  // two-column layout like the feed page: detail column + the same sidebar
  // widgets (What's new / Suggested / Tags / Most active / About)
  rootEl.classList.add("shoutbox-page-grid");
  const wrap = el("div", "shoutbox-detail");
  rootEl.appendChild(wrap);
  const side = el("aside", "shoutbox-side");
  rootEl.appendChild(side);
  const sideWidget = {
    rootEl,
    variant: "detail",
    els: { side },
    noSearch: true, // the feed-side search has no feed to filter here
    destroyed: false,
    // registered in the shared widgets set, so bus events and the 60s poll
    // will call the feed widget API on it — these are intentional no-ops
    refresh: () => {},
    appendRow: () => {},
    insertReplyRow: () => {},
    updateRow: () => {},
    removeRow: () => {},
    showError: () => {},
  };
  const tagsCard = el("div", "shoutbox-side__card shoutbox-side__card--tags");
  tagsCard.hidden = true;
  tagsCard.appendChild(
    el("div", "shoutbox-side__title", i18n("shoutbox.side_tags"))
  );
  sideWidget.els.tagsList = el("div", "shoutbox-side__tag-list");
  tagsCard.appendChild(sideWidget.els.tagsList);
  sideWidget.els.tagsCard = tagsCard;
  side.appendChild(tagsCard);
  widgets.add(sideWidget);

  // invalid/missing id (bad URL) — render the failure state, skip the fetch
  if (!Number.isFinite(id) || id <= 0) {
    const failCard = el("div", "shoutbox-detail__fail");
    failCard.appendChild(messageRow(i18n("shoutbox.load_failed"), "div"));
    wrap.appendChild(failCard);
    return {
      rootEl,
      destroy: () => {
        state.destroyed = true;
        widgets.delete(sideWidget);
        rootEl.classList.remove("shoutbox-page-grid");
      },
    };
  }

  // X-style header: back arrow + page title
  const header = el("div", "shoutbox-detail__header");
  const back = el("a", "btn btn-flat no-text shoutbox-detail__back");
  back.href = "/shoutbox";
  back.title = i18n("shoutbox.detail_back");
  back.setAttribute("aria-label", i18n("shoutbox.detail_back"));
  back.innerHTML = iconHTML("arrow-left");
  header.appendChild(back);
  header.appendChild(
    el("span", "shoutbox-detail__heading", i18n("shoutbox.detail_heading"))
  );
  wrap.appendChild(header);

  // parent message — borderless block, X-style
  const parent = el("article", "shoutbox-detail__parent");
  parent.appendChild(messageRow(undefined, "div"));
  wrap.appendChild(parent);

  // reply compose row sits ABOVE the comment list, like X's detail page
  const compose = el("div", "shoutbox__detail-compose");
  compose.hidden = true;
  const cAvatar = el("img", "shoutbox__detail-compose-avatar");
  cAvatar.alt = "";
  const ta = el("textarea", "shoutbox__comment-input");
  ta.rows = 1;
  ta.maxLength = viewer?.max_length || 200;
  ta.placeholder = i18n("shoutbox.comment_placeholder");
  ta.setAttribute("aria-label", i18n("shoutbox.comment_placeholder"));
  const growTa = makeAutoGrow(ta);

  // the same compose anatomy as the dialog: avatar + column with the input,
  // pending-image previews and the full toolbar; Post on the right
  const col = el("div", "shoutbox__reply-col");
  col.appendChild(ta);

  const pending = [];
  const attWrap = el("div", "shoutbox__attachments");
  attWrap.hidden = true;
  col.appendChild(attWrap);

  const update = () => {
    publish.disabled = !canSend(ta.value, pending);
  };
  // a comment started here, or in the reply dialog, is kept for this moment
  // (drafts) — the two surfaces share the one draft
  const draftSurface = `reply:${id}`;
  const keepDraft = () =>
    queueDraft(draftSurface, () => ({ text: ta.value, pending }));

  const bar = el("div", "shoutbox__reply-bar");
  bar.appendChild(
    buildComposerToolbar(ta, col, {
      pending,
      // redraws also follow an upload finishing or failing — re-check the button
      onUpload: () => {
        renderPendingAttachments(attWrap, pending, update);
        update();
        keepDraft();
      },
    })
  );

  const actions = el("div", "shoutbox__composer-actions");
  const publish = el("button", "btn btn-primary shoutbox__send");
  publish.type = "button";
  publish.textContent = i18n("shoutbox.publish");
  publish.disabled = true;
  actions.appendChild(publish);
  bar.appendChild(actions);

  col.appendChild(bar);
  compose.appendChild(cAvatar);
  compose.appendChild(col);
  wrap.appendChild(compose);
  restoreDraft(draftSurface, ta, pending, () => {
    renderPendingAttachments(attWrap, pending, update);
    update();
  });

  // replies render below the compose row
  const listEl = el("div", "shoutbox__detail-list");
  wrap.appendChild(listEl);
  // The legacy theme component (26) still listens to the same live channel
  // on this page: 150ms after a reply is created it looks for the reply's
  // card and, finding none, adds one of its own — a clone of the parent's,
  // in a branch of its own, beside the card this page builds once the
  // branch opens. A reply whose branch is closed is registered here but has
  // no card yet, so a short-lived stand-in carrying the reply's data-id
  // answers that look-up instead. It sits outside the list: this page's own
  // look-ups are scoped to the list and never meet it.
  const marks = el("div", "shoutbox__detail-marks");
  marks.hidden = true;
  wrap.appendChild(marks);
  const markKnown = (m) => {
    if (m?.id == null) {
      return;
    }
    const mark = el("span", "shoutbox__detail-mark");
    mark.dataset.id = m.id;
    marks.appendChild(mark);
    // the legacy look-up happens 150ms after the event
    setTimeout(() => mark.remove(), 2000);
  };
  // A detail card is an <article>: its containers also hold the "Show
  // replies" buttons, so they are not lists. `depth` is the card's distance
  // from the page's message (0 = a direct comment). Every reply card carries
  // the l2 class whatever its level — the stylesheet indents a whole branch
  // once, like X — so a card from the SECOND nested level on says whom it
  // answers, where the indent no longer does.
  const detailRow = (m, depth = 0) => {
    const li = buildRow(widget, m, { tag: "article" });
    li.classList.add(`shoutbox__reply-${depth ? "l2" : "l1"}`);
    li.dataset.depth = String(depth);
    if (depth >= 2 && m.reply_to_username) {
      const content = li.querySelector(".shoutbox__card-main-col");
      content?.insertBefore(
        el(
          "div",
          "shoutbox__reply-to",
          i18n("shoutbox.replying_to", {
            username: m.reply_to_username,
          })
        ),
        content.querySelector(".shoutbox__body")
      );
    }
    return li;
  };

  ta.addEventListener("input", () => {
    update();
    keepDraft();
  });

  publish.addEventListener("click", () => {
    // attachments join the comment as image markdown lines
    const text = (ta.value.trim() + attachmentMarkdown(pending)).trim();
    if (!text || publish.disabled) {
      return;
    }
    setBusy(publish, true, i18n("shoutbox.posting"));
    ajax("/shoutbox/messages.json", {
      type: "POST",
      data: { message: text, reply_to_id: id },
    })
      .then((payload) => {
        ta.value = "";
        // posted: the draft it came from is forgotten
        clearDraft(draftSurface);
        // emptied in place — the toolbar holds this array
        pending.length = 0;
        renderPendingAttachments(attWrap, pending, update);
        // instant apply with the same card anatomy as the list
        applyNewReply(payload?.message);
        growTa();
        ta.focus();
      })
      .catch((err) => reportError(err))
      .finally(() => {
        setBusy(publish, false);
        update();
      });
  });

  ta.addEventListener("keydown", (event) => {
    // a # suggestion handled this Enter (it is picked, not posted)
    if (event.defaultPrevented) {
      return;
    }
    if (
      event.key === "Enter" &&
      (event.metaKey || event.ctrlKey || !event.shiftKey)
    ) {
      event.preventDefault();
      if (!publish.disabled) {
        publish.click();
      }
    }
  });

  // sidebar data: recent messages + viewer (independent of the detail fetch)
  ajax("/shoutbox/messages.json")
    .then((payload) => {
      if (state.destroyed) {
        return;
      }
      viewer = payload.viewer || viewer;
      (payload.messages || []).forEach((m) => {
        if (!messages.has(m.id)) {
          messages.set(m.id, m);
        }
      });
      renderSide(sideWidget);
      fillTagsCard(sideWidget);
    })
    .catch(() => {});

  let current = null; // the loaded message (fresh after edit / pin)

  const renderParent = () => {
    if (state.destroyed || !current) {
      return;
    }
    const m = current;
    parent.replaceChildren();

    const grid = el("div", "shoutbox__card-main");
    // an author who is gone: a silhouette in the picture's place, and below a
    // name instead of a blank, with nothing to link to
    const gone = !m.user?.username;
    if (gone || !m.user.avatar_template) {
      grid.appendChild(goneAvatar("shoutbox-detail__avatar"));
    } else {
      const img = el("img", "shoutbox-detail__avatar");
      img.src = m.user.avatar_template.replace("{size}", "96");
      img.alt = "";
      img.loading = "lazy";
      img.setAttribute("data-user-card", m.user.username);
      grid.appendChild(img);
    }
    const cardCol = el("div", "shoutbox__card-main-col");
    const who = el("div", "shoutbox-detail__who");
    const name = gone
      ? el("span", "shoutbox-detail__name", i18n("shoutbox.deleted_user"))
      : makeLink(userHref(m), "shoutbox-detail__name");
    if (!gone) {
      name.textContent = m.user.name || m.user.username;
    }
    who.appendChild(name);
    if (!gone) {
      who.appendChild(
        el("span", "shoutbox-detail__handle", `@${m.user.username}`)
      );
    }
    if (m.edited) {
      who.appendChild(editedPill(m));
    }

    // top-right menu: edit / delete / pin / share / copy link
    const menuBtn = el("button", "jt-card__peek btn btn-flat no-text");
    menuBtn.type = "button";
    menuBtn.title = i18n("shoutbox.menu");
    menuBtn.setAttribute("aria-label", i18n("shoutbox.menu"));
    menuBtn.setAttribute("aria-haspopup", "menu");
    menuBtn.setAttribute("aria-expanded", "false");
    menuBtn.innerHTML = iconHTML("ellipsis-vertical");
    menuBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      openRowMenu(m, menuBtn, {
        permalink: `${window.location.origin}/shoutbox/m/${m.id}`,
        // this page re-renders its message in place instead of waiting for
        // the live events the feed relies on
        onDelete: () =>
          deleteMessage(m, { onDone: () => DiscourseURL.routeTo("/shoutbox") }),
        onPin: () =>
          togglePin(m, {
            onDone: () => {
              current = { ...current, pinned: !current.pinned };
              renderParent();
            },
          }),
      });
    });
    who.appendChild(menuBtn);
    cardCol.appendChild(who);

    if (editing && editing.id === m.id) {
      // in-place editor — the same one as the feed's rows
      const saveBtn = buildEditorBody(cardCol, {
        onCancel: () => cancelRowEdit(m),
      });
      saveBtn.addEventListener("click", () => saveRowEdit(saveBtn));
      grid.appendChild(cardCol);
      parent.appendChild(grid);
      return;
    }

    const content = el("div", "shoutbox-detail__content");
    renderRichText(
      content,
      m.message || "",
      m.media,
      m.tags,
      coveredAddresses(m)
    );
    collapseEmptyText(content);
    cardCol.appendChild(content);
    grid.appendChild(cardCol);
    parent.appendChild(grid);

    // The media block comes after the text, as in a feed card: it leaves the
    // content column for the column level (the stylesheet gives it its own
    // insets), so it is appended AFTER the grid — appended before, the
    // pictures landed above the name row.
    const dm = content.querySelector(".shoutbox__media");
    if (dm) {
      parent.appendChild(dm);
    }
    // the topic cards follow the pictures, at the column level too, and
    // take the text's width
    const cardsHost = el("div", "shoutbox-detail__linkcards");
    appendLinkCards(cardsHost, m);
    if (cardsHost.firstChild) {
      parent.appendChild(cardsHost);
    }

    // X-style stats strip: comment (opens the reply modal), like, bookmark,
    // views, then the publish time — matching the feed card's stat order.
    // The three interactive ones are the feed's own stat buttons
    const stats = el("div", "shoutbox-detail__stats");
    const stat = (icon, n, title) => {
      const s = el("span", "shoutbox-detail__stat");
      s.title = title;
      s.innerHTML = iconHTML(icon) + `<span class="number">${n || 0}</span>`;
      return s;
    };
    const cBtn = el(
      "button",
      "shoutbox-detail__stat shoutbox__stat-btn shoutbox__comment-stat"
    );
    cBtn.type = "button";
    cBtn.title = i18n("shoutbox.comment");
    cBtn.setAttribute("aria-label", i18n("shoutbox.comment"));
    cBtn.replaceChildren(
      statIcon("far-comment"),
      el("span", "number", String(m.reply_count || 0))
    );
    cBtn.addEventListener("click", () => openReplyModal(null, m));
    stats.appendChild(cBtn);
    // like — toggled from here too, not only read
    const likeBtn = el(
      "button",
      "shoutbox-detail__stat shoutbox__stat-btn shoutbox__like"
    );
    likeBtn.type = "button";
    renderLikeBtn(likeBtn, m);
    likeBtn.addEventListener("click", () => toggleLike(widget, m, likeBtn));
    stats.appendChild(likeBtn);
    // bookmark — always on this strip, which has the room
    const keepBtn = el(
      "button",
      "shoutbox-detail__stat shoutbox__stat-btn shoutbox__bookmark"
    );
    keepBtn.type = "button";
    renderBookmarkBtn(keepBtn, m);
    keepBtn.addEventListener("click", () => toggleBookmark(m, keepBtn));
    stats.appendChild(keepBtn);
    stats.appendChild(
      stat("far-eye", m.views, i18n("shoutbox.views", { n: m.views || 0 }))
    );
    const date = new Date(m.created_at);
    if (!isNaN(date.getTime())) {
      const activity = el("span", "shoutbox-detail__stat --activity");
      // a <time> element, so assistive tech gets the moment itself.
      // data-time (epoch ms) is what Discourse's 60s updateRelativeAge pass
      // re-reads — without it the refresher renders "Invalid date"
      const time = el("time", "relative-date");
      time.dateTime = date.toISOString();
      time.dataset.time = date.getTime();
      time.textContent = relativeAge(date, { format: "tiny" });
      time.title = date.toLocaleString();
      activity.appendChild(time);
      stats.appendChild(activity);
    }
    parent.appendChild(stats);

    // the moment on screen counts as seen, like a card in the feed
    parent.dataset.id = m.id;
    watchViews(parent);
  };

  // buildRow (used for reply cards) expects the feed widget API — the detail
  // widget implements the slice of it that bus events and the POST-response
  // path (applyNewReply) need, so the conversation updates INSTANTLY like a
  // core post page instead of waiting for a manual refresh. It is registered
  // in the shared widgets set below; unregistered, every shared path skips
  // this page and a new reply only shows up after a reload.
  const widget = {
    rootEl,
    variant: "detail",
    els: { side, list: listEl },
    destroyed: false,
    refresh: () => {},
    appendRow: () => {},
    // a new reply landed whose parent is inside THIS conversation — put the
    // card in place, newest first like the list itself. The caller (bus
    // handler or applyNewReply) has ALREADY bumped the parent's reply_count
    // on the shared message object — this must not bump it again. `own`
    // marks the viewer's own post (the POST response): the branch it lands
    // in opens, so the reply is on screen right away.
    insertReplyRow: (m, { own = false } = {}) => {
      if (state.destroyed || !m?.reply_to_id) {
        return;
      }
      markKnown(m);
      const rootId = Number(id);
      const isRootReply = m.reply_to_id === rootId;
      const parentRow = isRootReply
        ? null
        : currentReplies.find((r) => r.id === m.reply_to_id);
      if (!isRootReply && !parentRow) {
        return; // reply to something outside this conversation
      }
      if (currentReplies.some((r) => r.id === m.id)) {
        if (own && !isRootReply) {
          // the live echo registered this reply while its branch was
          // closed — the POST answer is what makes it the viewer's own
          revealReply(m);
        }
        return; // bus echo after the POST-path insert
      }
      currentReplies.push(m);
      if (!messages.has(m.id)) {
        messages.set(m.id, m);
      }
      const card = (depth) => detailRow(m, depth);
      if (isRootReply) {
        // the root card lives outside the list — bump its stat directly
        const stat = parent.querySelector(".shoutbox__comment-stat .number");
        if (stat && current) {
          stat.textContent = String(current.reply_count);
        }
        const children = listEl.querySelector(
          ":scope > .shoutbox__detail-children"
        );
        if (!children) {
          // the conversation had no comments yet (the placeholder is up) —
          // the registry already holds the reply, so build the list from it
          renderReplyList(currentReplies);
          return;
        }
        children.prepend(card(0));
        watchViews(listEl);
        return;
      }
      // a reply to a comment: the registry learns it FIRST (newest at the
      // front, like every branch), so it is built even when the branch is
      // only opened later
      kids.set(m.reply_to_id, [m, ...(kids.get(m.reply_to_id) || [])]);
      const parentLi = listEl.querySelector(`[data-id="${m.reply_to_id}"]`);
      if (!parentLi) {
        return; // the comment sits inside a branch of its own that is closed
      }
      // a comment that has replies is followed by its toggle row, and by the
      // branch container while that is open
      let toggle = parentLi.nextElementSibling;
      if (!toggle?.classList?.contains("shoutbox__replies-more")) {
        // the comment's first reply — give it a toggle row
        toggle = buildToggle(parentRow);
        if (!toggle) {
          return;
        }
        parentLi.after(toggle);
      }
      // "open" means a branch container really sits behind the toggle row
      const branch = toggle.nextElementSibling;
      if (
        expandedBranches.has(m.reply_to_id) &&
        branch?.classList.contains("shoutbox__replies-branch")
      ) {
        branch.prepend(card(nestLevel(branch) + 1));
        watchViews(listEl);
      } else {
        expandedBranches.delete(m.reply_to_id);
        if (own) {
          expandBranch(m.reply_to_id, toggle);
        } else {
          toggleLabels.get(m.reply_to_id)?.();
        }
      }
    },
    // an edited message: replace the row in place, keep its depth class
    updateRow: (m) => {
      if (state.destroyed || !m) {
        return;
      }
      if (m.id === Number(id)) {
        current = m;
        renderParent();
        return;
      }
      const r = currentReplies.find((x) => x.id === m.id);
      if (!r) {
        return;
      }
      Object.assign(r, m);
      // one shared object per message: later count bumps land on whatever
      // the shared store holds, and the branch builders render from `r`
      messages.set(m.id, r);
      const old = listEl.querySelector(`[data-id="${m.id}"]`);
      if (old) {
        // rebuilt where it stood: same level, so the same "Replying to" line
        old.replaceWith(detailRow(m, Number(old.dataset.depth) || 0));
        watchViews(listEl);
      }
    },
    // a deleted message: drop the row, its toggle and its visible branch
    removeRow: (mid) => {
      const idx = currentReplies.findIndex((r) => r.id === mid);
      const dead = idx >= 0 ? currentReplies[idx] : null;
      if (idx >= 0) {
        currentReplies.splice(idx, 1);
      }
      const row = listEl.querySelector(`[data-id="${mid}"]`);
      if (row) {
        const sib = row.nextElementSibling;
        if (sib?.classList?.contains("shoutbox__replies-more")) {
          const branch = sib.nextElementSibling;
          sib.remove();
          if (branch?.classList?.contains("shoutbox__replies-branch")) {
            branch.remove();
          }
          expandedBranches.delete(mid);
          toggleLabels.delete(mid);
        }
        row.remove();
      }
      if (!dead) {
        return;
      }
      // the registry forgets it too, or a reopened branch would rebuild it
      const siblings = kids.get(dead.reply_to_id);
      if (siblings) {
        kids.set(
          dead.reply_to_id,
          siblings.filter((r) => r.id !== mid)
        );
      }
      if (dead.reply_to_id === Number(id)) {
        // the root's comment stat sits outside the list, where the shared
        // bus handler cannot repaint it — mirror it here
        const stat = parent.querySelector(".shoutbox__comment-stat .number");
        if (stat && current) {
          stat.textContent = String(current.reply_count);
        }
        return;
      }
      // the parent comment's toggle row follows its card
      const parentLi = listEl.querySelector(`[data-id="${dead.reply_to_id}"]`);
      const toggle = parentLi?.nextElementSibling;
      if (!toggle?.classList?.contains("shoutbox__replies-more")) {
        return;
      }
      if ((kids.get(dead.reply_to_id) || []).length === 0) {
        // its last reply is gone — the toggle row goes with the branch
        if (
          toggle.nextElementSibling?.classList.contains(
            "shoutbox__replies-branch"
          )
        ) {
          toggle.nextElementSibling.remove();
        }
        toggle.remove();
        toggleLabels.delete(dead.reply_to_id);
        expandedBranches.delete(dead.reply_to_id);
      } else {
        toggleLabels.get(dead.reply_to_id)?.();
      }
    },
    // the parent card's like count lives outside the list — re-render it.
    // The lit heart is the liker's alone (the bus handler says whose it was:
    // `own`); everybody else gets the count and keeps their own heart
    onBusLike: (data) => {
      if (state.destroyed || data.id !== Number(id) || !current) {
        return;
      }
      // the re-render replaces the strip: a like given from its own button
      // must not drop the keyboard focus with it
      const refocus =
        parent.querySelector(".shoutbox__like") === document.activeElement;
      current.like_count = data.like_count;
      if (data.own) {
        current.liked = data.liked;
      }
      renderParent();
      if (refocus) {
        parent.querySelector(".shoutbox__like")?.focus();
      }
    },
    // the parent's own copy of the moment learns a bookmark toggle; the
    // button itself is redrawn by the caller when the click came from it,
    // and the whole card is when it came from the menu
    onBookmark: (m) => {
      if (state.destroyed || m.id !== Number(id) || !current) {
        return;
      }
      current.bookmarked = m.bookmarked;
    },
    repaintBookmark: () => {
      if (state.destroyed || !current) {
        return;
      }
      renderParent();
    },
    showError: () => {},
  };

  // shared paths (applyNewReply, the bus handlers) only reach registered
  // widgets — this is what makes the page update without a reload
  widgets.add(widget);
  // live events for this page too; no feed pull — the sidebar fetch below
  // brings its own data
  startShared({ load: false });

  let currentReplies = [];
  // direct replies of every comment on the page (comment id → cards). The
  // initial render fills it and insertReplyRow/removeRow keep it current, so
  // a branch opened later still builds the replies that arrived after load
  const kids = new Map();
  // ids of comments whose replies branch is expanded — lives across
  // renderReplyList calls so bus-driven re-renders keep branches open
  const expandedBranches = new Set();
  // comment id → refreshes its "Show replies (N)" / "Hide replies" label
  const toggleLabels = new Map();

  // open a comment's branch in place: the container is built from the
  // registry and lands right after the toggle row (no full re-render, no
  // scroll jump) — the toggle click and a freshly posted reply both use it
  const expandBranch = (commentId, toggle) => {
    expandedBranches.add(commentId);
    const branch = el("div", "shoutbox__replies-branch");
    // the branch lands beside the toggle row: its cards sit one level
    // deeper than that row
    fillBranch(commentId, branch, nestLevel(toggle) + 1);
    toggle.after(branch);
    toggleLabels.get(commentId)?.();
    watchViews(listEl);
  };

  // one toggle row under a comment card: collapsed = "Show replies (N)",
  // expanded = "Hide replies"
  const buildToggle = (m) => {
    const kidCount = () => (kids.get(m.id) || []).length;
    if (!kidCount()) {
      return null;
    }
    const row = el("button", "shoutbox__replies-more");
    row.type = "button";
    const setLabel = () => {
      const expanded = expandedBranches.has(m.id);
      row.textContent = expanded
        ? i18n("shoutbox.hide_replies")
        : i18n("shoutbox.show_replies", { n: kidCount() });
      row.setAttribute("aria-expanded", String(expanded));
    };
    setLabel();
    row.addEventListener("click", (event) => {
      event.stopPropagation();
      if (expandedBranches.has(m.id)) {
        expandedBranches.delete(m.id);
        row.nextElementSibling?.remove();
      } else {
        expandBranch(m.id, row);
      }
      setLabel();
    });
    toggleLabels.set(m.id, setLabel);
    return row;
  };

  // open the replies branch of a comment whose card is on screen — built
  // in place, with the toggle row first when the comment had none
  const openBranch = (commentId) => {
    const li = listEl.querySelector(`[data-id="${commentId}"]`);
    if (!li) {
      return; // the comment sits in a branch of its own that is closed
    }
    let toggle = li.nextElementSibling;
    if (!toggle?.classList.contains("shoutbox__replies-more")) {
      toggle = buildToggle(currentReplies.find((r) => r.id === commentId));
      if (!toggle) {
        return;
      }
      li.after(toggle);
    }
    const branch = toggle.nextElementSibling;
    if (
      expandedBranches.has(commentId) &&
      branch?.classList.contains("shoutbox__replies-branch")
    ) {
      return; // open already
    }
    expandBranch(commentId, toggle);
  };

  // bring a registered reply's card on screen: its branch, the one its
  // parent sits in, and so on up to the first card that shows. For the
  // viewer's own reply when the live echo registered it before the POST
  // answer came — that answer is what tells it is theirs.
  const revealReply = (m) => {
    // ancestors with no card on screen, nearest first — each one waits in
    // the closed branch of the one before it
    const closed = [];
    let at = m;
    while (closed.length < 32) {
      const parentId = at.reply_to_id;
      if (!parentId || parentId === Number(id)) {
        break;
      }
      const parentNode = currentReplies.find((r) => r.id === parentId);
      if (!parentNode) {
        break; // outside this conversation
      }
      if (!listEl.querySelector(`[data-id="${parentId}"]`)) {
        closed.push(parentNode);
      }
      at = parentNode;
    }
    // opened top-down: a branch only opens once its comment's card exists
    for (const node of closed.reverse()) {
      openBranch(node.reply_to_id);
    }
    openBranch(m.reply_to_id);
  };

  // a branch container — its indent and thread spine live in the stylesheet
  // (.shoutbox__replies-branch); only the first level is indented, the rest
  // continue flush inside it
  const makeBranch = () => el("div", "shoutbox__replies-branch");

  // how deep a node sits in the conversation: 0 beside a direct comment's
  // own row, 1 inside the first replies branch, and so on. A card built
  // into a branch sits one level deeper than the branch itself
  const nestLevel = (node) => {
    let level = 0;
    for (let n = node?.parentElement; n && n !== listEl; n = n.parentElement) {
      if (n.classList.contains("shoutbox__replies-branch")) {
        level += 1;
      }
    }
    return level;
  };

  // one expanded level: every child card is an l2 card, and children with
  // their own replies carry the next toggle row. `depth` is the level of the
  // cards built here (1 = the replies of a direct comment)
  const fillBranch = (parentId, box, depth = 1) => {
    for (const c of kids.get(parentId) || []) {
      box.appendChild(detailRow(c, depth));
      const toggle = buildToggle(c);
      if (toggle) {
        box.appendChild(toggle);
        if (expandedBranches.has(c.id)) {
          const branch = makeBranch();
          fillBranch(c.id, branch, depth + 1);
          toggle.after(branch);
        }
      }
    }
  };

  // ONE card holds the whole conversation: the parent message (a full
  // buildRow card) with its DIRECT comments embedded inside it as
  // divider-separated rows — flat, one level only. Deeper replies stay
  // folded behind X-style "Show replies (N)" rows (one per comment,
  // expanding in place, level by level); card clicks keep navigating to a
  // comment's own page as the jump-straight-in path.
  const renderReplyList = (replies) => {
    currentReplies = replies;
    listEl.replaceChildren();
    // rebuilt from scratch: the live paths (insertReplyRow / removeRow) keep
    // these current from here on
    kids.clear();
    toggleLabels.clear();
    if (replies.length === 0) {
      listEl.appendChild(
        el("div", "shoutbox__detail-empty", i18n("shoutbox.detail_empty"))
      );
      return;
    }
    // X-style "show replies": DIRECT comments render flat; any comment that
    // holds its own replies keeps them folded behind a "Show replies (N)"
    // row — clicking expands that branch IN PLACE, one level per expansion,
    // and each deeper level gets its own toggle. A reply whose own parent is
    // missing from the payload (deleted mid-tree) still shows as a root
    // rather than vanishing. The parent message itself is rendered once by
    // renderParent() above — the list holds comments ONLY (no parent copy).
    const roots = [];
    for (const r of replies) {
      if (
        r.reply_to_id === Number(id) ||
        !replies.some((x) => x.id === r.reply_to_id)
      ) {
        roots.push(r);
      } else {
        const arr = kids.get(r.reply_to_id) || [];
        arr.push(r);
        kids.set(r.reply_to_id, arr);
      }
    }
    const children = el("div", "shoutbox__detail-children");

    for (const r of roots) {
      // direct comments sit flush; only an open branch container indents
      children.appendChild(detailRow(r));
      const toggle = buildToggle(r);
      if (toggle) {
        children.appendChild(toggle);
        if (expandedBranches.has(r.id)) {
          const branch = makeBranch();
          fillBranch(r.id, branch, 1);
          toggle.after(branch);
        }
      }
    }
    listEl.appendChild(children);
    watchViews(listEl);
  };

  const fullRefresh = () => {
    fetchShoutboxDetail(id)
      .then((payload) => {
        if (state.destroyed) {
          return;
        }
        viewer = payload.viewer || viewer;
        if (payload.viewer?.can_post) {
          compose.hidden = false;
          if (payload.viewer.avatar_template) {
            cAvatar.src = payload.viewer.avatar_template.replace(
              "{size}",
              "48"
            );
          }
          // the mount-time autogrow pass measured the hidden box (height 1px)
          requestAnimationFrame(growTa);
        }
        current = payload.message;
        // register the whole conversation in the shared messages map — bus
        // events (likes/edits/replies) can then find their parents and
        // dedupe against what's on screen; the fetch objects STAY the map
        // objects so bus mutations are visible to the render closures
        if (current) {
          messages.set(current.id, current);
        }
        (payload.replies || []).forEach((m) => messages.set(m.id, m));
        renderParent();

        renderReplyList(payload.replies || []);
      })
      .catch(() => {
        if (!state.destroyed) {
          parent.replaceChildren(
            messageRow(i18n("shoutbox.load_failed"), "div")
          );
        }
      });
  };

  fullRefresh();

  return {
    rootEl,
    destroy: () => {
      state.destroyed = true;
      widgets.delete(widget);
      widgets.delete(sideWidget);
      // a reply dialog or lightbox opened from this page goes with it
      closeLayers();
      // what the page built goes with it too: the mount node is left as found
      rootEl.replaceChildren();
      rootEl.classList.remove("shoutbox-page-grid");
      forgetCarouselsLeft();
    },
  };
}

export function unmountShoutboxDetail(widget) {
  widget?.destroy?.();
}
