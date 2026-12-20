import { tracked } from "@glimmer/tracking";
import Controller from "@ember/controller";

// ?tag= of the board page — the tag view. Declared as a query param so the
// router owns it: a tag link on the board is a transition to the same route
// with another tag (and "Moments" in the sidebar is one back to none), which
// an undeclared query param cannot make — the router ignores the first and
// leaves the page as it was on the second.
export default class ShoutboxController extends Controller {
  @tracked tag = null;

  queryParams = ["tag"];
}
