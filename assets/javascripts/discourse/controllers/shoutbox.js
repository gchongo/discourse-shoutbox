import { tracked } from "@glimmer/tracking";
import Controller from "@ember/controller";

// ?tag= and ?view= of the board page — the tag view and the popular view.
// Declared as query params so the router owns them: a tag link or a tab on
// the board is a transition to the same route with another value (and
// "Moments" in the sidebar is one back to none), which an undeclared query
// param cannot make — the router ignores the first and leaves the page as it
// was on the second.
export default class ShoutboxController extends Controller {
  @tracked tag = null;
  @tracked view = null;

  queryParams = ["tag", "view"];
}
