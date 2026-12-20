import Component from "@glimmer/component";
import didInsert from "@ember/render-modifiers/modifiers/did-insert";
import didUpdate from "@ember/render-modifiers/modifiers/did-update";
import willDestroy from "@ember/render-modifiers/modifiers/will-destroy";
import { mountShoutbox, unmountShoutbox } from "../lib/shoutbox-widget.js";

export default class ShoutboxPage extends Component {
  widget = null;

  mount = (element) => {
    this.widget = mountShoutbox(element, {
      variant: "page",
      tag: this.args.tag,
    });
  };

  // ?tag= changed: the route was re-entered with another tag — a tag link
  // on the board, or "Moments" in the sidebar back to the whole feed. The
  // element stays, the board on it is built again for the new view.
  remount = (element, [tag]) => {
    unmountShoutbox(this.widget);
    this.widget = mountShoutbox(element, { variant: "page", tag });
  };

  unmount = () => {
    unmountShoutbox(this.widget);
    this.widget = null;
  };

  <template>
    <div
      class="shoutbox-page-wrap"
      {{didInsert this.mount}}
      {{didUpdate this.remount @tag}}
      {{willDestroy this.unmount}}
    ></div>
  </template>
}
