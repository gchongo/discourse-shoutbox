import Component from "@glimmer/component";
import didInsert from "@ember/render-modifiers/modifiers/did-insert";
import willDestroy from "@ember/render-modifiers/modifiers/will-destroy";
import { service } from "@ember/service";
import { mountShoutbox, unmountShoutbox } from "../lib/shoutbox-widget.js";

// One user's moments (/shoutbox/u/:username): the full-page board, built for
// that person — their moments under a header of their own, the side column
// beside it on the wide screens. The name is read straight from the URL, the
// detail page's way (route-model plumbing through gjs template args proved
// unreliable there).
export default class ShoutboxUserPage extends Component {
  @service router;

  widget = null;
  currentUsername = null;
  element = null;

  mount = (element) => {
    this.element = element;
    this.mountForUrl();
    // a /u/a -> /u/b navigation keeps the component instance: build the
    // board again for the new name (the guard makes repeats no-ops)
    this._routeChanged = () => this.mountForUrl();
    this.router.on("routeDidChange", this._routeChanged);
  };

  mountForUrl = () => {
    if (!this.element) {
      return;
    }
    const name = decodeURIComponent(
      window.location.pathname.match(/\/shoutbox\/u\/([^/?#]+)/)?.[1] || ""
    ).toLowerCase();
    if (!name || name === this.currentUsername) {
      return;
    }
    this.currentUsername = name;
    if (this.widget) {
      unmountShoutbox(this.widget);
    }
    this.widget = mountShoutbox(this.element, {
      variant: "page",
      user: name,
    });
  };

  unmount = () => {
    this.router.off("routeDidChange", this._routeChanged);
    if (this.widget) {
      unmountShoutbox(this.widget);
      this.widget = null;
    }
    this.currentUsername = null;
  };

  <template>
    <div
      class="shoutbox-page-wrap"
      {{didInsert this.mount}}
      {{willDestroy this.unmount}}
    ></div>
  </template>
}
