// Glue between the shoutbox widget (lib/shoutbox-widget.js) and the app:
// 1. homepage panel above the topic list (shoutbox_homepage_panel)
// 2. sidebar community-section link to /shoutbox (shoutbox_sidebar_link)
// 3. [data-shoutbox-mount] auto-mount contract for arbitrary placements
//    (custom sidebar widgets, theme connectors, admin HTML blocks…)
import { apiInitializer } from "discourse/lib/api";
import { i18n } from "discourse-i18n";
import {
  closeLayers,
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

  if (!siteSettings.shoutbox_enabled) {
    return;
  }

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
  // for it so the homepage panel and custom mounts stay attached.
  const observer = new MutationObserver(scheduleScan);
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
