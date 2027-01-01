// Glue between the shoutbox widget (lib/shoutbox-widget.js) and the app:
// 1. homepage panel above the topic list (shoutbox_homepage_panel)
// 2. sidebar community-section link to /shoutbox (shoutbox_sidebar_link)
// 3. [data-shoutbox-mount] auto-mount contract for arbitrary placements
//    (custom sidebar widgets, theme connectors, admin HTML blocks…)
// 4. "New moment" — the mobile tab bar's Create menu asks for the board's
//    composer through the "shoutbox:compose" app event
import { apiInitializer } from "discourse/lib/api";
import { i18n } from "discourse-i18n";
import {
  closeLayers,
  composeShoutbox,
  mountShoutbox,
  preloadShoutbox,
  unmountShoutbox,
} from "../lib/shoutbox-widget.js";

const HOME_PATHS = new Set(["/", "/latest", "/categories"]);
const mounted = new Map(); // mount element → widget handle (Map: iterated for cleanup)
let homeWidget = null;
let scanQueued = false;

const isHomePage = () => HOME_PATHS.has(window.location.pathname);

const findHomeAnchor = () =>
  document.querySelector(
    [
      "#main-outlet .list-container",
      "#main-outlet .categories-and-latest",
      "#main-outlet .more-topics__container",
    ].join(", ")
  );

const ensureHomePanel = (siteSettings) => {
  if (!siteSettings.shoutbox_homepage_panel || !isHomePage()) {
    removeHomePanel();
    return;
  }
  if (homeWidget && homeWidget.rootEl.isConnected) {
    return;
  }
  const anchor = findHomeAnchor();
  if (!anchor) {
    return;
  }
  if (!homeWidget) {
    const host = document.createElement("div");
    host.className = "shoutbox-home-panel";
    homeWidget = mountShoutbox(host, { variant: "panel" });
    homeWidget.hostEl = host;
  }
  if (!homeWidget.rootEl.isConnected) {
    anchor.insertBefore(homeWidget.hostEl, anchor.firstChild);
  }
};

const removeHomePanel = () => {
  homeWidget?.hostEl?.remove();
};

const scanMounts = (siteSettings) => {
  document.querySelectorAll("[data-shoutbox-mount]").forEach((node) => {
    if (mounted.has(node) || node.querySelector(".shoutbox")) {
      return;
    }
    mounted.set(node, mountShoutbox(node, { variant: "panel" }));
  });

  // clean up widgets whose mount node was removed from the DOM
  mounted.forEach((widget, node) => {
    if (!node.isConnected) {
      unmountShoutbox(widget);
      mounted.delete(node);
    }
  });

  ensureHomePanel(siteSettings);
};

// What the board built. It changes the DOM constantly — the poll, live
// events, popovers, carousels — and none of that is a page change.
const BOARD_ROOTS = [
  ".shoutbox",
  ".shoutbox-page-wrap",
  ".shoutbox-home-panel",
  ".shoutbox-detail-wrap",
  ".shoutbox__reply-overlay",
  ".shoutbox__lightbox",
].join(", ");

// a node that carries a mount, or holds one that is new to the page
const bringsMount = (node) =>
  node instanceof Element &&
  (node.hasAttribute("data-shoutbox-mount") ||
    node.querySelector("[data-shoutbox-mount]") !== null);

// whether a change anywhere on the page may have moved a mount or the home
// panel's anchor: a mount coming in, anything leaving while mounts exist (a
// mount may leave with a whole subtree), or the page area re-rendering. The
// sidebar and the other panels around it are not watched.
const isPageChange = (record) => {
  const target = record.target;
  if (!(target instanceof Element) || target.closest(BOARD_ROOTS)) {
    return false;
  }
  if ([...record.addedNodes].some(bringsMount)) {
    return true;
  }
  if (mounted.size > 0 && record.removedNodes.length > 0) {
    return true;
  }
  return target.closest("#main-outlet") !== null;
};

export default apiInitializer((api) => {
  const siteSettings = api.container.lookup("service:site-settings");

  // user-menu render directors for the shoutbox notification types
  const registerShoutboxNotification = (typeName, icon) => {
    if (!api.registerNotificationTypeRenderer) {
      return;
    }
    api.registerNotificationTypeRenderer(typeName, (NotificationTypeBase) => {
      return class extends NotificationTypeBase {
        icon = icon;

        get linkHref() {
          return this.notification.data.url;
        }

        get description() {
          return this.notification.data.topic_title;
        }
      };
    });
  };
  registerShoutboxNotification("shoutbox_reply", "far-comment");
  registerShoutboxNotification("shoutbox_like", "far-heart");
  registerShoutboxNotification("shoutbox_mention", "far-comment");

  // Preferences → Notifications saves only the fields on its own list
  // (User.save takes field names), so the Moments switch has to be on it:
  // unlisted, it ticks, "saves", and comes back unset on the next load —
  // what the first deploy did. The solved plugin's notify_on_solved is
  // the model.
  api.addSaveableUserOption("shoutbox_push_notifications", {
    page: "notifications",
  });

  // A reported moment's row in the review queue (/review): core draws the
  // row and its action buttons, the plugin what the moment said. The name is
  // the reviewable's type, ReviewableShoutboxMessage.
  api.registerReviewableComponent(
    "ReviewableShoutboxMessage",
    async () =>
      (await import("../components/reviewable/shoutbox-message.gjs")).default
  );

  if (!siteSettings.shoutbox_enabled) {
    return;
  }

  // "New moment" in the mobile tab bar's Create menu (the moments-tab plugin
  // names it; nothing else sends this): the board page's composer takes the
  // caret, and a page still on its way in takes the ask as it mounts
  api.onAppEvent("shoutbox:compose", composeShoutbox);

  // A page that will mount the board (or the homepage panel) pulls the feed
  // now, while the app is still booting — the round trip then overlaps the
  // boot instead of following the mount.
  if (
    /^\/shoutbox(\/|$)/.test(window.location.pathname) ||
    (siteSettings.shoutbox_homepage_panel && isHomePage())
  ) {
    preloadShoutbox(api.container);
  }

  const scheduleScan = () => {
    if (scanQueued) {
      return;
    }
    scanQueued = true;
    requestAnimationFrame(() => {
      scanQueued = false;
      scanMounts(siteSettings);
    });
  };

  // a reply dialog or a lightbox never outlives the page it was opened on
  api.onPageChange(() => {
    scheduleScan();
    closeLayers();
  });

  // Ember re-renders can remove/re-add list containers at any time — watch
  // for it so the homepage panel and custom mounts stay attached. Every
  // mutation batch is read first (isPageChange): only the ones that can
  // concern the mounts lead to a scan.
  const observer = new MutationObserver((records) => {
    if (records.some(isPageChange)) {
      scheduleScan();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  if (siteSettings.shoutbox_sidebar_link) {
    api.addCommunitySectionLink({
      name: "shoutbox",
      title: i18n("shoutbox.title"),
      text: i18n("shoutbox.title"),
      href: "/shoutbox",
      icon: "compass",
    });
  }
});
