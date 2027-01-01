// Picked up by core's mapping-router (any module ending in "route-map").
// Registers the full-page message board at /shoutbox, the per-message
// detail page at /shoutbox/m/:id and one user's moments at
// /shoutbox/u/:username; the server routes render the Ember app shell for
// HTML requests (see ShoutboxMessagesController#index/page).
export default function () {
  this.route("shoutbox");
  this.route("shoutboxMessage", { path: "/shoutbox/m/:id" });
  this.route("shoutboxUser", { path: "/shoutbox/u/:username" });
}
