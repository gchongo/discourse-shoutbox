import DiscourseRoute from "discourse/routes/discourse";
import { i18n } from "discourse-i18n";

export default class ShoutboxRoute extends DiscourseRoute {
  // the board page is one route with a ?tag= view: another tag re-enters
  // it, and the page component rebuilds the board for the new view
  queryParams = {
    tag: { refreshModel: true },
  };

  titleToken() {
    return i18n("shoutbox.title");
  }
}
