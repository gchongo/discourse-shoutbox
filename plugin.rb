# frozen_string_literal: true

# name: discourse-shoutbox
# about: A real message board (shoutbox) with plugin-backed storage, live updates
#        via MessageBus and flexible placement (homepage panel, sidebar link,
#        mount-anywhere widget).
# version: 1.0.0
# authors: gchongo
# url: https://github.com/gchongo/discourse-shoutbox

enabled_site_setting :shoutbox_enabled

register_asset "stylesheets/common/shoutbox.scss"

%w[
  paper-plane
  chevron-left
  chevron-right
  face-smile
  plus
  xmark
  arrow-up-right-from-square
  compass
  bold
  italic
  heading
  list-ul
  far-image
  reply
  heart
  far-heart
  quote-right
  link
  ellipsis-vertical
  thumbtack
  pencil
  far-comment
  repeat
  chart-column
  share
  user
  bookmark
  far-bookmark
].each { |name| register_svg_icon(name) }

module ::DiscourseShoutbox
  PLUGIN_NAME = "discourse-shoutbox"

  # All live updates for every mounted widget flow through this channel.
  MESSAGE_BUS_CHANNEL = "/shoutbox"

  # Notification type ids: well above core's, unique among the plugins on
  # this install. The client registers render directors for these names.
  NOTIFICATION_TYPES = {
    shoutbox_reply: 1101,
    shoutbox_like: 1102,
    shoutbox_mention: 1103,
  }.freeze

  # A notification about a moment. It names the moment by its own page, and
  # carries the id: when the moment is removed, the notifications that led
  # to it go with it (ShoutboxMessage.remove_threads!).
  def self.notify!(user, type, acting_user, message)
    return if user.nil? || acting_user.nil? || user.id == acting_user.id
    Notification.create!(
      user: user,
      notification_type: Notification.types[type],
      data: {
        display_username: acting_user.username,
        topic_title: message.message.to_s[0, 120],
        url: "/shoutbox/m/#{message.id}",
        message_id: message.id,
      }.to_json,
    )
  rescue StandardError => e
    Rails.logger.warn("[discourse-shoutbox] notification failed: #{e}")
  end

  # A staff action on somebody else's moment, in the staff action log. Core
  # has no action ids for plugin content, so it goes under the generic
  # custom staff action (StaffActionLogger#log_custom), named by `action`.
  def self.log_staff_action(actor, action, message)
    StaffActionLogger.new(actor).log_custom(
      "shoutbox_#{action}",
      subject: "moment ##{message.id}",
      context: "/shoutbox/m/#{message.id}",
      author: message.user&.username,
      excerpt: message.message.to_s[0, 120],
    )
  end

  # Standalone gate: the shoutbox no longer depends on any other plugin's
  # master switch.
  def self.enabled?
    SiteSetting.shoutbox_enabled
  end

  # Whether people can follow each other here: the follow plugin is installed
  # and switched on. The Following view is that plugin's table's to answer
  # (user_followers), so the board offers the view only while this is true.
  def self.follow_available?
    defined?(UserFollower) &&
      SiteSetting.respond_to?(:discourse_follow_enabled) &&
      SiteSetting.discourse_follow_enabled
  end
end

after_initialize do
  # notification type ids (client renderers: initializers/shoutbox.js)
  ::DiscourseShoutbox::NOTIFICATION_TYPES.each do |type, id|
    Notification.types[type] = id
  end

  add_to_class(:guardian, :can_post_shoutbox?) do
    # who may post: signed in, allowed to speak at all (neither silenced nor
    # suspended — core's own gate for creating topics and posts), and past
    # the trust level the site asks for
    authenticated? && !is_silenced? && !user.suspended? &&
      user.trust_level.to_i >= SiteSetting.shoutbox_min_trust_level
  end

  add_to_class(:guardian, :can_delete_shoutbox_message?) do |message|
    user&.staff? || message.user_id == user&.id
  end

  # A deleted user's moments go with them, whole threads included
  # (ShoutboxMessage.remove_user_content!), and so does what they left on
  # other people's moments — likes, bookmarks (remove_user_marks!)
  DiscourseEvent.on(:user_destroyed) do |user|
    ShoutboxMessage.remove_user_content!(user.id)
    ShoutboxMessage.remove_user_marks!(user.id)
  end

  # Paths are relative to this plugin.rb (require_relative "…/app/..." with a
  # leading ../ would escape the plugin directory).
  %w[
    app/models/shoutbox_message
    app/models/shoutbox_like
    app/models/shoutbox_bookmark
    app/serializers/shoutbox_message_serializer
    app/controllers/discourse_shoutbox/shoutbox_messages_controller
  ].each { |path| require_relative path }

  # The plugin's own templates — a moment's page (shoutbox_messages#page) —
  # join the search path here: nothing puts a plugin's app/views on it by
  # itself, and the page would answer 500 (MissingTemplate).
  ::ActionController::Base.prepend_view_path File.expand_path("../app/views", __FILE__)

  # Plain scoped routes instead of a mounted Rails engine — mounting engines
  # from a plugin's after_initialize breaks (the "Invalid route name, already
  # in use" error; the same pattern jtechtools uses for its sub-features).
  #
  # HTML requests for "/" serve the Ember app shell (the shoutbox route-map
  # registers the /shoutbox page); JSON requests return the message list.
  Discourse::Application.routes.append do
    scope "shoutbox", module: "discourse_shoutbox", as: "shoutbox" do
      get "/" => "shoutbox_messages#index"
      # full-page loads of /shoutbox/m/:id (refresh, new tab, shared link) need
      # the Ember shell too — the client route picks the id out of the URL. The
      # page action gives a browser that shell with the moment in its head,
      # and a crawler the moment itself.
      get "/m/:id" => "shoutbox_messages#page",
          constraints: { id: /\d+/ }
      # one user's moments (/shoutbox/u/:username) need the shell on a full
      # load too — the client route reads the name out of the URL and asks
      # the list for it (the same username form core's own profile routes take)
      get "/u/:username" => "shoutbox_messages#index",
          constraints: { username: RouteFormat.username }
      # the board itself, a page at a time — and the viewer's two personal
      # feeds through the same route (?feed=following: the moments of the
      # people they follow; ?feed=bookmarks: what they kept)
      get "/messages" => "shoutbox_messages#index", defaults: { format: :json }
      # the sidebar's "Popular" card and the Popular view: the hottest
      # moments, best first, a page at a time
      get "/popular" => "shoutbox_messages#popular", defaults: { format: :json }
      # the moments whose text holds the given words, paged like the feed
      get "/search" => "shoutbox_messages#search", defaults: { format: :json }
      get "/messages/:id" => "shoutbox_messages#show", defaults: { format: :json }
      post "/messages" => "shoutbox_messages#create", defaults: { format: :json }
      post "/uploads" => "shoutbox_messages#upload", defaults: { format: :json }
      put "/messages/:id" => "shoutbox_messages#update", defaults: { format: :json }
      post "/messages/:id/like" => "shoutbox_messages#like", defaults: { format: :json }
      post "/messages/:id/pin" => "shoutbox_messages#pin", defaults: { format: :json }
      # keeps a moment for the viewer, or lets it go
      post "/messages/:id/bookmark" => "shoutbox_messages#bookmark",
           defaults: { format: :json }
      post "/messages/:id/view" => "shoutbox_messages#view", defaults: { format: :json }
      # a moment counts as seen once its card is on screen; the boards report
      # a whole screenful at a time (ids[]). The per-id form is the older
      # clients', kept until every cached script has turned over.
      post "/messages/view" => "shoutbox_messages#view", defaults: { format: :json }
      get "/tags" => "shoutbox_messages#tags", defaults: { format: :json }
      delete "/messages/:id" => "shoutbox_messages#destroy", defaults: { format: :json }
    end
  end
end
