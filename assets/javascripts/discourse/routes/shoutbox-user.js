import DiscourseRoute from "discourse/routes/discourse";
import { i18n } from "discourse-i18n";

// One user's moments, /shoutbox/u/:username — the board built for that
// person (components/shoutbox-user-page.gjs). The page's own request answers
// it and says when there is no such user, so nothing is fetched here twice;
// the title is the name in the address, as a topic page's title is its own.
export default class ShoutboxUserRoute extends DiscourseRoute {
  titleToken() {
    const name = window.location.pathname.match(
      /\/shoutbox\/u\/([^/?#]+)/
    )?.[1];
    return name
      ? i18n("shoutbox.user_title", {
          username: decodeURIComponent(name),
        })
      : i18n("shoutbox.title");
  }
}
