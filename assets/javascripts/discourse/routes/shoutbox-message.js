import DiscourseRoute from "discourse/routes/discourse";
import { i18n } from "discourse-i18n";
import { fetchShoutboxDetail, shoutboxTitle } from "../lib/shoutbox-widget.js";

export default class ShoutboxMessageRoute extends DiscourseRoute {
  // the moment's own words — the way a topic's title is the topic's own
  titleToken() {
    return shoutboxTitle(this.currentModel?.message) || i18n("shoutbox.title");
  }

  // The page asks for the moment too (fetchShoutboxDetail answers that from
  // this ask). A moment that is not there is core's own not-found page; any
  // other failure is the page's to report.
  async model(params) {
    const id = Number(params.id);
    try {
      const payload = await fetchShoutboxDetail(id);
      return { id, message: payload.message };
    } catch (err) {
      if (err?.jqXHR?.status === 404) {
        throw err;
      }
      return { id, message: null };
    }
  }
}
