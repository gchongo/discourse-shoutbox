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

  # Which of them leave the site as a push too (a reply to your moment, a
  # mention). A like stays a notification on the site only: likes come often,
  # and a phone that buzzes for each one is a phone people mute.
  PUSHED_TYPES = %i[shoutbox_reply shoutbox_mention].freeze

  # A notification about a moment. It names the moment by its own page, and
  # carries the id: when the moment is removed, the notifications that led
  # to it go with it (ShoutboxMessage.remove_threads!).
  def self.notify!(user, type, acting_user, message)
    return if user.nil? || acting_user.nil? || user.id == acting_user.id

    notification =
      Notification.create!(
        user: user,
        notification_type: Notification.types[type],
        data: {
          display_username: acting_user.username,
          # the moment's words as the menu shows them: censored words masked
          topic_title: WordWatcher.censor_text(message.message.to_s)[0, 120],
          url: "/shoutbox/m/#{message.id}",
          message_id: message.id,
        }.to_json,
      )

    push_notification(user, type, acting_user, message) if PUSHED_TYPES.include?(type)

    notification
  rescue StandardError => e
    Rails.logger.warn("[discourse-shoutbox] notification failed: #{e}")
  end

  # The same news as a push, for a user who asked for it: Preferences →
  # Notifications → Moments (user_options.shoutbox_push_notifications, off
  # until they switch it on). Everything else is core's own rule, through its
  # own door (PostAlerter.push_notification): do not disturb, the push filters
  # other plugins registered, no subscription → nothing sent, and the short
  # wait for a user who was just seen on the site.
  def self.push_notification(user, type, acting_user, message)
    return unless user.user_option&.shoutbox_push_notifications?

    payload = {
      notification_type: Notification.types[type],
      # what the push and the on-site popup read (PushNotificationPusher,
      # desktop-notifications.js): who did it, where it leads, what it says
      username: acting_user.username,
      post_url: "/shoutbox/m/#{message.id}",
      topic_title: message.page_title,
      excerpt: push_excerpt(message),
      # a moment's pushes take each other's place on the device, the way a
      # topic's do (PushNotificationPusher falls back to one tag per topic)
      tag: "shoutbox-#{message.id}",
    }

    PostAlerter.push_notification(user, payload)

    # the popup while the user is on the site, the way a post's notification
    # arrives (PostAlerter#aft_save_each); the push job covers everybody else
    if user.allow_live_notifications?
      MessageBus.publish(
        "/notification-alert/#{user.id}",
        payload,
        user_ids: [user.id],
      )
    end
  end

  # The push's words: the moment's own, as one plain line — what the reply
  # says, or the moment that mentions the user (page_description: at most
  # 200 characters, ended with an ellipsis when cut). A moment that is only
  # pictures says so, the way core's excerpts do (ExcerptParser).
  def self.push_excerpt(message)
    text = message.page_description
    return text if text.present?
    return nil unless message.message.to_s.match?(ShoutboxMessage::IMAGE_MD_RE)

    "[#{I18n.t("excerpt_image")}]"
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

  # ── reports (core's review queue) ─────────────────────────────────────────
  # The reasons a moment can be reported under: the system flags that fit a
  # moment (not "off topic", which is about a thread, nor "notify user", which
  # sends a private message) — the enabled ones — plus any flag an admin
  # aimed at moments in the flag form. The client offers the same names
  # (FLAG_REASONS in lib/shoutbox-widget.js).
  FLAG_REASON_NAMES = %w[inappropriate spam illegal notify_moderators].freeze

  def self.flag_reasons
    Flag.enabled.where(name: FLAG_REASON_NAMES).or(
      Flag.enabled.applicable_to("ShoutboxMessage"),
    )
  end

  # What the queue keeps of a moment: its words (the raw text for the word
  # lists to read back, a plain censored line to show) and its page — the
  # moment may be gone by the time staff look
  def self.review_payload(message)
    {
      "raw" => message.message.to_s,
      "excerpt" => WordWatcher.censor_text(message.plain_text)[0, 300],
      "url" => "/shoutbox/m/#{message.id}",
    }
  end

  # A member's report of a moment (POST /shoutbox/messages/:id/flag): one
  # pending report per moment, which every later report joins with its own
  # score — core's rule for posts (Reviewable.needs_review! finds the row
  # again). False when this member already reported it while it is pending.
  # Staff may act on the spot (the dialog's "Take action…"): the moment goes
  # as under "agree and delete".
  def self.flag!(message, user, flag_type_id, take_action: false)
    reported =
      ReviewableShoutboxMessage
        .where(target: message, status: Reviewable.statuses[:pending])
        .joins(:reviewable_scores)
        .where(reviewable_scores: { user_id: user.id })
        .exists?
    return false if reported

    reviewable =
      ReviewableShoutboxMessage.needs_review!(
        created_by: user,
        target: message,
        reviewable_by_moderator: true,
        potential_spam: flag_type_id == ReviewableScore.types[:spam],
        target_created_by: message.user,
        payload: review_payload(message),
      )
    reviewable.add_score(user, flag_type_id, take_action: take_action)
    reviewable.perform(user, :agree_and_delete) if take_action
    true
  end

  # The Flag word list, on a moment just saved: the report goes to the queue
  # on its own, as Jobs::ProcessPost does for a post — raised by the system,
  # the words in the score's context (the queue lists them), and not for
  # staff or staged authors (core's rule).
  def self.review_words!(message)
    author = message.user
    return if author&.staff? || author&.staged?

    words =
      WordWatcher
        .new(message.message.to_s)
        .word_matches_for_action?(:flag, all_matches: true)
    return if words.blank?

    reviewable =
      ReviewableShoutboxMessage.needs_review!(
        created_by: Discourse.system_user,
        target: message,
        reviewable_by_moderator: true,
        potential_spam: false,
        target_created_by: author,
        payload: review_payload(message),
      )
    reviewable.add_score(
      Discourse.system_user,
      ReviewableScore.types[:inappropriate],
      reason: :watched_word,
      context: words.join(","),
    )
  rescue StandardError => e
    Rails.logger.warn("[discourse-shoutbox] watched-word report failed: #{e}")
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

  # The per-user switch for push notifications about moments
  # (user_options.shoutbox_push_notifications): listed here, the preferences
  # form saves it like any core option; on the serializers, the form shows
  # the stored value. Two serializers carry a user's options (the chat
  # plugin registers on both): the full one — the preferences page's model
  # and what a save returns — and the reduced one behind /session/current.json.
  UserUpdater::OPTION_ATTR.push(:shoutbox_push_notifications)
  add_to_serializer(:user_option, :shoutbox_push_notifications) do
    object.shoutbox_push_notifications
  end
  add_to_serializer(:current_user_option, :shoutbox_push_notifications) do
    object.shoutbox_push_notifications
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

  # Who may report a moment (the "Report" entry): signed in, not silenced,
  # never their own — and not a staff member's unless the site lets staff
  # content be flagged (core's own allow_flagging_staff)
  add_to_class(:guardian, :can_flag_shoutbox_message?) do |message|
    authenticated? && !is_silenced? && message.user_id != user.id &&
      (SiteSetting.allow_flagging_staff || !message.user&.staff?)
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
    app/models/reviewable_shoutbox_message
    app/serializers/shoutbox_message_serializer
    app/serializers/reviewable_shoutbox_message_serializer
    app/services/discourse_shoutbox/link_preview
    app/jobs/regular/generate_shoutbox_link_preview
    app/controllers/discourse_shoutbox/shoutbox_messages_controller
  ].each { |path| require_relative path }

  # A reported moment is handled by core's review queue (/review): the type
  # must be registered or its rows are left out of the list, and "ShoutboxMessage"
  # must be a known flag target before an admin can aim a custom flag at moments
  register_reviewable_type ReviewableShoutboxMessage
  DiscoursePluginRegistry.register_flag_applies_to_type("ShoutboxMessage", self)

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
      # a member reports a moment to the staff (core's review queue)
      post "/messages/:id/flag" => "shoutbox_messages#flag",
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
